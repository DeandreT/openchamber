import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createMessageQueueRuntime } from './runtime.js';
import { nativeQueueDirectory, trustedQueueDirectory } from './devin-queue.js';
import { registerMessageQueueRoutes } from './routes.js';

const sessionId = 'ses_queue_fixture';
const directory = '/test queue';
const modelID = `local-${'a'.repeat(64)}`;
const revision = 'b'.repeat(64);
const sendConfig = { modelID, providerID: 'devin', devinRevision: revision, agent: 'build' };
const input = (clientKey = 'fixture-one') => ({ directory, clientKey, item: { content: clientKey, text: clientKey, sendConfig, context: [], attachments: [] } });
const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) await run();
});

function fixture(scope = directory) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const state = { busy: true, blocked: false, outcome: 'unknown', revision, posts: [], messages: new Map(), calls: [],
    directory: scope, projectID: 'proj_fixture', trusted: vi.fn(async dir => dir === scope) };
  const fetchImpl = async (url, init) => {
    const req = new Request(url, init);
    const route = new URL(req.url).pathname;
    state.calls.push(route);
    const wrapped = data => Response.json({ location: { directory: scope }, data });
    if (state.unavailable?.(route)) return new Response(null, { status: 503 });
    if (route.endsWith('/active')) return Response.json({ data: state.busy ? { [sessionId]: { type: 'running' } } : {} });
    if (route.endsWith('/message')) return Response.json({ data: [{ type: 'idle' }], cursor: {} });
    if (req.headers.get('x-opencode-directory') !== encodeURIComponent(scope)) throw Error('wrong scope');
    if (route.endsWith(sessionId)) return wrapped({ id: sessionId, location: { directory: state.directory }, projectID: state.projectID, agent: 'build', model: { providerID: 'devin', id: modelID } });
    if (route.endsWith('/inbox')) return wrapped([]);
    if (route.endsWith('/selected')) {
      await state.check?.();
      if (state.revoked) return forbidden();
    }
    if (route.includes('/rpc/')) {
      const { input: args } = await req.json();
      const output = route.endsWith('/queueOutcome') ? { version: 1, messageID: args.messageID, status: state.outcome }
        : { version: 1, selected: { modelID, label: 'Fixture' }, revision: state.revision };
      return Response.json({ output });
    }
    if (route.endsWith('/prompt')) {
      const body = await req.json();
      state.posts.push(body);
      if (state.prompt) return state.prompt(body);
      body.metadata.openchamberDevin.assignmentID = null;
      state.messages.set(body.id, { ...body, type: 'user' });
      throw Error('lost prompt response');
    }
    if (route.includes('/message/')) {
      const messageID = route.split('/').at(-1);
      if (state.history) return state.history(messageID);
      if (state.messages.has(messageID)) return wrapped(state.messages.get(messageID));
      return Response.json({ _tag: 'MessageNotFoundError', sessionID: sessionId, messageID, message: `Message not found: ${messageID}` }, { status: 404 });
    }
    throw Error('unexpected request');
  };
  const start = () => {
    let emit;
    let connected = true;
    const listeners = new Set();
    const connection = online => {
      connected = online;
      for (const notify of listeners) notify({ type: online ? 'connect' : 'disconnect' });
    };
    const runtime = createMessageQueueRuntime({ dataDir, fetchImpl, dispatchQuietMs: 5, abortHoldMs: 0,
      devin: { trusted: state.trusted, blocked: async () => state.publication ? state.publication() : state.blocked },
      globalEventHub: { isConnected: () => connected, subscribeStatus: fn => { listeners.add(fn); return () => listeners.delete(fn); },
        subscribeEvent: fn => { emit = fn; return () => {}; } },
      buildOpenCodeUrl: route => `http://fixture.invalid${route}`, getOpenCodeAuthHeaders: () => ({}),
    });
    const handlers = new Map();
    const register = method => (route, handler) => handlers.set(method + route, handler);
    registerMessageQueueRoutes({ get: register('GET'), post: register('POST'), delete: register('DELETE'), put: register('PUT') }, runtime);
    const call = async (method, route, body, params = {}, status = 200) => {
      const reply = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
      await handlers.get(`${method}/api/message-queue/sessions/:sessionId${route}`)({ body, params: { sessionId, ...params } }, reply);
      expect(reply.code, JSON.stringify([reply.value, state.calls])).toBe(status);
      return reply.value;
    };
    runtime.start();
    const close = async () => { runtime.stop(); await runtime.flush(); };
    cleanup.push(close);
    return { runtime, close, call, connection, enqueue: (body = input(), status) => call('POST', '/items', body, {}, status),
      receipt: () => call('GET', '/enqueues/:clientKey', undefined, { clientKey: 'fixture-one' }),
      stop: () => emit({ translated: () => [{ type: 'session.idle', properties: { sessionID: sessionId, aborted: true } }] }),
      rows: () => runtime.sessionSnapshot(sessionId).items,
      idle: () => { state.busy = false; runtime.release(sessionId); } };
  };
  return { start, state };
}

