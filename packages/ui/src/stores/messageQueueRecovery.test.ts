import { beforeEach, expect, test } from 'bun:test';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { directoryEnvironment } from './test-support/directoryEnvironment';
import { flushDeferredStorage } from './utils/safeStorage';

const environment = directoryEnvironment();
const name = 'message-queue-store';
const target = { sessionId: 'session', directory: '/repo', runtimeKey: 'runtime' };
const key = 'runtime\n/repo\nsession';
let instance = 0;
const openWindow = async () => {
    const queue: typeof import('./messageQueueStore') = await import(`./messageQueueStore.ts?window=${++instance}`);
    return queue.useMessageQueueStore;
};
const row = (id: string) => ({ id, content: id, text: id, createdAt: 1, sendConfig: { providerID: 'devin', modelID: 'model' } });
const held = (id: string) => ({ ...row(id), id: `recovery:${id}`, recoveryOnly: true as const });
const requests: string[] = [];
environment.respond(async (url, init) => {
    if (url.pathname === '/auth/url-token') return new Response(null, { status: 404 });
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    return Response.json({ revision: 1, sessions: [] });
});

beforeEach(() => {
    switchRuntimeEndpoint({ apiBaseUrl: 'https://local.test', runtimeKey: target.runtimeKey });
    flushDeferredStorage();
    requests.length = 0;
    window.localStorage.setItem(name, JSON.stringify({ version: 3, state: { queuedMessages: { [key]: [row('first'), row('second')] } } }));
});

for (const action of ['edit', 'remove']) test(`another window's server update cannot undo recovery ${action}`, async () => {
    const first = await openWindow();
    const second = await openWindow();
    flushDeferredStorage();
    const id = 'recovery:first';
    expect(second.getState().quarantinedLegacyMessages[key]).toEqual([held('first'), held('second')]);
    if (action === 'edit') expect(await first.getState().popToInput(target, id)).toEqual(held('first'));
    else first.getState().removeFromQueue(target, id);
    flushDeferredStorage();
    await second.getState().hydrate();
    second.getState().applyServerSession({ sessionId: 'other', directory: '/elsewhere', items: [], sendingId: null }, 2, target.runtimeKey);
    flushDeferredStorage();
    const reloaded = await openWindow();
    expect(reloaded.getState().quarantinedLegacyMessages[key]).toEqual([held('second')]);
    expect(reloaded.getState().getSendableQueue(target)).toEqual([]);
    expect(requests).toEqual(['GET /api/message-queue']);
});

test('a conflicting draft is manual, scoped and locked behind an uncertain admission', async () => {
    const store = await openWindow();
    const draft = { ...held('mine @path'), draftMentions: ['path'] };
    store.setState({ quarantinedLegacyMessages: { [key]: [draft] } });
    flushDeferredStorage();
    const reopened = await openWindow();
    const queue = reopened.getState();
    for (const other of [{ ...target, directory: '/elsewhere' }, { ...target, sessionId: 'different' }, { ...target, runtimeKey: 'other' }]) {
        expect(await queue.popToInput(other, draft.id)).toBeNull();
    }
    expect(queue.getSendableQueue(target)).toEqual([]);
    expect(await queue.takeForSend(target, draft.id)).toEqual([]);
    reopened.setState({ queuedMessages: { [key]: [{ ...row('mine @path'), clientKey: 'op', devin: {
        phase: 'unknown', holdReason: 'outcome-unknown', label: 'Neon', canRemove: true, canSend: false, canEdit: false, canReorder: false,
    } }] } });
    expect(await queue.popToInput(target, draft.id)).toBeNull();
    reopened.setState({ queuedMessages: {} });
    expect(await queue.popToInput(target, draft.id)).toEqual(draft);
    expect(await queue.popToInput(target, draft.id)).toBeNull();
    expect(requests).toEqual([]);
});

