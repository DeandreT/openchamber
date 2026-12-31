import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openOrchestrator } from '../orchestrator/database.js';
import { createDevinTurnStore } from './devin-turn-store.js';
import { devinBodyDigest, readDevinBatch, readDevinTurns, type LeadPin } from './devin-turn.js';

const selection = { agent: 'build', modelID: `local-${'a'.repeat(64)}`, revision: 'b'.repeat(64) };
const pin: LeadPin = { ...selection, providerID: 'devin', variant: 'default', owner: 'ses_parent', origin: 'msg_prompt', projectID: 'global', directory: '/repo', mark: 1 };
const { owner, origin } = pin;
const member = (n: number) => ({ ...selection, child: `ses_${n}`, assignmentID: `msg_work${n}`, workerID: `worker${n}`, bindingID: 'c'.repeat(64) });
const completion = (n: number) => ({ child: member(n).child, assignmentID: member(n).assignmentID, registrationID: `dispatch-${n}`, eventID: `msg_report${n}`, childIdleID: `msg_idle${n}` });
const batch = 'msg_wake';
const claim = { bodyDigest: 'd'.repeat(64), proofDigest: 'e'.repeat(64) };
const proof = { owner, mark: pin.mark, inputID: batch, assistantID: 'msg_answer', callId: 'devin_a1', idleID: 'msg_end' };
let directory: string;
let db: ReturnType<typeof openOrchestrator>;
let peer: typeof db;
let store: ReturnType<typeof createDevinTurnStore>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'devin-turn-'));
  db = openOrchestrator(directory);
  peer = openOrchestrator(directory);
  store = createDevinTurnStore(db);
});
afterEach(() => {
  db.close();
  peer.close();
  rmSync(directory, { recursive: true, force: true });
});

function snapshot() {
  const rows = readDevinTurns(peer, owner);
  if (rows.status !== 'found' || !rows.value[0]) throw new Error('Missing turn');
  return rows.value[0];
}
function complete(n: number) {
  const done = completion(n);
  expect(store.beginMember(pin, member(n))).toBe('applied');
  expect(store.registered(owner, origin, done.assignmentID, done.registrationID)).toBe('applied');
  expect(store.completed(owner, origin, done)).toBe('applied');
}
function freeze() {
  complete(1);
  complete(2);
  expect(store.batched(snapshot(), batch, [completion(2).eventID, completion(1).eventID], claim.bodyDigest)).toBe('applied');
}

it('leaves an existing v9 profile unchanged until opted in and rolls back first use with Watch', () => {
  db.run('INSERT INTO watch_deliveries VALUES(?,?,?)', ['old', 'other', '{}']);
  expect(readDevinTurns(db, owner).status).toBe('missing');
  const table = () => peer.get("SELECT 1 FROM sqlite_master WHERE name='watch_devin_turns_v1'");
  expect(table()).toBeNull();
  expect(() => db.transaction(() => {
    store.beginMember(pin, member(1));
    db.run('DELETE FROM watch_deliveries');
    throw new Error('Watch write failed');
  })).toThrow('Watch write failed');
  expect(table()).toBeNull();
  complete(1);
  const old = openOrchestrator(directory);
  try {
    expect(old.get('PRAGMA user_version')?.user_version).toBe(9);
    expect(old.get('SELECT * FROM watch_deliveries')).toEqual({ id: 'old', owner: 'other', payload: '{}' });
    old.run('DELETE FROM watch_deliveries WHERE id=?', ['old']);
    expect(readDevinTurns(old, owner)).toEqual({ status: 'found', value: [snapshot()] });
  } finally { old.close(); }
});

it('merges registrations from separate connections and rejects a stale partial group', () => {
  complete(1);
  const before = snapshot();
  const other = createDevinTurnStore(peer);
  expect(other.beginMember(pin, member(2))).toBe('applied');
  expect(store.batched(before, batch, [completion(1).eventID], claim.bodyDigest)).toBe('stale');
  expect(store.beginMember(pin, member(1))).toBe('replay');
  expect(store.completed(owner, origin, completion(1))).toBe('replay');
  expect(snapshot().members).toEqual([expect.objectContaining(completion(1)), member(2)]);
  expect(snapshot().version).toBe(before.version + 1);
  expect(store.batched(snapshot(), batch, [completion(1).eventID], claim.bodyDigest)).toBe('held');
});