// Step the actual dispatch callbacks, including the SDK reads and disk writes
// they start. Leave the SDK's own timeouts on the real clock.
function dispatchClock() {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const pending = new Map();
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((run, delay, ...args) => {
    if (![5, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000].includes(delay)) return schedule(run, delay, ...args);
    const timer = { unref() {} };
    pending.set(timer, { run, delay });
    return timer;
  });
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => {
    if (!pending.delete(timer)) cancel(timer);
  });
  return {
    pending,
    async step(ms) {
      expect([...pending.values()].map(entry => entry.delay)).toEqual([ms]);
      const [[timer, { run }]] = pending;
      pending.delete(timer);
      await run();
    },
  };
}

it.each(['active', 'message', 'inbox', 'publication', 'archive'])('rechecks repeated %s failures without an idle event or a second prompt', async failure => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  let remaining = 3;
  state.unavailable = route => route.endsWith(`/${failure}`) && remaining-- > 0;
  state.publication = () => {
    if (failure === 'archive' && remaining-- > 0) throw Error('cannot read archive');
    return failure === 'publication' && remaining-- > 0;
  };
  await host.enqueue();
  await clock.step(5);
  const held = host.runtime.snapshot().revision;
  expect(host.rows()[0].devin.holdReason).toBe(['publication', 'archive'].includes(failure) ? 'waiting-publication' : 'disconnected');
  await clock.step(2_000);
  await clock.step(4_000);
  expect(host.runtime.snapshot().revision).toBe(held);
  expect(state.posts).toHaveLength(0);
  await clock.step(8_000);
  expect(host.rows()[0].devin.holdReason).toBe('outcome-unknown');
  await clock.step(2_000);
  state.outcome = 'complete';
  await clock.step(4_000);
  expect((await host.receipt()).status).toBe('delivered');
  expect(state.posts).toHaveLength(1);
  expect(clock.pending.size).toBe(0);
});

it.each(['stop', 'remove', 'take', 'shutdown'])('caps long publication holds and clears the timer on %s', async action => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.blocked = true;
  const { itemId } = await host.enqueue();
  await clock.step(5);
  const held = host.runtime.snapshot().revision;
  for (const ms of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) await clock.step(ms);
  expect(host.runtime.snapshot().revision).toBe(held);
  expect(state.calls.filter(route => route.endsWith('/active'))).toHaveLength(8);
  if (action === 'shutdown') await host.close();
  if (action === 'remove') await host.runtime.remove(sessionId, itemId);
  if (action === 'take') await host.runtime.take(sessionId, itemId, input().clientKey);
  if (action === 'stop') {
    host.stop();
    await host.runtime.flush();
    expect(host.rows()[0].devin.holdReason).toBe('stopped');
  }
  expect(clock.pending.size).toBe(0);
  expect(state.posts).toHaveLength(0);
});

it('backs off after a late publication block and coalesces overlapping readiness checks', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const checking = Promise.withResolvers();
  const release = Promise.withResolvers();
  state.publication = vi.fn().mockReturnValue(false).mockReturnValueOnce(false).mockReturnValueOnce(true)
    .mockImplementationOnce(() => { checking.resolve(); return release.promise; });
  await host.enqueue();
  await clock.step(5);
  expect(host.rows()[0].devin.holdReason).toBe('waiting-publication');
  expect(state.posts).toHaveLength(0);
  const retry = clock.step(2_000);
  await checking.promise;
  host.runtime.release(sessionId);
  await clock.step(5);
  expect(state.publication).toHaveBeenCalledTimes(3);
  release.resolve(false);
  await retry;
  expect((await host.receipt()).status).toBe('delivered');
  expect(state.posts).toHaveLength(1);
  expect(clock.pending.size).toBe(0);
});

