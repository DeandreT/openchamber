import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect, Semaphore } from 'effect';
import { Headers as WatchHeaders } from 'effect/http';
import { afterEach, expect, test, vi } from 'vitest';
import { guardAdmission } from './devin-guard.mjs';
import * as guards from '../server/lib/devin/managed.js';
import { settleBatch } from '../server/lib/devin/admission.js';
import { confirmationID } from '../server/lib/devin/journal.js';
import { verifyWake, wakeResult } from '../server/lib/devin/wake-receipt.js';
import { devinBodyDigest } from '../server/lib/watch/devin-turn.js';

const server = realpathSync(new URL('../node_modules/@opencode/server', import.meta.url));
const chunk = name => readFileSync(join(server, '../core/dist/chunks', `identity-${name}.js`), 'utf8');
const tags = new Set();
const handler = guardAdmission(readFileSync(join(server, 'dist/chunks/content-headers-6vpj7hgy.js'), 'utf8'), tags);
const inbox = guardAdmission(chunk('n9cjyfkm'), tags);
const synthetic = guardAdmission(chunk('d3cfwrx0'), tags);
const part = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
const source = `export function serve(Effect, Semaphore, guards, fixture) {
  const { watchHeader, watchRequest, verifyWatchRequest, originalLead, checkMember, wakeDenied } = guards;
  const { kv, sessions, events } = fixture;
  const store = { get: id => Effect.sync(() => sessions.get(id)) };
  const WorkerKV = Effect.succeed({ get: key => Effect.sync(() => kv.get(key.split(':devin-')[1])),
    set: (key,value) => Effect.sync(() => kv.set(key.split(':devin-')[1],value)) });
  const db = {}, SyntheticPayload2 = { make: value => value };
  const pending = () => Effect.succeed(fixture.pending ?? []);
  const reconcile = () => Effect.succeed(fixture.existing);
  const LifecycleConflict2 = class { *[Symbol.iterator]() { return yield* Effect.fail(new Error('conflict')); } };
  const SyntheticConflictError2 = LifecycleConflict2;
  ${part(chunk('9r5xcnet'), 'var makeUnsafe2 =', 'var make53 =')}
  const inbox = Effect.runSync(Effect.gen(function* () {
    ${part(inbox, 'const locks =', 'const publishMutation =')}
    return { serialized, tracking, requireFresh, reserveWake, admit: value => Effect.sync(() => { events.push(value); return value; }) };
  }));
  ${part(synthetic, 'var make35 =', 'export { make35')}
  const submit = make35(store, inbox, () => Effect.void, id => Effect.succeed(fixture.active === id));
  const session = { synthetic: input => submit({ ...input }) };
  const missingSession2 = () => Effect.die('missing');
  return ctx => Effect.runPromise(Effect.gen(function* () {
    ${part(handler, 'const data = yield* session.synthetic({', '  })).handle("session.shell"')}
  }));
}`;
const { serve } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
const hash = text => createHash('sha256').update(text).digest('hex');
const marker = Buffer.alloc(32, 15).toString('base64url');
const header = 'x-openchamber-watch-proof';
const owner = 'ses_lead', origin = 'msg_origin', batch = 'msg_batch_ocw1', child = 'ses_child';
const modelID = `local-${hash('model')}`, revision = hash('revision'), agent = 'build';
const directory = '/fixture', projectID = 'project', model = { id: modelID, providerID: 'devin' };
const body = { id: batch, text: 'Reports', description: 'Watch: batch', delivery: 'steer', resume: true,
  metadata: { source: 'openchamber-watch', watchId: 'lead-default', count: 1, batchId: batch, kind: 'batch' } };
const bodyDigest = devinBodyDigest({ sessionID: owner, ...body });
const pin = { owner, origin, mark: 7, projectID, directory, agent, modelID, providerID: 'devin', revision, variant: 'default' };
const member = { child, assignmentID: 'msg_assignment', workerID: 'worker', bindingID: hash('binding'), agent, modelID, revision,
  registrationID: 'registration', eventID: 'event', childIdleID: 'idle' };
const assignment = { version: 1, sessionID: child, ownerID: owner, workerID: member.workerID, bindingID: member.bindingID,
  agent, revision, modelID, messageID: member.assignmentID };