for (const action of ['edit', 'remove', 'unrelated write']) test(`a revised recovery survives stale ${action}`, async () => {
    const { saveQueueDraft, releaseQueueDraft } = await import('./messageQueueDraft');
    const { useMessageQueueStore: owner } = await import('./messageQueueStore');
    await owner.persist.rehydrate();
    const original = saveQueueDraft(target, 'original', new Set());
    expect(original.durable).toBe(true);
    const stale = await openWindow();
    const revised = saveQueueDraft(target, 'revised @path', new Set(['path']), original.id);
    expect(revised.durable).toBe(true);
    expect(revised.id).not.toBe(original.id);
    expect(saveQueueDraft(target, 'revised @path', new Set(['path']), revised.id).id).toBe(revised.id);
    if (action === 'edit') expect(await stale.getState().popToInput(target, original.id)).toBeNull();
    if (action === 'remove') stale.getState().removeFromQueue(target, original.id);
    if (action === 'unrelated write') stale.getState().removeFromQueue(target, 'recovery:first');
    flushDeferredStorage();
    releaseQueueDraft(target, original.id);
    const reopened = await openWindow();
    const recoveries = reopened.getState().quarantinedLegacyMessages[key].filter(row => row.draftMentions);
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0]).toMatchObject({ id: revised.id, text: 'revised @path', draftMentions: ['path'] });
    expect(await reopened.getState().popToInput(target, revised.id)).toEqual(recoveries[0]);
    expect(requests).toEqual([]);
});

test('a stale window can add another recovery without bringing back a removed row', async () => {
    await openWindow();
    flushDeferredStorage();
    const first = await openWindow();
    const second = await openWindow();
    first.getState().removeFromQueue(target, 'recovery:first');
    flushDeferredStorage();
    second.setState(state => ({ quarantinedLegacyMessages: { [key]: [...state.quarantinedLegacyMessages[key], held('third')] } }));
    flushDeferredStorage();
    first.getState().removeFromQueue(target, 'recovery:second');
    flushDeferredStorage();
    const reloaded = await openWindow();
    expect(reloaded.getState().quarantinedLegacyMessages[key]).toEqual([held('third')]);
    expect(requests).toEqual([]);
});

test('Edit keeps a pending revision when storage fails, then retries after recovery', async () => {
    const store = await openWindow();
    flushDeferredStorage();
    const draft = { ...held('pending'), draftMentions: ['path'] };
    const write = window.localStorage.setItem;
    Object.defineProperty(window.localStorage, 'setItem', { configurable: true, value: () => { throw new Error('quota'); } });
    try {
        store.setState({ quarantinedLegacyMessages: { [key]: [draft] } });
        await expect(store.getState().popToInput(target, draft.id)).rejects.toThrow('Cannot verify queue draft');
        expect(store.getState().quarantinedLegacyMessages[key]).toEqual([draft]);
    } finally {
        Object.defineProperty(window.localStorage, 'setItem', { configurable: true, writable: true, value: write });
    }
    flushDeferredStorage();
    const reopened = await openWindow();
    const failedMerge = () => { throw new Error('quota'); };
    await expect(reopened.getState().popToInput(target, draft.id, undefined, failedMerge)).rejects.toThrow('quota');
    expect(await reopened.getState().popToInput(target, draft.id)).toEqual(draft);
    expect(requests).toEqual([]);
});

test('failed flush retries both removal and addition against the latest independent edits', async () => {
    const first = await openWindow();
    const second = await openWindow();
    flushDeferredStorage();
    const previous = window.localStorage.getItem(name);
    const write = window.localStorage.setItem;
    Object.defineProperty(window.localStorage, 'setItem', { configurable: true, value: () => { throw new Error('quota'); } });
    try {
        first.getState().removeFromQueue(target, 'recovery:first');
        first.setState(state => ({ quarantinedLegacyMessages: { [key]: [...state.quarantinedLegacyMessages[key], held('third')] } }));
        flushDeferredStorage();
        expect(window.localStorage.getItem(name)).toBe(previous);
        await first.persist.rehydrate();
    } finally {
        Object.defineProperty(window.localStorage, 'setItem', { configurable: true, writable: true, value: write });
    }
    second.getState().removeFromQueue(target, 'recovery:second');
    second.setState(state => ({ quarantinedLegacyMessages: { [key]: [...state.quarantinedLegacyMessages[key], held('fourth')], other: [held('fifth')] } }));
    flushDeferredStorage();
    const reloaded = await openWindow();
    const rows = reloaded.getState().quarantinedLegacyMessages;
    expect(rows[key].map(item => item.content).sort()).toEqual(['fourth', 'third']);
    expect(rows.other).toEqual([held('fifth')]);
    expect(requests).toEqual([]);
});
