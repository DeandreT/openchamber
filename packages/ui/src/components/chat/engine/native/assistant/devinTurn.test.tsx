import { act } from 'react';
import { afterAll, expect, test } from 'bun:test';
import { installDom } from '../testing/dom';
import type { AssistantMessageInput } from './assistantMessage';

const dom = installDom();
const { ParityHarness } = await import('../testing/parity');
const { createNativeAssistantMessage } = await import('./assistantMessage');
const { useConfigStore } = await import('@/stores/useConfigStore');
afterAll(() => dom.restore());

const modelID = `local-${'a'.repeat(64)}`;
const label = 'Gemini 4 Neon XHigh';
const choice = { modelID, label };
type Read = ReturnType<typeof useConfigStore.getState>['getConfirmedDevinTurn'];

async function mount(read: Read) {
    const harness = new ParityHarness();
    const previous = useConfigStore.getState();
    const sessionID = harness.sessionId;
    const calls: Parameters<Read>[] = [];
    useConfigStore.setState({ activeDirectoryKey: harness.directory, providers: [{
        id: 'devin', name: 'Devin', activation: 'enabled', package: 'aisdk:openchamber-devin',
        models: [{ id: modelID, modelID, providerID: 'devin', name: label, devin: choice,
            capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], time: { released: 0 },
            cost: [], status: 'active', enabled: true, limit: { context: 0, output: 0 } }],
    }], getConfirmedDevinTurn: (...args) => { calls.push(args); return read(...args); } });
    const context = await harness.render();
    const input: AssistantMessageInput = {
        message: {
            info: { role: 'assistant', id: 'reply', sessionID, agent: 'build', providerID: 'devin', modelID,
                finish: 'stop', time: { created: 123, completed: 234 } },
            parts: [{ type: 'text', id: 'part', sessionID, messageID: 'reply', text: 'Done.' }],
        },
        turnGroupingContext: { turnId: 'prompt', snapshotTurnId: 'prompt', userMessageCreatedAt: 100,
            isLastAssistantInTurn: true, isFirstAssistantInTurn: true, isLatestTurn: true, hasTools: false, hasReasoning: false, isWorking: false },
    };
    const view = createNativeAssistantMessage(input, context);
    await harness.commit(() => harness.native.append(view.element));
    const trigger = () => view.element.querySelector<HTMLButtonElement>('button[data-fact-model]');
    return {
        calls, trigger, view, context, input, harness,
        open: async () => {
            expect(trigger()?.textContent).toBe(`Requested: ${label}`);
            expect(calls).toHaveLength(0);
            await act(async () => trigger()?.click());
            expect(calls).toEqual([['/project', sessionID, 'prompt', modelID]]);
        },
        dispose: async () => {
            await harness.commit(view.dispose);
            await harness.dispose();
            useConfigStore.setState(previous);
        },
    };
}

const status = () => document.querySelector('[role="dialog"] [role="status"]')?.textContent;
for (const [name, data, expected] of [
    ['exact', choice, label], ['absent', null, 'No confirmation recorded'],
    ['different effort', { modelID, label: 'Gemini 4 Neon Low' }, 'Unavailable'],
    ['different route', { modelID: 'other', label }, 'Unavailable'],
] as const) {
    test(`Devin settings on demand: ${name}`, async () => {
        const fixture = await mount(async () => ({ status: 'ready', data }));
        try {
            await fixture.open();
            expect(status()).toBe(expected);
        } finally { await fixture.dispose(); }
    });
}

test('a failed read stays unavailable and a lost catalog retires the trigger', async () => {
    const fixture = await mount(async () => { throw new Error('offline'); });
    try {
        await fixture.open();
        expect(status()).toBe('Unavailable');
        await act(async () => { useConfigStore.setState({ providers: [] }); });
        expect(fixture.trigger()).toBeNull();
        expect(fixture.view.element.textContent).not.toContain('local-');
        expect(fixture.view.element.textContent).toContain('Unavailable');
    } finally { await fixture.dispose(); }
});

test('an unsupported variant never claims the base route or queries its evidence', async () => {
    const fixture = await mount(async () => ({ status: 'ready', data: choice }));
    const { input, context, view, harness } = fixture;
    try {
        const info = input.message.info;
        if (info.role !== 'assistant') throw new Error('Missing assistant');
        await harness.commit(() => view.update({ ...input, message: { ...input.message, info: { ...info, variant: 'high' } } }, context));
        expect(fixture.trigger()).toBeNull();
        expect(view.element.textContent).toContain('Unavailable');
        expect(fixture.calls).toHaveLength(0);
    } finally { await fixture.dispose(); }
});

test('a late result cannot follow a footer into a different session or directory', async () => {
    let resolve!: (result: Awaited<ReturnType<Read>>) => void;
    const pending = new Promise<Awaited<ReturnType<Read>>>(done => { resolve = done; });
    const fixture = await mount(() => pending);
    const { input, context, view, harness } = fixture;
    try {
        await fixture.open();
        await harness.commit(() => view.update(input, { ...context, sessionId: 'another' }));
        await act(async () => resolve({ status: 'ready', data: choice }));
        expect(status()).toBeUndefined();
        expect(fixture.trigger()).toBeNull();
        await harness.commit(() => view.update(input, { ...context, directory: '/other' }));
        expect(fixture.trigger()).toBeNull();
        expect(fixture.calls).toHaveLength(1);
    } finally { await fixture.dispose(); }
});
