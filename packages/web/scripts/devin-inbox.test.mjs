import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Array as EffectArray, Effect, Semaphore } from 'effect';
import { expect, test } from 'vitest';
import { composerStop } from './devin-smoke/race.mjs';
import { guardPrompt } from '../server/lib/devin/admission.js';
import { checkBatch, checkLeadQueue, checkQueuePrompt, sealPrompt } from '../server/lib/devin/managed.js';
import { guardAdmission, guardDevinWorkers, guardSquadStream } from './devin-guard.mjs';

const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
const chunk = async name => {
  const source = await readFile(path.resolve(server, '../core/dist/chunks', `identity-${name}.js`), 'utf8');
  return guardAdmission(source, new Set()) ?? source;
};
const [ops, inbox, prepare, execution, mutex] = await Promise.all(['m3srd4mx', 'n9cjyfkm', '27dmjtn1', 'whba8e4f', '9r5xcnet'].map(chunk));
const part = (code, start, end) => code.slice(code.indexOf(start), code.indexOf(end, code.indexOf(start)));
const source = `export function make(Effect, Semaphore, sealPrompt, hook, state, Array, checkQueuePrompt, checkLeadQueue) {
  const { session, events, rows, kv } = state;
  const store = { get: () => Effect.succeed(session) };
  const get = () => Effect.promise(async () => { const prior = { ...session }; await state.read?.(); return prior; });
  const requireOpen2 = () => Effect.void;
  const Service118 = 'db', database = {}, FSUtil = { Service: 'fs' }, fs = {};
  const instances = { provide: () => effect => effect };
  const awaitActivation2 = Effect.void;
  const Service83 = Effect.succeed({ trigger: (_, name, event) => Effect.promise(async () => {
    await hook(event);
    return event;
  }) });
  const SessionInbox = { UserPayload: { make: value => value } };
  const materialize2 = value => Effect.promise(async () => { await state.materialize?.(); return value; });
  const commit2 = () => Effect.sync(() => { events.push('rewind'); rows.clear(); delete session.revert; });
  const execution = { isActive: () => Effect.succeed(!!state.active), poke: () => Effect.sync(() => events.push('wake')) };
  const WorkerKV = Effect.succeed({ get: key => Effect.succeed(kv.get(key)), set: (key, value) => Effect.sync(() => kv.set(key, value)) });
  const bus = { publish: (_, item) => Effect.sync(() => rows.delete(item.inboxID)) };
  const SessionEvent2 = { InboxCancelled: 'cancel' };
  const pending = () => Effect.sync(() => [...rows.values()]);
  const db = { transaction: fn => fn() };
  const silence2 = () => Effect.void;
  ${part(inbox, 'function plan2(', 'var has2 =')}
  const ring2 = () => Effect.sync(() => events.push('ring'));
  const coordinator = { interrupt: () => Effect.succeed(false), poke: () => Effect.sync(() => events.push('resume')) };
  const LifecycleConflict2 = class { *[Symbol.iterator]() { return yield* Effect.fail({ _tag: 'SessionInbox.LifecycleConflict' }); } };
  const PromptConflictError2 = class { constructor() { return Effect.fail(new Error('stopped')); } };
  ${part(mutex, 'var makeUnsafe2 =', 'var make53 =')}
  ${part(prepare, 'var prepare2 =', 'var materialize2 =')}
  const admission = Effect.runSync(Effect.gen(function* () {
    ${part(inbox, 'const locks =', 'const publishMutation =')}
    return { serialized, tracking, requireFresh, reserveQueue, stopDevin, guardControl,
      reconcile: ({id}) => Effect.succeed(rows.get(id)),
      admit: ({id, item}) => Effect.promise(async () => {
        await state.insert?.();
        events.push('insert');
        rows.set(id, { id, type: item.type, metadata: item.payload.metadata, delivery: item.delivery });
        return item;
      }),
      compactUnlocked: () => Effect.sync(() => events.push('compact')) };
  }));
  const inbox = admission;
  const controls = { ${part(execution, 'interrupt: (sessionID, options)', 'resume: coordinator.run')} };
  ${part(ops, 'const prompt = Effect.fn("Session.prompt")', 'const shell =')}
  ${part(ops, 'const compact = Effect.fn("Session.compact")', 'const wait =')}
  return { prompt, compact, ...controls };
}`;
const { make } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
const modelID = `local-${'a'.repeat(64)}`;
const revision = 'b'.repeat(64);
const model = { providerID: 'devin', id: modelID };
const ordinary = { providerID: 'other', id: 'one' };
function fixture(kv = new Map()) {
  const session = { id: 'ses_one', model, agent: 'build', location: { directory: '/fixture' } };
  const state = { kv, session, events: [], rows: new Map() };
  const hook = guardPrompt({ session: async () => session, storage: { get: async () => undefined } }, {
    async selected() {
      await state.select?.();
      return { revision, selected: { modelID } };
    },
  }, new AbortController().signal);
  const host = make(Effect, Semaphore, sealPrompt, hook, state, EffectArray, checkQueuePrompt, checkLeadQueue);
  const queue = (overrides = {}) => Effect.runPromise(host.prompt(session.id, {
    id: 'msg_queue', text: 'Queued', delivery: 'queue', metadata: { openchamberDevinQueue: true,
      openchamberDevin: { version: 1, sessionID: session.id, messageID: 'msg_queue', modelID, revision, agent: 'build' } }, ...overrides,
  }));
  const send = (id, delivery = 'steer') => Effect.runPromise(host.prompt(session.id, { id, delivery, text: id,
    metadata: session.model === model ? { openchamberDevin: { version: 1, messageID: id, sessionID: session.id, modelID, revision, agent: session.agent } } : undefined }));
  const stop = (resume = false) => {
    if (!resume) return Effect.runPromise(host.interrupt(session.id));
    return composerStop({ origin: new URL('http://composer.invalid') }, session.id, async wire => {
      const query = new URL(wire.url).searchParams;
      const interrupted = await Effect.runPromise(host.interrupt(session.id, { resume: query.get('resume') === 'true' }));
      return Response.json({ interrupted });
    });
  };
  return { state, send, stop, queue, compact: () => Effect.runPromise(host.compact(session.id, { id: 'msg_compact' })) };
}