it('never retries a refused selection on the readiness clock', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  await host.enqueue();
  state.revoked = true;
  await clock.step(5);
  expect(host.rows()[0].devin.holdReason).toBe('admission-refused');
  expect(clock.pending.size).toBe(0);
  expect(state.posts).toHaveLength(0);
});

const native = 'C:\\Queue Test\\one\\project';
const ui = 'C:/Queue Test/one/project';
const windows = it.runIf(process.platform === 'win32');

it('checks bundled host eligibility before and after folder trust', async () => {
  const local = { external: false, ready: true, restarting: false, wrapperType: 'bundled-server', isolated: false };
  const trusted = vi.fn(async () => true);
  for (const change of [{ external: true }, { ready: false }, { restarting: true }, { wrapperType: null }, { isolated: true }]) {
    expect(await trustedQueueDirectory(directory, () => ({ ...local, ...change }), trusted)).toBe(false);
  }
  expect(await trustedQueueDirectory('/nodes/other/project', () => local, trusted)).toBe(false);
  expect(trusted).not.toHaveBeenCalled();
  expect(await trustedQueueDirectory(directory, () => local, trusted)).toBe(true);
  expect(await trustedQueueDirectory(directory, () => local, async () => false)).toBe(false);
  expect(await trustedQueueDirectory(directory, () => local, async () => {
    local.restarting = true;
    return true;
  })).toBe(false);
});

it('only translates Windows drive paths on Windows', () => {
  expect(nativeQueueDirectory(ui, 'linux')).toBe(ui);
  expect(nativeQueueDirectory(native, 'darwin')).toBe(native);
  expect(nativeQueueDirectory('C:/', 'win32')).toBe('C:\\');
  expect(nativeQueueDirectory('C:relative/path', 'win32')).toBe('C:relative/path');
  expect(nativeQueueDirectory('C:/one/../project', 'win32')).toBe('C:\\one\\..\\project');
  expect(nativeQueueDirectory('//host/share', 'win32')).toBe('//host/share');
});

windows('keeps one trusted native pin through UI capture, Stop, restart and explicit Send', async () => {
  const { start, state } = fixture(native);
  const first = start();
  const { itemId } = await first.enqueue({ ...input(), directory: ui });
  first.runtime.processPayload({ type: 'session.updated', properties: { info: { id: sessionId, directory: native, projectID: state.projectID } } });
  first.stop();
  await first.close();
  const next = start();
  const receipt = await next.receipt();
  expect(receipt).toMatchObject({ itemId, session: { directory: ui, items: [{ devin: { holdReason: 'stopped', canSend: true } }] } });
  expect(await next.enqueue({ ...input(), directory: native })).toMatchObject({ itemId, status: 'queued' });
  const second = await next.enqueue({ ...input('fixture-two'), directory: 'C:\\Queue Test/one\\project' });
  expect(second.session.directory).toBe(ui);
  await next.runtime.remove(sessionId, second.itemId);
  state.outcome = 'complete';
  state.busy = false;
  await next.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: (await next.receipt()).revision }, { itemId });
  await vi.waitFor(async () => expect(await next.receipt()).toMatchObject({ status: 'delivered', itemId }));
  await next.close();
  const last = start();
  expect(await last.enqueue({ ...input(), directory: ui })).toMatchObject({ status: 'delivered', itemId });
  expect(await last.enqueue({ ...input(), directory: native })).toMatchObject({ status: 'delivered', itemId });
  expect(state.posts.map(row => row.text)).toEqual(['fixture-one']);
  expect(state.trusted.mock.calls.every(([dir]) => dir === native)).toBe(true);
});

it.each([
  ['/test/queue', '/test\\queue'],
  ['C:/Queue Test/one/project', 'D:\\Queue Test\\one\\project'],
  ['C:/Queue Test/one/project', 'C:\\Queue Test\\two\\project'],
  ['C:/Queue Test/one/project', 'C:\\Queue Test\\One\\project'],
])('does not equate %s with another SDK location %s', async (requested, actual) => {
  const { start, state } = fixture(process.platform === 'win32' && requested === ui ? native : requested);
  state.directory = actual;
  await start().enqueue({ ...input(), directory: requested }, 409);
  expect(state.calls).toEqual([`/api/session/${sessionId}`]);
  expect(state.posts).toEqual([]);
});

