import { expect, test } from 'vitest';
import { DateTime, Effect, Schema } from 'effect';
import { SessionMessage } from '@opencode/schema/session-message';
import { pathToFileURL } from 'node:url';
import { devinInputs } from '../server/lib/devin/context.js';
import { resolveDevinSelection } from '@openchamber/sdk/devin';
import { devinPermissions, directDevinTools, finishDevinTurn, managedDevinSdk } from './devin-plugin.mjs';
import { guardAdmission, guardDevinWorkers } from './devin-guard.mjs';
import { readFile, realpath } from 'node:fs/promises';
import { checkBatch } from '../server/lib/devin/managed.js';
import path from 'node:path';

const load = source => import(`data:text/javascript,${encodeURIComponent(source)}`);

test('only the managed Devin plugin receives the private snapshot reader', async () => {
  const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
  const core = await readFile(path.resolve(server, '../core/dist/chunks/identity-w50tshzp.js'), 'utf8');
  const adapter = await readFile(new URL('../node_modules/@opencode/plugin/dist/promise/adapter.js', import.meta.url), 'utf8');
  const tags = new Set();
  const code = devinPermissions(core, tags);
  const bridge = devinPermissions(adapter, tags);
  const factory = code.slice(code.indexOf('return (pluginID) => ({'), code.indexOf('var make27 ='));
  const session = bridge.slice(bridge.indexOf('session: {\n                    hook:'), bridge.indexOf('remove: adaptApiMethod(SessionEndpoints'));
  const { build } = await load(`export function build(plugin, sessions) {
    const storage2 = () => ({}), kv = {}, baseContext = { session: sessions.base };
    const make = (() => {
      ${factory.slice(0, factory.lastIndexOf('});'))}
    })();
    const host = make(plugin.id);
    const SessionEndpoints = {}, adaptApiMethod = (_, method) => method, run = value => value;
    return { host, promise: { ${session} } } };
  }`);
  const sessions = { base: { get: () => 'ordinary' }, devinHistory: id => `snapshot:${id}` };
  const other = build({ id: 'other' }, sessions);
  expect(other.host.session.devinHistory).toBeUndefined();
  expect(other.promise.session.devinHistory).toBeUndefined();
  const managed = build({ id: 'openchamber.devin' }, sessions);
  expect(managed.promise.session.get()).toBe('ordinary');
  expect(managed.promise.session.devinHistory('ses_one')).toBe('snapshot:ses_one');
});

