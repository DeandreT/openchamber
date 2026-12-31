import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { directoryEnvironment } from './test-support/directoryEnvironment';
import type { ServerQueueItem } from './messageQueueServer';

const environment = directoryEnvironment({ home: '/home/test' });
const target = { sessionId: 'ses_queue', directory: '/repo', runtimeKey: 'runtime-a' };
const modelID = `local-${'a'.repeat(64)}`;
const selected = { modelID, label: 'Example XHigh' };
const revision = 'b'.repeat(64);
const managed = 'aisdk:openchamber-devin';
const sendConfig = { providerID: 'devin', modelID, agent: 'build' };
const input = { content: 'follow up', text: 'follow up', sendConfig };
const session = (items: ServerQueueItem[]) => ({ sessionId: target.sessionId, directory: target.directory, items, sendingId: null });
const item = (clientKey: string): ServerQueueItem => ({ ...input, id: 'queued-server', clientKey, createdAt: 1,
    attachments: [], context: [], sendConfig: { ...sendConfig, devinRevision: revision },
    devin: { phase: 'queued', label: selected.label, canSend: true, canEdit: true, canRemove: true } });
const calls: { path: string; method: string; body: ReturnType<typeof JSON.parse> }[] = [];
let intent: () => Response;
let handle: (call: typeof calls[number]) => Response | Promise<Response>;
let agent = 'build';
let liveDirectory = target.directory;
const proofs: string[] = [];
environment.respond(async (url, init) => {
    const path = url.pathname;
    if (path.endsWith('/picker')) return Response.json({ output: { version: 1, revision, choices: [selected] } });
    if (path.endsWith('/queueIntent')) {
        proofs.push(String(new Headers(init?.headers).get('x-opencode-directory')));
        return intent();
    }
    if (path === `/api/session/${target.sessionId}`) return Response.json({ data: {
        id: target.sessionId, agent, model: { providerID: 'devin', id: modelID }, location: { directory: liveDirectory },
        projectID: 'project', time: { created: 1, updated: 1 }, title: 'Queue', cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } });
    if (!path.startsWith('/api/message-queue')) return new Response(null, { status: 404 });
    const call = { path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    return handle(call);
});
const { opencodeClient } = await import('@/lib/opencode/client');
const { stopPendingResends } = await import('@/lib/opencode/prompt-resend');
const { assertNoPendingQueue, unresolvedOperations } = await import('./messageQueueJournal');
const { DevinQueuePreflightError } = await import('./messageQueueDevin');
let index = 0;
async function openWindow() {
    const module: typeof import('./messageQueueStore') = await import(`./messageQueueStore.ts?queue=${++index}`);
    return module.useMessageQueueStore.getState();
}
let restore = () => {};
const valid = () => Response.json({ output: { version: 1, revision, selected } });
beforeEach(() => {
    environment.storage.clear();
    switchRuntimeEndpoint({ apiBaseUrl: 'https://local.test', runtimeKey: target.runtimeKey });
    opencodeClient.reconnectToRuntimeBaseUrl();
    const catalog = spyOn(opencodeClient, 'getProvidersForConfig').mockResolvedValue({
        providers: [{ id: 'devin', name: 'Devin', package: managed, activation: 'enabled' }],
        models: [{ id: modelID, modelID, name: selected.label, providerID: 'devin', package: managed, enabled: true,
            type: 'chat', status: 'active', time: { released: 0 }, limit: { context: 8000, output: 1000 },
            capabilities: { tools: true, input: ['text'], output: ['text'] }, cost: [], variants: [] }],
    });
    restore = () => catalog.mockRestore();
    calls.length = proofs.length = 0;
    agent = 'build';
    liveDirectory = target.directory;
    intent = valid;
    handle = ({ body }) => Response.json({ revision: 1, session: session([item(body.clientKey)]), itemId: 'queued-server', status: 'queued' });
});
afterEach(() => restore());

const windows = { ...target, directory: 'C:/work/queue project' };
const native = String.raw`C:\work\queue project`;
const windowsSession = (items: ServerQueueItem[]) => ({ ...session(items), directory: native });

for (const action of ['send', 'edit', 'remove']) test(`native Windows session and mixed queue separators allow ${action}`, async () => {
    const queue = await openWindow();
    liveDirectory = native;
    handle = ({ body }) => Response.json({ revision: 1, session: { ...windowsSession([item(body.clientKey)]), directory: String.raw`C:/work\queue project` },
        itemId: 'queued-server', status: 'queued' });
    await queue.addToQueue(windows, input);
    const [row] = queue.getQueueForTarget({ ...target, directory: native });
    expect(calls[0].body.directory).toBe(windows.directory);
    expect(row.devin?.phase).toBe('queued');
    expect(queue.getQueueForTarget(windows)).toEqual([row]);
    handle = () => Response.json({ revision: 2, session: windowsSession([]), item: item(calls[0].body.clientKey) });
    if (action === 'edit') expect((await queue.popToInput(windows, row.id))?.text).toBe(input.text);
    if (action === 'send') await queue.sendDevinQueued(windows, row.id);
    if (action === 'remove') {
        queue.removeFromQueue(windows, row.id);
        await environment.settle();
    }
    expect(calls).toHaveLength(2);
    expect(queue.getQueueForTarget(windows)).toEqual([]);
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
});

for (const [directory, actual] of [
    [windows.directory, String.raw`C:\work\other`], [windows.directory, String.raw`D:\work\queue project`],
    [windows.directory, String.raw`C:\Work\queue project`], [windows.directory, `/nodes/0123456789ab/${windows.directory}`],
    ['/work/project', String.raw`/work\project`], ['/repo', '/Repo'], ['/repo', '/other'],
]) test(`preflight rejects ${actual} for ${directory} before journaling or writing`, async () => {
    const queue = await openWindow();
    liveDirectory = actual;
    await expect(queue.addToQueue({ ...target, directory }, input)).rejects.toBeInstanceOf(DevinQueuePreflightError);
    expect(calls).toEqual([]);
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
});

test('native unresolved key survives foreign readback, reload and exact Windows receipt recovery', async () => {
    const first = await openWindow();
    liveDirectory = native;
    let recovered = false;
    handle = ({ method, path }) => {
        const clientKey = calls[0].body.clientKey;
        if (method === 'POST') throw new Error('lost');
        if (!path.includes('/enqueues/')) return Response.json({ revision: 1, sessions: [] });
        return Response.json({ revision: 2, clientKey, status: 'queued', itemId: 'queued-server',
            session: recovered ? windowsSession([item(clientKey)]) : session([item(clientKey)]) });
    };
    const failure = await first.addToQueue({ ...target, directory: native }, input).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof DevinQueuePreflightError).toBe(false);
    expect(first.getQueueForTarget(windows)[0].devin?.phase).toBe('unknown');
    const second = await openWindow();
    await second.hydrate();
    expect(second.getQueueForTarget(windows)[0].devin?.phase).toBe('unknown');
    await expect(second.addToQueue(windows, input)).rejects.toThrow();
    recovered = true;
    await second.hydrate();
    expect(second.getQueueForTarget(windows)[0].devin?.phase).toBe('queued');
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

test('a full journal refuses preflight without adding a row or removing prior operations', async () => {
    const queue = await openWindow();
    const { beginOperation } = await import('./messageQueueJournal');
    for (let index = 0; index < 50; index++) {
        beginOperation({ ...target, ...selected, agent, text: `earlier ${index}`, clientKey: `key-${index}`, createdAt: index, devinRevision: revision });
    }
    await expect(queue.addToQueue(target, input)).rejects.toBeInstanceOf(DevinQueuePreflightError);
    expect(queue.getQueueForTarget(target)).toEqual([]);
    expect(unresolvedOperations(target.runtimeKey)).toHaveLength(50);
    expect(calls).toEqual([]);
});

test('an abort from a pending-row subscriber is preflight and clears the journal without a POST', async () => {
    const module: typeof import('./messageQueueStore') = await import(`./messageQueueStore.ts?queue=${++index}`);
    const queue = module.useMessageQueueStore.getState();
    const controller = new AbortController();
    const unsubscribe = module.useMessageQueueStore.subscribe(state => {
        if (state.getQueueForTarget(target)[0]?.devin?.phase === 'pending') controller.abort();
    });
    try {
        await expect(queue.addToQueue(target, input, controller.signal)).rejects.toBeInstanceOf(DevinQueuePreflightError);
        expect(queue.getQueueForTarget(target)).toEqual([]);
        expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
        expect(calls).toEqual([]);
    } finally { unsubscribe(); }
});

test('queue captures an exact scoped selection, sends only that row and excludes bulk take', async () => {
    const queue = await openWindow();
    await queue.addToQueue(target, input);
    const [row] = queue.getQueueForTarget(target);
    expect(row.devin?.label).toBe(selected.label);
    expect(proofs).toEqual([encodeURIComponent(target.directory)]);
    expect(calls[0].body).toEqual({ directory: target.directory, clientKey: row.clientKey,
        item: { ...input, sendConfig: { ...sendConfig, devinRevision: revision }, attachments: [], context: [] } });
    expect(queue.getSendableQueue(target)).toEqual([]);
    expect(await queue.takeForSend(target)).toEqual([]);
    expect(await queue.takeForSend(target, row.id)).toEqual([]);
    handle = () => Response.json({ revision: 2, session: session([]) });
    await queue.sendDevinQueued(target, row.id);
    expect(calls).toHaveLength(2);
    expect(calls[1].path.endsWith('/items/queued-server/send')).toBe(true);
    expect(calls[1].body).toEqual({ clientKey: row.clientKey, revision: 1 });
});

for (const reason of ['absent', 'agent', 'label', 'revision', 'stop', 'runtime']) test(`${reason} invalidates capture before any queue POST`, async () => {
    const queue = await openWindow();
    if (reason === 'agent') agent = 'other';
    intent = () => {
        if (reason === 'absent') return new Response(null, { status: 404 });
        if (reason === 'stop') stopPendingResends(target.sessionId);
        if (reason === 'runtime') switchRuntimeEndpoint({ runtimeKey: 'other', apiBaseUrl: 'https://other.test' });
        return Response.json({ output: { version: 1, revision: reason === 'revision' ? 'c'.repeat(64) : revision,
            selected: reason === 'label' ? { modelID, label: 'Wrong' } : selected } });
    };
    await expect(queue.addToQueue(target, input)).rejects.toThrow();
    expect(calls).toEqual([]);
    expect(queue.getQueueForTarget(target)).toEqual([]);
});

test('confirmed repeats get independent keys and a definite refusal remains editable', async () => {
    const queue = await openWindow();
    await queue.addToQueue(target, input);
    const first = item(calls[0].body.clientKey);
    handle = ({ body }) => {
        const second = { ...item(body.clientKey), id: 'second' };
        const refused: ServerQueueItem = { ...first, devin: { label: selected.label, phase: 'queued', holdReason: 'admission-refused', canSend: true, canEdit: true, canRemove: true } };
        return Response.json({ revision: 2, session: session([refused, second]), itemId: second.id, status: 'queued' });
    };
    await queue.addToQueue(target, input);
    const [original, repeat] = queue.getQueueForTarget(target);
    expect(original.devin?.holdReason).toBe('admission-refused');
    expect(original.devin?.canEdit).toBe(true);
    expect(repeat.clientKey).not.toBe(original.clientKey);
    handle = () => Response.json({ revision: 3, session: session([first]) });
    queue.removeFromQueue(target, repeat.id);
    await environment.settle();
    expect(calls.at(-1)?.path.endsWith(`/enqueues/${repeat.clientKey}`)).toBe(true);
    expect(queue.getQueueForTarget(target).map(row => row.clientKey)).toEqual([original.clientKey]);
});

test('a queue broadcast cannot unlock a pending operation before the keyed receipt', async () => {
    const queue = await openWindow();
    let notify = () => {};
    let complete = (_reply: Response) => {};
    const posted = new Promise<void>(resolve => { notify = resolve; });
    const ack = new Promise<Response>(resolve => { complete = resolve; });
    handle = () => { notify(); return ack; };
    const admission = queue.addToQueue(target, input);
    await posted;
    const row = item(calls[0].body.clientKey);
    queue.applyServerSession(session([row]), 1, target.runtimeKey);
    const [pending] = queue.getQueueForTarget(target);
    expect(pending.devin?.phase).toBe('pending');
    await expect(queue.sendDevinQueued(target, pending.id)).rejects.toThrow();
    expect(await queue.popToInput(target, pending.id)).toBeNull();
    await expect(queue.addToQueue(target, input)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    complete(Response.json({ revision: 1, session: session([row]), status: 'queued', itemId: row.id }));
    await admission;
    expect(queue.getQueueForTarget(target).map(current => current.id)).toEqual([row.id]);
});

function deferredReply() {
    let complete = (_reply: Response) => {};
    const reply = new Promise<Response>(resolve => { complete = resolve; });
    let notify = () => {};
    const started = new Promise<void>(resolve => { notify = resolve; });
    return { started, complete, wait: () => { notify(); return reply; } };
}

for (const outcome of ['accepted', 'lost', 'cancelled', 'taken', 'newer', 'unknown']) test(`a peer clears the journal before the origin receives its ${outcome} response`, async () => {
    const first = await openWindow();
    const ack = deferredReply();
    const scope = new AbortController();
    handle = ack.wait;
    const admission = first.addToQueue(target, input, scope.signal);
    await ack.started;
    const clientKey = calls[0].body.clientKey;
    const row = item(clientKey);
    const initial = { revision: 1, session: session([row]), status: 'queued', itemId: row.id };
    first.applyServerSession(initial.session, 1, target.runtimeKey);
    expect(first.getQueueForTarget(target)[0].id).toBe(clientKey);
    scope.abort();
    const second = await openWindow();
    let status = 'queued';
    let current = initial.session;
    let version = 1;
    let offline = false;
    handle = ({ path, method }) => {
        if (path === '/api/message-queue') return Response.json({ revision: version, sessions: current.items.length ? [current] : [] });
        if (method === 'DELETE' || path.endsWith('/take')) {
            status = method === 'DELETE' ? 'cancelled' : 'taken';
            current = session([]);
            return Response.json({ revision: ++version, session: current, item: row });
        }
        if (offline) return new Response(null, { status: 503 });
        if (!path.endsWith(`/enqueues/${clientKey}`)) throw new Error('Unexpected request');
        return Response.json({ revision: version, session: current, clientKey, status, itemId: status === 'cancelled' ? null : row.id });
    };
    await second.hydrate();
    expect(second.getQueueForTarget(target)[0].id).toBe(row.id);
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
    if (outcome === 'cancelled') {
        second.removeFromQueue(target, row.id);
        await environment.settle();
    }
    if (outcome === 'taken') expect((await second.popToInput(target, row.id))?.id).toBe(row.id);
    if (outcome === 'newer') {
        version++;
        current = session([{ ...row, devin: { label: selected.label, phase: 'claimed', holdReason: 'checking-admission', canRemove: false, canSend: false, canEdit: false } }]);
        second.applyServerSession(current, version, target.runtimeKey);
        first.applyServerSession(current, version, target.runtimeKey);
    }
    offline = outcome === 'unknown';
    ack.complete(Response.json(outcome === 'lost' || offline ? {} : initial));
    if (status !== 'queued' || offline) await expect(admission).rejects.toThrow();
    else await admission;
    if (offline) {
        expect(first.getQueueForTarget(target)[0].devin?.phase).toBe('unknown');
        offline = false;
        await first.resync();
    }
    const reloaded = await openWindow();
    await reloaded.hydrate();
    expect(first.getQueueForTarget(target)).toEqual(second.getQueueForTarget(target));
    expect(first.getQueueForTarget(target)).toEqual(reloaded.getQueueForTarget(target));
    expect(calls.filter(call => call.method === 'POST' && call.path.endsWith('/items'))).toHaveLength(1);
});

test('chat scope ending after POST does not invalidate the accepted draft or let a late receipt undo it', async () => {
    const queue = await openWindow();
    const ack = deferredReply();
    const lookup = deferredReply();
    const scope = new AbortController();
    handle = ({ method, path }) => method === 'POST' ? ack.wait() : path.includes('/enqueues/') ? lookup.wait() : Response.json({ revision: 0, sessions: [] });
    const admission = queue.addToQueue(target, input, scope.signal);
    await ack.started;
    const clientKey = calls[0].body.clientKey;
    const row = item(clientKey);
    const refresh = queue.hydrate();
    await lookup.started;
    scope.abort();
    ack.complete(Response.json({ revision: 2, session: session([row]), itemId: row.id, status: 'queued' }));
    await admission;
    lookup.complete(Response.json({ revision: 1, session: session([]), clientKey, itemId: null, status: 'cancelled' }));
    await refresh;
    expect(queue.getQueueForTarget(target)[0].id).toBe(row.id);
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
});

test('a stale keyed response cannot restore a cancelled row after the peer settled a lost POST', async () => {
    const first = await openWindow();
    const lookup = deferredReply();
    handle = ({ method }) => method === 'POST' ? Response.json({}) : lookup.wait();
    const admission = first.addToQueue(target, input);
    await lookup.started;
    const clientKey = calls[0].body.clientKey;
    const row = item(clientKey);
    const queued = { revision: 1, session: session([row]), status: 'queued', itemId: row.id, clientKey };
    first.applyServerSession(queued.session, 1, target.runtimeKey);
    const second = await openWindow();
    handle = ({ path }) => Response.json(path === '/api/message-queue' ? { revision: 1, sessions: [queued.session] } : queued);
    await second.hydrate();
    const cancelled = { revision: 2, session: session([]), status: 'cancelled', clientKey, itemId: null };
    handle = () => Response.json(cancelled);
    second.removeFromQueue(target, row.id);
    await environment.settle();
    lookup.complete(Response.json(queued));
    await expect(admission).rejects.toThrow();
    expect(first.getQueueForTarget(target)).toEqual([]);
    expect(second.getQueueForTarget(target)).toEqual([]);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(calls.at(-1)?.method).toBe('GET');
});

test('a runtime change after POST leaves the journal for the originating runtime', async () => {
    const queue = await openWindow();
    const ack = deferredReply();
    handle = ack.wait;
    const admission = queue.addToQueue(target, input);
    await ack.started;
    const clientKey = calls[0].body.clientKey;
    switchRuntimeEndpoint({ runtimeKey: 'other', apiBaseUrl: 'https://other.test' });
    queue.resetForRuntimeSwitch(target.runtimeKey);
    const row = item(clientKey);
    ack.complete(Response.json({ revision: 1, session: session([row]), itemId: row.id, status: 'queued' }));
    await expect(admission).rejects.toThrow();
    expect(unresolvedOperations(target.runtimeKey).map(entry => entry.clientKey)).toEqual([clientKey]);
    expect(queue.getQueueForTarget(target)).toEqual([]);
    expect(calls).toHaveLength(1);
    switchRuntimeEndpoint({ runtimeKey: target.runtimeKey, apiBaseUrl: 'https://local.test' });
    handle = ({ path }) => Response.json(path === '/api/message-queue' ? { revision: 1, sessions: [session([row])] }
        : { revision: 1, session: session([row]), itemId: row.id, clientKey, status: 'queued' });
    await queue.hydrate();
    expect(queue.getQueueForTarget(target)[0].id).toBe(row.id);
    expect(unresolvedOperations(target.runtimeKey)).toEqual([]);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

test('a missing receipt survives reload, blocks duplicate submits and cancels using the original key', async () => {
    const first = await openWindow();
    handle = ({ method, path }) => {
        if (method === 'POST') throw new Error('lost');
        if (method === 'DELETE') return Response.json({ revision: 3, session: session([]) });
        if (path.includes('/enqueues/')) return Response.json({ revision: 1, session: session([]), clientKey: calls[0].body.clientKey, itemId: null, status: 'missing' });
        return Response.json({ revision: 2, sessions: [] });
    };
    await expect(first.addToQueue(target, input)).rejects.toThrow();
    const key = calls[0].body.clientKey;
    expect(first.getQueueForTarget(target)[0].devin?.phase).toBe('unknown');
    const second = await openWindow();
    second.applyServerSession(session([item(key)]), 1, target.runtimeKey);
    await second.hydrate();
    expect(second.getQueueForTarget(target)[0].clientKey).toBe(key);
    expect(second.getQueueForTarget(target)[0].devin?.phase).toBe('unknown');
    const claim: ServerQueueItem = { ...item(key), devin: { label: selected.label, phase: 'claimed', holdReason: 'checking-admission', canSend: false, canEdit: false, canRemove: false } };
    second.applyServerSession(session([claim]), 2, target.runtimeKey);
    expect(second.getQueueForTarget(target)[0].devin?.canRemove).toBe(false);
    second.removeFromQueue(target, key);
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
    second.applyServerSession(session([item(key)]), 2, target.runtimeKey);
    expect(second.getQueueForTarget(target)[0].devin?.canSend).toBe(false);
    expect(() => assertNoPendingQueue(target.runtimeKey, target.sessionId, input.text)).toThrow();
    await expect(second.addToQueue(target, input)).rejects.toThrow();
    second.removeFromQueue(target, key);
    await environment.settle();
    expect(calls.at(-1)?.path.endsWith(`/enqueues/${key}`)).toBe(true);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(second.getQueueForTarget(target)).toEqual([]);
    assertNoPendingQueue(target.runtimeKey, target.sessionId, input.text);
});

test('lost acknowledgement reconciles a verified keyed row without another enqueue', async () => {
    const queue = await openWindow();
    handle = ({ method }) => {
        if (method === 'POST') return Response.json({});
        const clientKey = calls[0].body.clientKey;
        return Response.json({ revision: 4, clientKey, session: session([item(clientKey)]), status: 'queued', itemId: 'queued-server' });
    };
    await queue.addToQueue(target, input);
    expect(calls.map(call => call.method)).toEqual(['POST', 'GET']);
    expect(queue.getQueueForTarget(target)[0].id).toBe('queued-server');
});

test('rejected content, forged selection and non-text payloads cannot be flattened into a queue entry', async () => {
    const queue = await openWindow();
    for (const request of [
        { ...input, text: 'different' }, { ...input, sendConfig: { ...sendConfig, devinRevision: revision } },
        { ...input, sendConfig: { ...sendConfig, keepSessionAgent: true } }, { ...input, skills: ['review'] },
        { ...input, context: [{ kind: 'synthetic' as const, text: 'extra' }] }, { content: '/compact', sendConfig },
    ]) await expect(queue.addToQueue(target, request)).rejects.toThrow();
    expect(calls).toEqual([]);
    expect(proofs).toEqual([]);
});

test('a false enqueue readback stays unresolved and cannot cause a second submission', async () => {
    const queue = await openWindow();
    handle = () => {
        const clientKey = calls[0].body.clientKey;
        const wrong = { ...item(clientKey), text: 'substitution' };
        return Response.json({ revision: 1, session: session([wrong]), clientKey, itemId: wrong.id, status: 'queued' });
    };
    await expect(queue.addToQueue(target, input)).rejects.toThrow();
    const [held] = queue.getQueueForTarget(target);
    expect(held.text).toBe(input.text);
    expect(held.devin?.phase).toBe('unknown');
    await expect(queue.addToQueue(target, input)).rejects.toThrow();
    expect(calls.map(call => call.method)).toEqual(['POST', 'GET']);
});

test('a newer Stop revision during verification prevents rearming the old row', async () => {
    const queue = await openWindow();
    const row = item('key');
    queue.applyServerSession(session([row]), 1, target.runtimeKey);
    intent = () => {
        queue.applyServerSession(session([{ ...row, devin: { label: selected.label, phase: 'queued', holdReason: 'stopped', canSend: true, canEdit: true, canRemove: true } }]), 2, target.runtimeKey);
        return valid();
    };
    await expect(queue.sendDevinQueued(target, row.id)).rejects.toThrow();
    expect(queue.getQueueForTarget(target)[0].devin?.holdReason).toBe('stopped');
    expect(calls).toEqual([]);
});

test('a newer claim locks edit, removal, reorder and dispatch against a stale response', async () => {
    const queue = await openWindow();
    const row = item('key');
    queue.applyServerSession(session([{ ...row, devin: { label: selected.label, phase: 'claimed', holdReason: 'outcome-unknown', canSend: false, canEdit: false, canRemove: false } }]), 9, target.runtimeKey);
    queue.applyServerSession(session([row]), 8, target.runtimeKey);
    expect(await queue.popToInput(target, row.id)).toBeNull();
    queue.removeFromQueue(target, row.id);
    await expect(queue.sendDevinQueued(target, row.id)).rejects.toThrow();
    expect(queue.getQueueForTarget(target)[0].devin?.canReorder).toBe(false);
    expect(calls).toEqual([]);
});

test('cancellation wins over a delayed enqueue acknowledgement', async () => {
    const queue = await openWindow();
    let notify = () => {};
    let complete = (_reply: Response) => {};
    const posted = new Promise<void>(resolve => { notify = resolve; });
    const ack = new Promise<Response>(resolve => { complete = resolve; });
    handle = ({ method }) => {
        if (method === 'DELETE') return Response.json({ revision: 5, session: session([]) });
        notify();
        return ack;
    };
    const admission = queue.addToQueue(target, input);
    await posted;
    const key = calls[0].body.clientKey;
    queue.removeFromQueue(target, key);
    await environment.settle();
    complete(Response.json({ revision: 4, session: session([item(key)]), status: 'queued', itemId: 'queued-server' }));
    await expect(admission).rejects.toThrow();
    expect(queue.getQueueForTarget(target)).toEqual([]);
    expect(calls.map(call => call.method)).toEqual(['POST', 'DELETE']);
});

test('another tab taking the row cannot restore it through an earlier snapshot', async () => {
    const first = await openWindow();
    const second = await openWindow();
    const row = item('key');
    first.applyServerSession(session([row]), 1, target.runtimeKey);
    second.applyServerSession(session([row]), 1, target.runtimeKey);
    handle = () => Response.json({ revision: 2, session: session([]), item: row });
    await first.popToInput(target, row.id);
    second.applyServerSession(session([]), 2, target.runtimeKey);
    second.applyServerSession(session([row]), 1, target.runtimeKey);
    await expect(second.sendDevinQueued(target, row.id)).rejects.toThrow();
    expect(second.getQueueForTarget(target)).toEqual([]);
    expect(calls).toHaveLength(1);
});

test('aborted edit keeps the original for manual recovery without sending', async () => {
    const module: typeof import('./messageQueueStore') = await import(`./messageQueueStore.ts?queue=${++index}`);
    const store = module.useMessageQueueStore;
    const row = item('key');
    store.getState().applyServerSession(session([row]), 1, target.runtimeKey);
    const edit = new AbortController();
    handle = ({ method }) => {
        if (method === 'GET') return Response.json({ revision: 2, sessions: [] });
        edit.abort();
        return Response.json({ revision: 2, session: session([]), item: row });
    };
    await expect(store.getState().popToInput(target, row.id, edit.signal)).rejects.toThrow();
    const held = store.getState().quarantinedLegacyMessages[module.getMessageQueueKey(target)][0];
    expect(held.content).toBe(input.text);
    expect(held.recoveryOnly).toBe(true);
    expect(held.devin).toBeUndefined();
    expect(held.clientKey).toBeUndefined();
    expect(store.getState().getSendableQueue(target)).toEqual([]);
});

test('edit takes one row by identity and returns the original choice without sending', async () => {
    const queue = await openWindow();
    const row = item('key');
    queue.applyServerSession(session([row]), 1, target.runtimeKey);
    handle = () => Response.json({ revision: 2, session: session([]), item: row });
    const edited = await queue.popToInput(target, row.id);
    expect(edited?.sendConfig).toEqual(row.sendConfig);
    expect(edited?.text).toBe(input.text);
    expect(calls[0].path.endsWith('/items/queued-server/take')).toBe(true);
    expect(calls[0].body).toEqual({ clientKey: 'key' });
    expect(calls).toHaveLength(1);
});