windows('a real move prevents Send even when the new folder has the same name', async () => {
  const { start, state } = fixture(native);
  const host = start();
  const { itemId } = await host.enqueue({ ...input(), directory: ui });
  const moved = 'C:\\Queue Test\\two\\project';
  host.runtime.processPayload({ type: 'session.updated', properties: { info: { id: sessionId, directory: moved, projectID: state.projectID } } });
  const receipt = await host.receipt();
  expect(receipt.session.directory).toBe(moved);
  expect(host.rows()[0].devin.canSend).toBe(false);
  await host.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: receipt.revision }, { itemId }, 409);
  await host.enqueue({ ...input(), directory: moved }, 409);
  expect(state.posts).toHaveLength(0);
});

windows('checks trust before capture and again after restart, and refuses changed project identity', async () => {
  const { start, state } = fixture(native);
  const first = start();
  state.trusted.mockResolvedValueOnce(false);
  await first.enqueue({ ...input(), directory: ui }, 409);
  expect(state.calls).toEqual([]);
  await first.enqueue({ ...input(), directory: ui });
  await first.close();
  const before = state.calls.slice();
  state.trusted.mockClear().mockResolvedValue(false);
  state.busy = false;
  const next = start();
  await vi.waitFor(() => expect(state.trusted).toHaveBeenCalledWith(native));
  expect(state.calls).toEqual(before);
  const { revision: current, itemId } = await next.receipt();
  await next.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: current }, { itemId }, 409);
  expect((await next.receipt()).revision).toBe(current);
  state.trusted.mockImplementation(async dir => dir === native);
  state.projectID = 'proj_other';
  next.idle();
  await vi.waitFor(() => expect(next.rows()[0].devin.holdReason).toBe('selection-changed'));
  expect(state.posts).toEqual([]);
});

it('recovers a lost POST response only by exact proof across restart', async () => {
  const { start, state } = fixture();
  const first = start();
  const { itemId } = await first.enqueue();
  first.idle();
  await vi.waitFor(() => expect(first.rows()[0]?.devin.holdReason, state.calls.join()).toBe('outcome-unknown'));
  expect(state.posts).toMatchObject([{ delivery: 'queue', metadata: { openchamberDevinQueue: true } }]);
  await first.close();
  const second = start();
  expect(await second.enqueue()).toMatchObject({ itemId, status: 'queued' });
  await expect(second.runtime.remove(sessionId, itemId)).rejects.toMatchObject({ status: 409 });
  state.outcome = 'complete';
  const message = state.messages.get(state.posts[0].id);
  message.metadata.openchamberDevin.agent = 'another-agent';
  second.idle();
  await vi.waitFor(() => expect(state.calls.filter(route => route.includes('/message/')).length).toBeGreaterThan(1));
  expect((await second.receipt()).status).toBe('queued');
  message.metadata.openchamberDevin.agent = 'build';
  second.idle();
  await vi.waitFor(async () => expect(await second.receipt()).toMatchObject({ status: 'delivered', itemId }));
  expect(await second.enqueue()).toMatchObject({ status: 'delivered', itemId });
  expect(state.posts).toHaveLength(1);
});

const forbidden = () => Response.json({ _tag: 'ForbiddenError', message: 'Access denied' }, { status: 403 });

function failWritesAfter(successes) {
  const rename = fs.promises.rename;
  const writes = vi.spyOn(fs.promises, 'rename');
  for (let i = 0; i < successes; i++) writes.mockImplementationOnce(rename);
  return writes.mockRejectedValue(Error('disk full'));
}

function manual(host, receipt, status = 200) {
  return host.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: receipt.revision }, { itemId: receipt.itemId }, status);
}

it('rejects Send waiting on trust across a failed Stop write and requires a fresh action', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const receipt = await host.enqueue();
  const checking = Promise.withResolvers();
  const trust = Promise.withResolvers();
  state.trusted.mockImplementationOnce(() => { checking.resolve(); return trust.promise; });
  const stale = manual(host, receipt, 409);
  await checking.promise;
  const disk = failWritesAfter(0);
  host.stop();
  await host.runtime.flush();
  expect(disk).toHaveBeenCalledOnce();
  disk.mockRestore();
  trust.resolve(true);
  await stale;
  await manual(host, receipt, 409);
  expect(host.rows()[0].devin.canSend).toBe(false);
  const calls = state.calls.slice();
  await clock.step(2_000);
  expect(state.calls).toEqual(calls);
  expect(host.rows()[0].devin.holdReason).toBe('stopped');
  expect(clock.pending.size).toBe(0);
  await manual(host, await host.receipt());
  await clock.step(5);
  expect(state.posts.map(post => post.text)).toEqual(['fixture-one']);
});