test('managed Lead reads one raw snapshot and pages local receipts under the same transaction', async () => {
  const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
  const chunk = name => pathToFileURL(path.resolve(server, '../core/dist/chunks', `identity-${name}.js`));
  const code = guardAdmission(await readFile(chunk('m032jme0'), 'utf8'), new Set());
  const read = code.slice(code.indexOf('devinHistory: sessionID'), code.indexOf('messages: Effect.fn("Session.messages")'));
  const { make } = await load(`export function make({ db, store, workerStorage, result, Effect, devinScan, devinHook, devinMessages, devinSchema, devinMessage }) {
    return { ${read} }.devinHistory;
  }`);
  const { toHook2 } = await import(chunk('8kmaz1w4').href);
  const { toLLMMessages2 } = await import(chunk('9fag4js6').href);
  const { scanAll2 } = await import(chunk('qpf225v6').href);
  const model = { providerID: 'devin', id: 'local-test' };
  const created = DateTime.makeUnsafe(100);
  const messages = Array.from({ length: 513 }, (_, i) => [
    { type: 'user', id: `msg_${i}`, time: { created }, text: 'Ask', metadata: { openchamberDevinQueue: true } },
    { type: 'assistant', id: `msg_answer_${i}`, agent: 'build', model, finish: 'stop', content: [{ type: 'text', text: 'Done' }],
      time: { created, completed: DateTime.makeUnsafe(200 + i) } },
    { type: 'idle', id: `msg_idle_${i}`, time: { created: DateTime.makeUnsafe(201 + i) }, outcome: 'succeeded' },
  ]).flat().reverse();
  let transactions = 0, reads = 0, scans = 0, fail = false;
  const reader = make({ Effect, devinScan: scanAll2, devinMessages: toLLMMessages2, devinHook: toHook2, devinSchema: Schema, devinMessage: SessionMessage,
    db: { transaction(fn) { transactions++; return fn(); } }, result: { get: () => Effect.succeed({ model }) },
    store: { messages: input => Effect.sync(() => {
      expect(input).toEqual({ sessionID: 'ses_one', order: 'desc' });
      reads++;
      return messages;
    }) },
    workerStorage: { get: () => Effect.succeed(undefined), scan: ({ prefix, after, limit }) => Effect.sync(() => {
      expect(prefix).toMatch(/:devin-outcome\/ses_one\/$/u);
      scans++;
      if (fail && after) throw Error('Read failed');
      const offset = Number(after ?? 0);
      const entries = Array.from({ length: Math.min(513 - offset, limit) }, (_, i) => ({ key: `${prefix}msg_${offset + i}`, value: i }));
      return { entries, next: offset + limit < 513 ? String(offset + limit) : undefined };
    }) },
  });
  const snapshot = await Effect.runPromise(reader('ses_one'));
  expect([transactions, reads, scans]).toEqual([1, 1, 3]);
  expect(snapshot.messages[1].time).toEqual({ created: 100, completed: 712 });
  expect(snapshot.outcomes.at(-1).key).toBe('msg_512');
  expect(devinInputs(snapshot.context).messageID).toBe('msg_512');
  fail = true;
  await expect(Effect.runPromise(reader('ses_one'))).rejects.toThrow();
});

test('native fork checks private worker and mixed Squad claims even after metadata removal', async () => {
  const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
  const source = await readFile(path.resolve(server, '../core/dist/chunks/identity-m032jme0.js'), 'utf8');
  const rewritten = guardAdmission(source, new Set());
  const start = rewritten.indexOf('const parent = yield* result.get(input.sessionID);');
  const guard = rewritten.slice(start, rewritten.indexOf('const boundary = yield* db.select', start));
  const { fork } = await load(`export function* fork(session, pin) {
    const input = { sessionID: session.id };
    const result = { *get() { return session; } };
    const workerStorage = { *get(key) { if (key.endsWith(':devin-' + pin + '/' + session.id)) return {}; } };
    const Effect = { *die(error) { throw error; } };
    ${guard}
    return 'allowed';
  }`);
  const session = { id: 'ses_worker', metadata: { openchamber: { kind: 'workflow-agent', poolId: 'pool_test' } } };
  expect(fork(session).next().value).toBe('allowed');
  session.metadata.openchamber.poolModel = 'ordinary/model';
  expect(() => fork(session).next()).toThrow('Cannot fork');
  session.metadata = {};
  for (const pin of ['squad', 'worker']) expect(() => fork(session, pin).next()).toThrow('Cannot fork');
});