it('commits one frozen claim, reconciles exact repeats and reads publication on a read-only connection', () => {
  freeze();
  const frozen = snapshot();
  expect(() => db.transaction(() => {
    expect(store.claim(frozen, claim)).toBe('applied');
    expect(snapshot()).toEqual(frozen);
    throw new Error('delivery failed');
  })).toThrow('delivery failed');
  expect(snapshot()).toEqual(frozen);
  expect(createDevinTurnStore(peer).claim(frozen, claim)).toBe('applied');
  expect(store.claim(frozen, claim)).toBe('replay');
  expect(store.claim(frozen, { ...claim, proofDigest: 'f'.repeat(64) })).toBe('stale');
  const claimed = snapshot();
  expect(claimed.state).toEqual({ phase: 'claimed', batch, claim });
  expect(store.published(claimed, proof)).toBe('applied');
  expect(store.published(claimed, proof)).toBe('replay');
  const reader = new DatabaseSync(join(directory, 'openchamber.sqlite'), { readOnly: true });
  try {
    expect(readDevinBatch(reader, owner, batch)).toEqual({ status: 'found', value: snapshot() });
    expect(readDevinBatch(reader, 'other', batch).status).toBe('missing');
    expect(snapshot().state).toEqual({ phase: 'published', batch, claim, publication: proof });
    expect(snapshot().version).toBe(frozen.version + 2);
  } finally { reader.close(); }
  expect(readDevinTurns(reader, owner).status).toBe('unavailable');
  expect(store.published(snapshot(), { ...proof, callId: 'devin_b2' })).toBe('held');
  expect(store.published(claimed, proof)).toBe('held');
});

it('retains the batch fence on archival without affecting another owner', () => {
  freeze();
  const stale = snapshot();
  store.beginMember({ ...pin, owner: 'other' }, member(3));
  db.transaction(() => store.archive(owner));
  expect(store.claim(stale, claim)).toBe('held');
  expect(store.beginMember(pin, member(1))).toBe('held');
  expect(snapshot().state).toEqual({ phase: 'held', batch });
  expect(readDevinTurns(peer, 'other')).toMatchObject({ status: 'found', value: [{ state: { phase: 'collecting' } }] });
});

it('holds a late assignment instead of reopening a published cohort', () => {
  freeze();
  store.claim(snapshot(), claim);
  store.published(snapshot(), proof);
  expect(store.beginMember(pin, member(3))).toBe('held');
  expect(snapshot().members).toHaveLength(2);
});

it('never combines different assignments, repeated events or conflicting binding evidence', () => {
  complete(1);
  const second = completion(2);
  store.beginMember(pin, member(2));
  store.registered(owner, origin, second.assignmentID, second.registrationID);
  expect(store.completed(owner, origin, { ...second, eventID: completion(1).eventID })).toBe('held');
  expect(snapshot().members[1]?.eventID).toBeUndefined();
  const changed = { ...pin, origin: 'msg_new' };
  store.beginMember(changed, member(3));
  expect(store.beginMember(changed, { ...member(3), bindingID: 'f'.repeat(64) })).toBe('held');
});

it.each([{ inputID: 'other' }, { owner: 'other' }, { mark: 2 }, { callId: 'not-direct' }])('rejects unrelated publication %o', changes => {
  freeze();
  store.claim(snapshot(), claim);
  expect(store.published(snapshot(), { ...proof, ...changes })).toBe('held');
  expect(snapshot().state.phase).toBe('held');
});

it('does not promote an unclaimed batch', () => {
  freeze();
  expect(store.published(snapshot(), proof)).toBe('held');
});

it('binds the exact early opening and refuses a second frozen body', () => {
  const metadata = { kind: 'batch', batchId: batch, watchId: 'lead-default', source: 'openchamber-watch', count: 2 };
  const body = { delivery: 'steer', resume: true, metadata, text: 'Frozen', description: 'Watch: batch', sessionID: owner, id: batch };
  const bodyDigest = devinBodyDigest(body);
  expect(bodyDigest).toBe('8cdf617209bf9f5d52b6e136902146abb7809c082029be9b95f4b91327c88cc0');
  expect(() => devinBodyDigest({ ...body, early: true })).toThrow();
  expect(() => devinBodyDigest({ ...body, metadata: { ...metadata, extra: true } })).toThrow();
  expect(() => devinBodyDigest({ ...body, id: 'msg_changed' })).toThrow();
  freeze();
  expect(store.claim(snapshot(), { ...claim, bodyDigest })).toBe('applied');
  const changed = devinBodyDigest({ ...body, text: 'New opening\nFrozen' });
  expect(store.claim(snapshot(), { ...claim, bodyDigest: changed })).toBe('held');
});

it('does not conflate malformed data or an inconsistent index with absence', () => {
  freeze();
  db.run('UPDATE watch_devin_turns_v1 SET version=version+1');
  expect(readDevinBatch(peer, owner, batch).status).toBe('unavailable');
  db.run("UPDATE watch_devin_turns_v1 SET body='{}'");
  expect(readDevinTurns(peer, owner).status).toBe('unavailable');
  expect(() => store.beginMember(pin, member(2))).toThrow();
});