it('rejects a Send serialized behind a failed write when Stop arrives before its turn', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  const receipt = await host.enqueue();
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const disk = failWritesAfter(0).mockImplementationOnce(() => { writing.resolve(); return resume.promise; });
  const order = host.call('PUT', '/order', { itemIds: [receipt.itemId] }, {}, 500);
  await writing.promise;
  const trusted = Promise.withResolvers();
  state.trusted.mockImplementationOnce(async () => { trusted.resolve(); return true; });
  const send = manual(host, receipt, 409);
  await trusted.promise;
  await new Promise(resolve => setImmediate(resolve));
  host.stop();
  resume.reject(Error('disk full'));
  await Promise.all([order, send, host.runtime.flush()]);
  expect(disk).toHaveBeenCalledTimes(2);
  disk.mockRestore();
  await clock.step(2_000);
  expect(host.rows()[0].devin.holdReason).toBe('stopped');
  expect(state.posts).toEqual([]);
});

it('keeps Stop authoritative when it arrives during the Send rename and its own write fails', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  const receipt = await host.enqueue();
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const rename = fs.promises.rename;
  const disk = failWritesAfter(0).mockImplementationOnce(async (...args) => {
    writing.resolve();
    await resume.promise;
    return rename(...args);
  });
  const send = manual(host, receipt, 409);
  await writing.promise;
  host.stop();
  resume.resolve();
  await send;
  await host.runtime.flush();
  expect(disk).toHaveBeenCalledTimes(2);
  disk.mockRestore();
  await clock.step(2_000);
  expect(host.rows()[0].devin.holdReason).toBe('stopped');
  expect(state.posts).toEqual([]);
  expect(clock.pending.size).toBe(0);
});

it('saves a stopped tail behind a held head and lets only a new row run after reorder', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const first = await host.enqueue();
  host.stop();
  await host.runtime.flush();
  const second = await host.enqueue(input('fixture-two'));
  const disk = failWritesAfter(0);
  host.stop();
  await host.runtime.flush();
  disk.mockRestore();
  await clock.step(2_000);
  expect(host.rows().map(row => row.devin.holdReason)).toEqual(['stopped', 'stopped']);
  const third = await host.enqueue(input('fixture-three'));
  await host.runtime.reorder(sessionId, [third.itemId, second.itemId, first.itemId]);
  await clock.step(5);
  expect(state.posts.map(post => post.text)).toEqual(['fixture-three']);
  expect(clock.pending.size).toBe(0);
});

it.each(['admission-refused', 'selection-changed'])('preserves unsaved %s through disconnect, reconnect and explicit Send', async reason => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const receipt = await host.enqueue();
  state.revoked = reason === 'admission-refused';
  if (!state.revoked) state.revision = 'c'.repeat(64);
  const disk = failWritesAfter(0);
  await clock.step(5);
  expect(disk).toHaveBeenCalledOnce();
  disk.mockRestore();
  const before = state.calls.slice();
  host.connection(false);
  await host.runtime.flush();
  state.revoked = false;
  state.revision = revision;
  host.connection(true);
  if (clock.pending.size) await clock.step(5);
  expect(state.calls).toEqual(before);
  expect(host.rows()[0].devin.holdReason).toBe(reason);
  await manual(host, receipt, 409);
  await manual(host, await host.receipt());
  await clock.step(5);
  expect(state.posts.map(post => post.text)).toEqual(['fixture-one']);
});

it('does not let an earlier trust check erase a refusal or restore a removed row', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  const receipt = await host.enqueue();
  const checking = Promise.withResolvers();
  const trust = Promise.withResolvers();
  state.trusted.mockImplementationOnce(() => { checking.resolve(); return trust.promise; });
  const send = manual(host, receipt, 409);
  await checking.promise;
  const disk = failWritesAfter(0);
  state.revoked = true;
  await clock.step(5);
  disk.mockRestore();
  state.revoked = false;
  trust.resolve(true);
  await send;
  await host.runtime.remove(sessionId, receipt.itemId);
  host.connection(false);
  host.connection(true);
  await host.runtime.flush();
  expect((await host.receipt()).status).toBe('cancelled');
  expect(state.posts).toEqual([]);
  expect(clock.pending.size).toBe(0);
});