const selector = { id: 'id', label: 'model', category: null, value: 'value' };
const confirmation = message => confirmationID('journal', revision, modelID, message);
const prior = { owner: 'journal', messageID: origin, acp: 'session', status: 'complete', selectors: [selector, selector],
  confirmations: [confirmation(origin)], revision, route: { providerID: 'devin', modelID }, config: { modelID, effortID: null, options: {} },
  calls: ['devin_a'], history: [hash('input')], reply: hash('') };
let root;
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  root = mkdtempSync(join(tmpdir(), 'managed-watch-'));
  vi.stubEnv('OPENCHAMBER_DATA_DIR', root);
  vi.stubEnv('OPENCHAMBER_DEVIN', '1');
  vi.stubEnv('OPENCHAMBER_DEVIN_CLI', process.execPath);
  mkdirSync(join(root, 'devin-owned-v1'));
  writeFileSync(join(root, 'devin-owned-v1', `session-${child}.json`), JSON.stringify({ ...assignment, directory, label: 'worker' }));
  const db = new DatabaseSync(join(root, 'openchamber.sqlite'));
  try {
    db.exec('CREATE TABLE watch_devin_turns_v1(owner,origin,batch,version,body)');
    const state = { phase: 'claimed', batch, claim: { bodyDigest, proofDigest: hash(marker) } };
    db.prepare('INSERT INTO watch_devin_turns_v1 VALUES (?,?,?,1,?)').run(owner, origin, batch, JSON.stringify({ pin, members: [member], version: 1, state }));
  } finally { db.close(); }
  const lead = { id: owner, projectID, agent, model, location: { directory }, metadata: { openchamber: { lead: { at: 7 } } } };
  const worker = { ...lead, id: child, metadata: { openchamber: { parentID: owner, kind: 'operator-child', devinWorker: true } } };
  const sessions = new Map([[owner, lead], [child, worker]]);
  const kv = new Map([[`v1/${owner}`, prior], [`batch/${owner}`, { leadMark: 7, users: [origin], successful: true, assignmentID: null, agent, modelID, revision }],
    [`worker/${child}`, { ...assignment, poolID: null }]]);
  const events = [];
  const state = { sessions, events, kv };
  const send = (headers = { [header]: marker }, payload = body) => serve(Effect, Semaphore, guards, state)({ request: { headers }, payload, params: { sessionID: owner } });
  return { send, lead, state, worker, kv, events };
}

test('the pinned HTTP tracing context redacts the proof and retains default secret redaction', async () => {
  const code = guardAdmission(readFileSync(join(server, 'dist/process.js'), 'utf8'), tags);
  const provision = part(code, 'Effect.provideService(WatchHeaders.CurrentRedactedNames', ', withoutParentSpan2');
  const { apply } = await import(`data:text/javascript,${encodeURIComponent(`export const apply = (Effect, WatchHeaders) => ${provision};`)}`);
  const names = Effect.runSync(WatchHeaders.CurrentRedactedNames.pipe(apply(Effect, WatchHeaders)));
  expect(names).toContain('authorization');
  const headers = WatchHeaders.fromInput({ [header]: marker });
  expect(JSON.stringify(WatchHeaders.redact(headers, names))).not.toContain(marker);
});

test('the pinned HTTP and synthetic rewrites strip the header, reserve once and reject lost-ACK retries', async () => {
  const { send, events, kv } = fixture();
  const headers = { [header]: marker };
  const response = await send(headers);
  expect(headers).toEqual({});
  expect(tags.has('watch-header')).toBe(true);
  expect(JSON.stringify([response, events, [...kv]])).not.toContain(marker);
  expect(JSON.stringify([response, events])).not.toContain(hash(marker));
  expect(events[0].item.payload.metadata).toEqual({ ...body.metadata, openchamberDevinWake: { sessionID: owner, messageID: batch, agent, modelID } });
  await expect(send()).rejects.toThrow();
  expect(events).toHaveLength(1);
});

test('rejects missing, duplicate, mismatched and copied proofs without affecting ordinary Watch sends', async () => {
  const { send, events } = fixture();
  for (const value of [undefined, `${marker}, ${marker}`, Buffer.alloc(32).toString('base64url')]) {
    await expect(send({ [header]: value })).rejects.toThrow();
  }
  await expect(send(undefined, { ...body, text: 'changed' })).rejects.toThrow();
  await expect(send({}, { ...body, metadata: { ...body.metadata, proof: marker } })).rejects.toThrow();
  const ordinary = { ...body, id: 'msg_normal' };
  await expect(send(undefined, ordinary)).rejects.toThrow();
  expect(events).toHaveLength(0);
  await send({}, ordinary);
  expect(events).toHaveLength(1);
});