test('managed runner checks private worker admissions before any primary provider', async () => {
  const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
  const chunk = name => readFile(path.resolve(server, '../core/dist/chunks', `identity-${name}.js`), 'utf8');
  const tags = new Set();
  for (const name of ['27dmjtn1', 'm032jme0', 'd3cfwrx0', 'n9cjyfkm', 'whba8e4f', 'm3srd4mx']) guardAdmission(await chunk(name), tags);
  expect(tags).toEqual(new Set(['admission', 'fork', 'synthetic', 'promotion', 'interrupt', 'operations']));
  const rewritten = guardDevinWorkers(await chunk('bzbybr1f'));
  const beforePrimary = rewritten.slice(rewritten.indexOf('try { checkBatch(loaded'), rewritten.indexOf('const prepared = yield* context.request.primary'));
  const { run } = await load(`export function* run(loaded, workerStorage, inputs, checkBatch) {
    const sessionID = loaded.session.id, squadClaim = undefined;
    const store = { *get() { return loaded.session; } };
    const toSessionError2 = e => e;
    class StepFailedError2 { *[Symbol.iterator]() { return 'blocked'; } }
    ${beforePrimary}
    return 'prompt';
  }`);
  const pin = { sessionID: 'child', agent: 'build', modelID: 'local-one', ownerID: 'lead', messageID: 'msg_one', revision: 'rev', poolID: null };
  const link = { devinWorker: true, parentID: 'lead' };
  const model = { providerID: 'devin', id: pin.modelID, variant: 'default' };
  const loaded = { session: { id: 'child', agent: 'build', metadata: { openchamber: link }, model }, model: { ref: model },
    agent: { id: 'build' }, messages: [{ id: 'msg_one', type: 'user', metadata: { openchamberDevin: { ...pin, version: 1, assignmentID: pin.messageID } } }] };
  const attempt = saved => run(loaded, { *get(key) {
    expect(key.endsWith(':devin-worker/child')).toBe(true);
    return saved;
  } }, loaded.messages, checkBatch).next().value;
  expect(attempt(pin)).toBe('prompt');
  expect(attempt(undefined)).toBe('blocked');
  expect(attempt({ ...pin, ownerID: 'other' })).toBe('blocked');
  expect(attempt({ ...pin, messageID: 'other' })).toBe('blocked');
  loaded.model.ref = { ...model, providerID: 'other' };
  expect(attempt(pin)).toBe('blocked');
  loaded.session.metadata = {};
  expect(attempt(pin)).toBe('blocked');
  expect(attempt(undefined)).toBe('blocked');
  loaded.messages = [{ id: 'ordinary', type: 'user' }];
  expect(attempt(undefined)).toBe('prompt');
});

test('quarantines a co-promoted Devin steer before a different provider can see it, including on the next send', async () => {
  const server = await realpath(new URL('../node_modules/@opencode/server', import.meta.url));
  const chunk = name => readFile(path.resolve(server, '../core/dist/chunks', `identity-${name}.js`), 'utf8');
  const runner = guardDevinWorkers(await chunk('bzbybr1f'));
  const inbox = guardAdmission(await chunk('n9cjyfkm'), new Set());
  const promote = inbox.slice(inbox.indexOf('var promoteUnlocked ='), inbox.indexOf('var promote2 ='));
  const capture = runner.slice(runner.indexOf('const inputs = [];'), runner.indexOf('if (promoted === undefined)'));
  const guard = runner.slice(runner.indexOf('if (hidden.size) checked.messages'), runner.indexOf('const checkedEstimate'));
  const { step } = await load(`export function* step(checked, groups, history, state, checkBatch) {
    const selected = checked, sessionID = checked.session.id;
    const Effect = { gen: fn => fn() };
    const workerStorage = { *get(key) { return state.get(key); }, *set(key, value) { state.set(key, value); } };
    const store = { *get() { return checked.session; } };
    const toSessionError2 = e => e;
    class StepFailedError2 { *[Symbol.iterator]() { return 'blocked'; } }
    const plan2 = items => items.length ? { _tag: 'Promote', items } : { _tag: 'Empty' };
    function* pending() { return groups.shift() ?? []; }
    function* publish(db, bus, id, items) { history.push(...items); return items.length; }
    ${promote}
    const inbox = { promote: (id, scope, inspect) => promoteUnlocked(null, null, id, scope, inspect) };
    const entering = true, at = { _tag: 'Fresh' }, promotable = 'input';
    ${capture}
    checked.messages = [...history];
    ${guard}
    return checked.messages.map(row => row.id);
  }`);
  const history = [], state = new Map();
  const model = { providerID: 'other', id: 'ordinary' };
  const checked = { session: { id: 'ses_one', agent: 'build', model }, model: { ref: model }, agent: { id: 'build' } };
  const send = groups => step(checked, groups, history, state, checkBatch).next().value;
  const hidden = { id: 'only-for-devin', type: 'user', delivery: 'queue', metadata: { openchamberDevin: { modelID: 'low' } } };
  expect(send([[hidden], [{ id: 'joining', type: 'user', delivery: 'steer' }]])).toBe('blocked');
  expect(history.map(item => item.id)).toEqual(['only-for-devin', 'joining']);
  expect(send([[{ id: 'safe', type: 'user', delivery: 'steer' }]])).toEqual(['safe']);
  const isolated = { ...hidden, id: 'queued', metadata: { ...hidden.metadata, openchamberDevinQueue: true } };
  const groups = [[isolated], [{ id: 'separate', type: 'user', delivery: 'steer' }]];
  expect(send(groups)).toBe('blocked');
  expect(groups).toHaveLength(1);
  expect(history.at(-1)?.id).toBe('queued');
});

