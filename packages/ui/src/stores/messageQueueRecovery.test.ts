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