test('reserved Watch IDs are not user prompts and both Stop modes cancel a pending private wake', async () => {
  for (const resume of [true, false]) {
    const { state, send, stop } = fixture();
    const id = 'msg_wake_ocw1';
    await expect(send(id)).rejects.toBeDefined();
    expect(state.events).toEqual([]);
    state.rows.set(id, { id, delivery: 'steer', type: 'synthetic', metadata: { openchamberDevinWake: {} } });
    await stop(resume);
    expect(state.rows.size).toBe(0);
    expect([...state.kv.values()]).toContainEqual([id]);
  }
});

test('server queue requires isolated idle admission, stable IDs and no steer conversion', async () => {
  const { state, queue } = fixture();
  for (const change of [{ delivery: 'steer' }, { resume: false }, { files: [{}] }, { skills: ['one'] }, { text: '/compact' }]) {
    await expect(queue(change)).rejects.toThrow();
  }
  state.active = true;
  await expect(queue()).rejects.toThrow();
  state.active = false;
  state.rows.set('other', { id: 'other' });
  await expect(queue()).rejects.toThrow();
  expect(state.events).toEqual([]);
  expect(state.kv.size).toBe(0);
  state.rows.clear();
  await queue();
  expect(state.rows.get('msg_queue').metadata.openchamberDevinQueue).toBe(true);
  await expect(queue({ text: 'different' })).rejects.toThrow();
  expect(state.events).toEqual(['insert', 'wake']);
  await expect(fixture(state.kv).queue()).rejects.toThrow();
});

test('server queue cannot race Stop or a selection change before admission', async () => {
  for (const change of ['stop', 'switch']) {
    const { state, queue, stop } = fixture();
    const gate = barrier();
    state.select = gate.wait;
    const attempt = queue();
    await gate.started;
    if (change === 'stop') await stop(true);
    else state.session.model = ordinary;
    gate.release();
    await expect(attempt).rejects.toThrow();
    expect(state.events).toEqual([]);
    expect(state.rows.size).toBe(0);
  }
});

function barrier() {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  return { started: started.promise, release: release.resolve, wait: () => { started.resolve(); return release.promise; } };
}

test.each([false, true])('Stop during selected prevents admission and retries across restart, resume=%s', async resume => {
  const { state, send, stop } = fixture();
  const gate = barrier();
  state.select = gate.wait;
  const pending = send('msg_stopped');
  await gate.started;
  expect(state.rows.size).toBe(0);
  await stop(resume);
  gate.release();
  await expect(pending).rejects.toThrow('stopped');
  expect(state.events).toEqual([]);
  const restarted = fixture(state.kv);
  await expect(restarted.send('msg_stopped')).rejects.toThrow('stopped');
  await restarted.send('msg_fresh');
  expect([...restarted.state.rows.keys()]).toEqual(['msg_fresh']);
  expect(restarted.state.events).toEqual(['insert', 'wake']);
});

test.each([[true, false], [false, false], [true, true], [false, true]])('Stop before first read, Devin=%s resume=%s', async (devin, resume) => {
  const { state, send, stop } = fixture();
  if (!devin) state.session.model = ordinary;
  const gate = barrier();
  state.read = gate.wait;
  const pending = send('msg_early');
  await gate.started;
  await stop(resume);
  gate.release();
  if (devin) await expect(pending).rejects.toThrow('stopped');
  else await pending;
  expect(state.events).toEqual(devin ? [] : ['insert', 'wake']);
});