test('resolves the SDK subpath from the web workspace', () => {
  const route = { providerID: 'devin', modelID: 'local-1' };
  const scope = { machineID: 'fixture', accountID: 'fixture', projectID: 'project', organizationID: 'team', runtime: 'local-acp' };
  const config = { modelID: 'fixture', options: {} };
  const catalog = { revision: '1', scope, choices: [{ name: 'Fixture', route, config }] };
  expect(resolveDevinSelection(catalog, route, () => true)).toEqual({ ok: true, binding: { scope, revision: '1', route, config } });
});

test('only the managed Devin model keeps host tools direct and preserves hidden entries', async () => {
  const { modelTools2 } = await load(directDevinTools(`export function modelTools2(input) {
    const hidden = new Set(['patch']);
    return { hidden, direct: new Set };
  }`, ['openchamber', 'read']));
  const model = { providerID: 'devin', package: 'aisdk:openchamber-devin' };
  expect(modelTools2({ model })).toEqual({ hidden: new Set(['patch']), direct: new Set(['openchamber', 'read']) });
  for (const other of [undefined, { ...model, package: 'other' }, { ...model, providerID: 'other' }]) {
    expect(modelTools2({ model: other }).direct.size).toBe(0);
  }
});

test('marks only corrected Devin rejections and never publishes feedback text', async () => {
  const { replies } = await load(devinPermissions(`export function replies(input, existing, item) {
    return [{ requestID: existing.request.id,
      reply: input.reply }, { requestID: item.request.id,
          reply: "reject" }];
  }`, new Set()));
  const call = id => ({ request: { id, source: { id } } });
  const input = { reply: 'reject', message: 'Use another file' };
  const plain = id => ({ requestID: id, reply: 'reject' });
  expect(replies(input, call('devin_a'), call('devin_b'))).toEqual([
    { ...plain('devin_a'), openchamberCorrected: true },
    { ...plain('devin_b'), openchamberCorrected: true, openchamberGrouped: true },
  ]);
  expect(replies(input, call('a'), call('b'))).toEqual([plain('a'), plain('b')]);
  expect(replies({ reply: 'reject' }, call('devin_a'), call('devin_b'))).toEqual([plain('devin_a'), plain('devin_b')]);
});

const stepSource = `export function step(input, record, endsTurn = false) {
  const Outcome2 = { Completed: ({ needsContinuation }) => needsContinuation ? 'tools' : 'done',
    OutputLimit: () => 'output-limit', EmptyResponse: () => 'empty-response' };
  const needsContinuation = !endsTurn && !input.lastStep && record.needsContinuation;
  if (record.finish?.finish === "length") return Outcome2.OutputLimit({ needsContinuation });
  if (record.finish?.finish === "stop" && !record.hasVisibleOutput) return Outcome2.EmptyResponse();
  return Outcome2.Completed({ needsContinuation });
}`;