it('saves a failed refusal on reorder and restores the held row after restart', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const first = await host.enqueue();
  const second = await host.enqueue(input('fixture-two'));
  state.revoked = true;
  const disk = failWritesAfter(0);
  await clock.step(5);
  host.connection(false);
  await host.runtime.flush();
  disk.mockRestore();
  await host.runtime.reorder(sessionId, [second.itemId, first.itemId]);
  await host.close();
  state.revoked = false;
  const next = start();
  await next.receipt();
  await clock.step(5);
  expect(next.rows()[0].devin.holdReason).toBe('admission-refused');
  expect(state.posts.map(post => post.text)).toEqual(['fixture-two']);
  expect(clock.pending.size).toBe(0);
});

it.each([
  ['refusal evidence', 1, 'admission-refused'],
  ['confirmed refusal', 2, 'admission-refused'],
  ['stopped', 1, 'stopped'],
  ['unknown', 1, 'outcome-unknown'],
])('recovers a failed %s write without another prompt or event', async (failure, successes, reason) => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  if (reason === 'admission-refused') state.prompt = forbidden;
  if (reason === 'stopped') state.outcome = 'stopped';
  await host.enqueue();
  const writes = failWritesAfter(successes);
  await clock.step(5);
  expect(writes).toHaveBeenCalledTimes(successes + 1);
  expect(host.rows()[0].devin).toMatchObject({ phase: 'claimed', canSend: false });
  writes.mockRestore();
  await clock.step(2_000);
  expect(host.rows()[0].devin.holdReason).toBe(reason);
  if (failure === 'unknown') {
    expect(host.rows()[0].devin.canRemove).toBe(false);
    state.outcome = 'complete';
    await clock.step(4_000);
    expect((await host.receipt()).status).toBe('delivered');
  }
  expect(clock.pending.size).toBe(0);
  expect(state.posts).toHaveLength(1);
});

it.each([1, 2])('uses only durable refusal evidence after restart with %i successful writes', async successes => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.prompt = forbidden;
  await host.enqueue();
  const writes = failWritesAfter(successes);
  await clock.step(5);
  await host.close();
  expect(clock.pending.size).toBe(0);
  writes.mockRestore();
  const next = start();
  await next.receipt();
  await clock.step(5);
  if (successes === 1) {
    await clock.step(2_000);
    expect(next.rows()[0].devin).toMatchObject({ phase: 'claimed', holdReason: 'outcome-unknown', canSend: false });
  } else {
    expect(next.rows()[0].devin.holdReason).toBe('admission-refused');
    expect(clock.pending.size).toBe(0);
  }
  expect(state.posts).toHaveLength(1);
});

it.each(['stop', 'claim', 'refused'])('recovers the pre-dispatch %s write without bypassing admission', async action => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  await host.enqueue();
  const writes = failWritesAfter(0);
  state.revoked = action === 'refused';
  if (action === 'stop') {
    host.stop();
    await host.runtime.flush();
  } else await clock.step(5);
  await clock.step(2_000);
  expect(writes).toHaveBeenCalledTimes(2);
  expect(state.posts).toHaveLength(0);
  writes.mockRestore();
  state.revoked = false;
  await clock.step(4_000);
  if (action === 'claim') {
    expect(state.calls.filter(route => route.endsWith('/selected'))).toHaveLength(3);
    expect(state.posts).toHaveLength(1);
  } else {
    expect(host.rows()[0].devin.holdReason).toBe(action === 'stop' ? 'stopped' : 'admission-refused');
    expect(state.posts).toHaveLength(0);
  }
  expect(clock.pending.size).toBe(0);
});

it('does not apply a failed hold to a replacement head', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  const { itemId } = await host.enqueue();
  await host.enqueue(input('fixture-two'));
  const writes = failWritesAfter(0);
  state.revoked = true;
  await clock.step(5);
  writes.mockRestore();
  state.revoked = false;
  await host.runtime.remove(sessionId, itemId);
  await clock.step(5);
  expect(state.posts.map(post => post.text)).toEqual(['fixture-two']);
  expect(clock.pending.size).toBe(0);
});

it('respects Stop while a late publication hold is waiting for disk recovery', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.publication = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  await host.enqueue();
  const writes = failWritesAfter(1);
  await clock.step(5);
  expect(host.rows()[0].devin.phase).toBe('claimed');
  host.stop();
  await host.runtime.flush();
  writes.mockRestore();
  await clock.step(2_000);
  expect(host.rows()[0].devin.holdReason).toBe('stopped');
  expect(state.posts).toHaveLength(0);
  expect(clock.pending.size).toBe(0);
});