test('checks live scope, current binding, original success, idle, Stop and existing history under serialization', async () => {
  const { send, events, lead, state, kv } = fixture();
  for (const [object, field, value] of [[lead, 'projectID', 'other'], [lead, 'agent', 'changed'], [lead, 'model', { ...model, providerID: 'other' }],
    [lead, 'location', { directory: '/elsewhere' }], [state, 'active', owner], [state, 'active', child], [state, 'pending', [{}]], [state, 'existing', {}],
    [kv.get(`batch/${owner}`), 'successful', false], [kv.get(`worker/${child}`), 'messageID', 'msg_new']]) {
    const before = object[field];
    object[field] = value;
    await expect(send()).rejects.toThrow();
    object[field] = before;
  }
  kv.set(`cancelled/${owner}`, [batch]);
  await expect(send()).rejects.toThrow();
  expect(events).toHaveLength(0);
  expect(() => guards.checkLeadQueue(lead, revision)).toThrow();
  expect(() => guards.checkLeadQueue({ ...lead, metadata: {} }, revision, kv.get(`batch/${owner}`))).toThrow();
});

test('rechecks promoted text, worker and isolated input before recording ordered successful wake evidence', async () => {
  const { send, lead, worker, kv } = fixture();
  const { data } = await send();
  const item = { ...data.item.payload, type: 'synthetic', id: batch };
  const user = { type: 'user', id: origin, metadata: { openchamberDevin: { sessionID: owner, messageID: origin, agent, modelID, revision, assignmentID: null, version: 1 } } };
  const loaded = { session: lead, model: { ref: model }, agent: { id: agent }, messages: [user, item] };
  const binding = guards.checkBatch(loaded, lead, [item], undefined);
  expect(() => guards.checkBatch(loaded, lead, [user, item], undefined)).toThrow();
  expect(() => guards.checkBatch({ ...loaded, messages: [user, { ...item, text: 'changed' }] }, lead, [item], undefined)).toThrow();
  const store = { async get(key) { return kv.get(key.slice(6)); }, async set(key, value) { kv.set(key.slice(6), value); } };
  await verifyWake(store, lead, binding.wake, async () => worker);
  await expect(verifyWake(store, lead, binding.wake, async () => ({ ...worker, projectID: 'other' }))).rejects.toThrow();
  kv.set(`batch/${owner}`, binding);
  kv.set(`held/${owner}`, [batch]);
  const calls = ['devin_abc', 'devin_123'];
  kv.set(`v1/${owner}`, { ...prior, messageID: batch, calls, reply: hash('final'), confirmations: [confirmation(batch)] });
  const turn = { sessionID: owner, agent, modelID, messageID: batch, users: [item] };
  const result = { status: 'complete', confirmation: confirmation(batch), successful: true };
  const outcome = () => wakeResult(store, lead, origin, batch, confirmation(batch), true);
  await settleBatch(store, revision, turn, { ...result, successful: false });
  expect((await outcome()).status).toBe('unknown');
  await settleBatch(store, revision, turn, result);
  expect(await outcome()).toEqual({ version: 1, batch, status: 'complete', calls, bodyDigest, replyDigest: hash('final') });
  await expect(settleBatch(store, revision, turn, result)).rejects.toThrow();
  await expect(verifyWake(store, lead, binding.wake, async () => worker)).rejects.toThrow();
  const db = new DatabaseSync(join(root, 'openchamber.sqlite'));
  try {
    const publication = { owner, mark: pin.mark, inputID: batch, assistantID: 'msg_answer', callId: calls[1], idleID: 'msg_idle' };
    const state = { phase: 'published', batch, claim: { bodyDigest, proofDigest: hash(marker) }, publication };
    db.prepare('UPDATE watch_devin_turns_v1 SET version=2,body=?').run(JSON.stringify({ pin, members: [member], version: 2, state }));
  } finally { db.close(); }
  expect((await outcome()).status).toBe('complete');
  expect(() => guards.checkLeadQueue(lead, revision)).not.toThrow();
  expect(() => guards.checkLeadQueue(lead, hash('changed'))).toThrow();
  kv.set(`stopped/${owner}`, [batch]);
  expect((await outcome()).status).toBe('stopped');
});