test.each([
  ['stop', 'end_turn', false, false, 'empty-response'],
  ['stop', 'end_turn', true, true, 'tools'],
  ['length', 'max_tokens', true, false, 'output-limit'],
  ['length', 'max_tokens', false, true, 'output-limit'],
])('only tagged Devin %s/%s ends the step (visible %s, tool %s)', async (finish, reason, hasVisibleOutput, needsContinuation, original) => {
  const before = await load(stepSource);
  const after = await load(finishDevinTurn(stepSource));
  const input = { model: { ref: { providerID: 'devin' } } };
  const record = { hasVisibleOutput, needsContinuation, finish: { finish, rawFinish: `openchamber-devin:${reason}` } };
  expect(before.step(input, record)).toBe(original);
  expect(after.step(input, record)).toBe('done');
  input.model.ref.providerID = 'other';
  expect(after.step(input, record)).toBe(original);
  input.model.ref.providerID = 'devin';
  record.finish.rawFinish = reason;
  expect(after.step(input, record)).toBe(original);
});

const sdkSource = `export const languages = new Map(), sdks = new Map();
export function lookup(model, create) {
  const key = model.id, sdkKey = model.providerID;
  const existing = languages.get(key);
  if (existing) return existing;
  const sdk = sdks.get(sdkKey) ?? create();
  sdks.set(sdkKey, sdk);
  const language = sdk.languageModel();
  languages.set(key, language);
  return language;
}
export function modelFromLanguage(info, language) {
  const packageName = info.package;
  const callFetch = { run: (_, callback) => callback() };
  return async (request, context, Promise, callOptions = x => x) => {
    const options = await Promise.try(() => callOptions(request)).catch(() => { throw Error('invalid options') });
    const result = await Promise.try(() => callFetch.run(context.fetch, () => language.doStream(options))).catch(() => { throw Error('failed stream') });
    return result;
  };
}`;

test('a new plugin activation cannot reuse a disposed SDK or language', async () => {
  const { lookup, languages, sdks } = await load(managedDevinSdk(sdkSource));
  const info = { providerID: 'devin', package: 'aisdk:openchamber-devin', id: 'model' };
  const create = version => () => ({ languageModel: () => version });
  expect(lookup(info, create(1))).toBe(1);
  expect(lookup(info, create(2))).toBe(2);
  expect([languages.size, sdks.size]).toEqual([0, 0]);
  const other = { ...info, package: 'other' };
  expect(lookup(other, create(3))).toBe(3);
  expect(lookup(other, create(4))).toBe(3);
  expect(lookup(info, create(5))).toBe(5);
  expect(lookup(other, create(6))).toBe(3);
});

test('Node 22 runs both SDK operations and forwards cancellation only for managed Devin', async () => {
  const { modelFromLanguage } = await load(managedDevinSdk(sdkSource));
  const info = { providerID: 'devin', package: 'openchamber-devin' };
  const language = { doStream: options => options };
  const controller = new AbortController();
  const options = { prompt: [] };
  const unsupported = {};
  const stream = modelFromLanguage(info, language);
  const devin = await stream(options, controller, unsupported);
  expect(devin.abortSignal.aborted).toBe(false);
  controller.abort();
  expect(devin.abortSignal.aborted).toBe(true);
  const fail = () => { throw Error('fixture'); };
  await expect(stream(options, controller, unsupported, fail)).rejects.toThrow('invalid options');
  await expect(modelFromLanguage(info, { doStream: fail })(options, controller, unsupported)).rejects.toThrow('failed stream');
  const other = modelFromLanguage({ ...info, providerID: 'other' }, language);
  await expect(other(options, controller, unsupported)).rejects.toThrow('Promise.try');
  expect(await other(options, controller, { try: async fn => fn() })).toBe(options);
  expect(options).not.toHaveProperty('abortSignal');
});