it('retries only the delivery write until it can expose the following row', async () => {
  const clock = dispatchClock();
  const { start, state } = fixture();
  const host = start();
  state.busy = false;
  state.outcome = 'complete';
  await host.enqueue();
  await host.enqueue(input('fixture-two'));
  const writes = failWritesAfter(1);
  await clock.step(5);
  const reads = state.calls.slice();
  for (const ms of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) await clock.step(ms);
  expect(writes).toHaveBeenCalledTimes(9);
  expect(host.rows()[0].devin.phase).toBe('claimed');
  writes.mockRestore();
  await clock.step(60_000);
  expect(state.calls).toEqual(reads);
  expect((await host.receipt()).status).toBe('delivered');
  await clock.step(5);
  expect(state.posts.map(post => post.text)).toEqual(['fixture-one', 'fixture-two']);
  expect(clock.pending.size).toBe(0);
});

it('keeps a refused message editable across restart and only sends again on explicit Send', async () => {
  const { start, state } = fixture();
  state.prompt = forbidden;
  const first = start();
  const { itemId } = await first.enqueue();
  first.idle();
  await vi.waitFor(() => expect(first.rows()[0]).toMatchObject({ text: 'fixture-one', devin: {
    phase: 'queued', holdReason: 'admission-refused', canEdit: true, canRemove: true, canSend: true,
  } }));
  await first.close();
  const next = start();
  const receipt = await next.receipt();
  expect(receipt.session.sendingId).toBeNull();
  expect(receipt.session.items[0].devin.holdReason).toBe('admission-refused');
  expect(state.posts).toHaveLength(1);
  state.prompt = undefined;
  state.outcome = 'complete';
  await next.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: receipt.revision }, { itemId });
  await vi.waitFor(async () => expect((await next.receipt()).status).toBe('delivered'));
  expect(state.posts.map(post => post.text)).toEqual(['fixture-one', 'fixture-one']);
  expect(state.posts[1].id).not.toBe(state.posts[0].id);
});

it.each([
  ['conflict', () => Response.json({ _tag: 'ConflictError', message: 'Duplicate' }, { status: 409 })],
  ['server error', () => Response.json({ _tag: 'ForbiddenError', message: 'Access denied' }, { status: 500 })],
  ['malformed refusal', () => new Response('denied', { status: 403 })],
  ['transport loss', () => { throw Error('lost ACK'); }],
])('holds %s despite empty history, Stop and restart', async (_, prompt) => {
  const { start, state } = fixture();
  state.prompt = prompt;
  const host = start();
  const { itemId } = await host.enqueue();
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('outcome-unknown'));
  host.stop();
  await host.close();
  const next = start();
  const receipt = await next.receipt();
  expect(receipt.session.items[0].devin).toMatchObject({ phase: 'claimed', canEdit: false, canRemove: false, canSend: false });
  await next.call('POST', '/items/:itemId/send', { clientKey: input().clientKey, revision: receipt.revision }, { itemId }, 409);
  expect(state.posts).toHaveLength(1);
});

it('retains refusal evidence until an exact missing message read succeeds after restart', async () => {
  const { start, state } = fixture();
  state.prompt = forbidden;
  state.history = () => Response.json({ _tag: 'MessageNotFoundError', sessionID: sessionId, messageID: 'wrong', message: 'missing' }, { status: 404 });
  const host = start();
  const { itemId } = await host.enqueue();
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('outcome-unknown'));
  await host.close();
  state.history = undefined;
  const next = start();
  await vi.waitFor(() => expect(next.rows()[0]?.devin.holdReason).toBe('admission-refused'));
  await next.call('POST', '/items/:itemId/take', { clientKey: input().clientKey }, { itemId });
  expect((await next.receipt()).status).toBe('taken');
  expect(state.posts).toHaveLength(1);
});

it('does not post if permission is revoked after queue capture', async () => {
  const { start, state } = fixture();
  const host = start();
  const { itemId } = await host.enqueue();
  state.revoked = true;
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('admission-refused'));
  await host.runtime.remove(sessionId, itemId);
  expect((await host.receipt()).status).toBe('cancelled');
  expect(state.posts).toHaveLength(0);
});

it('unlocks a stopped preparation only with the exact managed cancellation', async () => {
  const { start, state } = fixture();
  const host = start();
  state.prompt = () => { host.stop(); throw Error('interrupted'); };
  await host.enqueue();
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('outcome-unknown'));
  state.outcome = 'stopped';
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin).toMatchObject({ phase: 'queued', holdReason: 'stopped', canEdit: true }));
  expect(state.posts).toHaveLength(1);
});