test.each([false, true])('Stop waits for an insert inside the lock and preserves durable and ordinary rows, resume=%s', async resume => {
  const { state, send, stop } = fixture();
  await send('msg_queue', 'queue');
  state.rows.set('ordinary', { id: 'ordinary', type: 'user', delivery: 'steer' });
  const gate = barrier();
  state.insert = gate.wait;
  const pending = send('msg_stopped');
  await gate.started;
  const stopping = stop(resume);
  gate.release();
  await Promise.all([pending, stopping]);
  if (resume) {
    expect([...state.rows.keys()]).toEqual(['msg_queue', 'ordinary', 'msg_stopped']);
    expect(state.events).toContain('resume');
    expect(state.kv.size).toBe(0);
  } else {
    expect([...state.rows.keys()]).toEqual(['msg_queue', 'ordinary']);
    await expect(send('msg_stopped')).rejects.toThrow('stopped');
  }
});

test('Composer Stop resumes only admitted steers while fencing all preparing IDs', async () => {
  const { state, send, stop } = fixture();
  await send('msg_admitted');
  await send('msg_queued', 'queue');
  const gates = [barrier(), barrier()];
  let next = 0;
  state.select = () => gates[next++].wait();
  const preparing = [send('msg_waiting'), send('msg_other', 'queue')];
  await Promise.all(gates.map(gate => gate.started));
  await stop(true);
  expect(state.events.slice(-2)).toEqual(['ring', 'resume']);
  for (const gate of gates) gate.release();
  for (const pending of preparing) await expect(pending).rejects.toThrow('stopped');
  expect([...state.rows.keys()]).toEqual(['msg_admitted', 'msg_queued']);
  expect([...state.kv.values()].flat().sort()).toEqual(['msg_other', 'msg_waiting']);
  expect(state.events.filter(event => event === 'insert')).toHaveLength(2);
});

test.each(['devin', 'held', 'private', 'pending'])('refuses %s compaction before rewind, inbox mutation or wake', async kind => {
  const { state, compact, send } = fixture();
  if (kind === 'pending') await send('msg_pending');
  if (kind !== 'devin') state.session.model = ordinary;
  if (kind === 'held' || kind === 'private') {
    const prefix = 'openchamber.devin'.split('').map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    state.kv.set('plugin:' + prefix + ':devin-' + kind + '/ses_one', ['msg_private']);
  }
  state.session.revert = { messageID: 'msg_old' };
  state.rows.set('other', { id: 'other' });
  const before = structuredClone(state);
  await expect(compact()).rejects.toThrow(/cannot be compacted/);
  expect(state).toEqual(before);
});

test('a revoked ordinary squad cannot stream after preparation, while an active one can', async () => {
  const runner = guardDevinWorkers(await chunk('bzbybr1f'));
  const step = guardSquadStream(await chunk('px1bjyn8'));
  const attempt = `export function run(Effect, loaded, checkBatch, llm, binding) {
    const inbox = { list: () => Effect.succeed([{ id: 'new-work' }]) };
    const squadClaim = undefined, inputs = [], sessionID = loaded.session.id;
    const store = { get: () => Effect.succeed(loaded.session) };
    const workerStorage = { get: () => Effect.succeed(undefined) };
    const toSessionError2 = error => error;
    class StepFailedError2 { constructor({ error }) { return Effect.fail(error); } }
    const input = {
      ${part(runner, 'assertSquad: squadClaim', 'isLocationClosed: lifecycle.isClosed')}
      prepared: {}
    };
    return Effect.runPromise(Effect.gen(function* () {
      ${part(step, 'if (input.assertSquad)', '.pipe(Stream.provideContext')};
      return providerStream;
    }));
  }`;
  const { run } = await import(`data:text/javascript,${encodeURIComponent(attempt)}`);
  const session = { id: 'ses_one', agent: 'build', model: ordinary, metadata: { openchamber: { kind: 'workflow-agent', poolId: 'pool_one' } } };
  const loaded = { session, model: { ref: ordinary }, agent: { id: session.agent }, messages: [] };
  let approved = true;
  let calls = 0;
  const verify = (...args) => checkBatch(...args, () => { if (!approved) throw new Error('Revoked'); });
  const llm = { stream: () => ++calls };
  expect(await run(Effect, loaded, verify, llm)).toBe(1);
  await expect(run(Effect, loaded, verify, llm, { wake: {} })).rejects.toThrow(/no longer isolated/);
  approved = false;
  await expect(run(Effect, loaded, verify, llm)).rejects.toThrow(/assignment changed/);
  expect(calls).toBe(1);
});

test('switching to Devin before a staged ordinary prompt commits preserves the rewind', async () => {
  const { state, send } = fixture();
  state.session.model = ordinary;
  state.session.revert = { messageID: 'msg_old' };
  const gate = barrier();
  state.materialize = gate.wait;
  const pending = send('msg_late');
  await gate.started;
  state.session.model = model;
  gate.release();
  await expect(pending).rejects.toThrow();
  expect(state.events).toEqual([]);
  expect(state.session.revert).toEqual({ messageID: 'msg_old' });
});

test('ordinary compaction still commits the staged rewind and wakes the session', async () => {
  const { state, compact } = fixture();
  state.session.model = ordinary;
  state.session.revert = { messageID: 'msg_old' };
  await compact();
  expect(state.events).toEqual(['rewind', 'compact', 'wake']);
});