it('drops deleted session payloads without freeing an uncertain key for replay', async () => {
  const { start, state } = fixture();
  const host = start();
  await host.enqueue();
  await host.enqueue(input('fixture-two'));
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('outcome-unknown'));
  host.runtime.processPayload({ type: 'session.deleted', properties: { info: { id: sessionId } } });
  expect(host.rows()).toEqual([]);
  await host.close();
  const next = start();
  expect(await next.receipt()).toMatchObject({ status: 'missing', itemId: null });
  await next.enqueue(input(), 409);
  expect(await next.enqueue(input('fixture-two'))).toMatchObject({ status: 'cancelled', itemId: null });
  expect(state.posts).toHaveLength(1);
  expect(next.rows()).toEqual([]);
});

it('does not publish failed writes or overwrite a concurrent enqueue', async () => {
  const { start } = fixture();
  const host = start();
  vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Error('disk full'));
  await Promise.all([host.enqueue(input(), 500), host.enqueue(input('fixture-two'))]);
  expect(host.rows().map(row => row.text)).toEqual(['fixture-two']);
  await host.close();
  const next = start();
  expect(await next.receipt()).toMatchObject({ status: 'missing' });
  expect(next.rows().map(row => row.text)).toEqual(['fixture-two']);
});

it('rejects untrusted directories, commands, context and forged pins before capture', async () => {
  const { start, state } = fixture();
  const host = start();
  const body = input();
  await host.enqueue({ ...body, directory: '/elsewhere' }, 409);
  for (const extra of [{ text: '/run', content: '/run' }, { context: [{ kind: 'instruction', text: 'context' }] }, { pin: {} }]) {
    await host.enqueue({ ...body, item: { ...body.item, ...extra } }, 400);
  }
  expect(state.calls).toEqual([]);
  expect(host.rows()).toEqual([]);
});

it('never posts when the claim cannot be persisted', async () => {
  const { start, state } = fixture();
  const host = start();
  await host.enqueue();
  const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(Error('disk full'));
  host.idle();
  await vi.waitFor(() => expect(rename).toHaveBeenCalled());
  await host.runtime.flush();
  expect(host.rows()[0].devin.phase).toBe('queued');
  expect(state.posts).toEqual([]);
});

it('persists keyed cancellation and take, and reorders only editable rows', async () => {
  const { start } = fixture();
  const host = start();
  await host.call('DELETE', '/enqueues/:clientKey', undefined, { clientKey: 'fixture-gone' });
  const a = await host.enqueue();
  const b = await host.enqueue(input('fixture-two'));
  await host.call('POST', '/take', undefined, {}, 409);
  const ordered = await host.call('PUT', '/order', { itemIds: [b.itemId, a.itemId] });
  expect(ordered.session.items.map(row => row.id)).toEqual([b.itemId, a.itemId]);
  await host.call('POST', '/items/:itemId/take', { clientKey: 'fixture-two' }, { itemId: a.itemId }, 409);
  const taken = await host.call('POST', '/items/:itemId/take', { clientKey: input().clientKey }, { itemId: a.itemId });
  expect(taken.item).not.toHaveProperty('pin');
  await host.close();
  const next = start();
  expect(await next.enqueue()).toMatchObject({ status: 'taken', itemId: a.itemId });
  expect(await next.enqueue(input('fixture-gone'))).toMatchObject({ status: 'cancelled', itemId: null });
  expect(next.rows().map(row => row.id)).toEqual([b.itemId]);
});

it('fences Stop during verification and rejects a stale Send', async () => {
  const { start, state } = fixture();
  const host = start();
  const { itemId, revision: before } = await host.enqueue();
  state.check = host.stop;
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('stopped'));
  await host.call('POST', '/items/:itemId/send', { revision: before, clientKey: input().clientKey }, { itemId }, 409);
  state.check = undefined;
  state.blocked = true;
  await host.call('POST', '/items/:itemId/send', { revision: (await host.receipt()).revision, clientKey: input().clientKey }, { itemId });
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('waiting-publication'));
  state.blocked = false;
  state.revision = 'c'.repeat(64);
  host.idle();
  await vi.waitFor(() => expect(host.rows()[0].devin.holdReason).toBe('selection-changed'));
  expect(state.posts).toEqual([]);
});
