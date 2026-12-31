import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildDispatchResultMessage } from '../dispatch-results/message.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { devinBodyDigest } from './devin-turn.js';
import { createWatchRuntime } from './runtime.js';

const owner = 'ses_owner';
const selection = { revision: 'b'.repeat(64), agent: 'build', modelID: `local-${'a'.repeat(64)}` };
const pin = { ...selection, owner, origin: 'msg_origin', mark: 1, directory: '/repo', projectID: 'global', providerID: 'devin', variant: 'default' };
const children = [1, 2].map(n => ({ ...selection, child: `ses_${n}`, assignmentID: `msg_work${n}`, workerID: `worker${n}`, bindingID: 'c'.repeat(64) }));
const target = { generation: {}, baseUrl: 'http://127.0.0.1:1234', headers: {} };
const digest = text => createHash('sha256').update(text).digest('hex');
let directory, now, db, runtime, offline, evidence, readiness, origin, ordinary, posts;
const start = () => createWatchRuntime({
  dataDir: directory, now: () => now, send: async batch => ordinary.push(batch),
  archiveState: async () => offline ? 'unknown' : 'active',
  lead: { check: async () => true, known: () => true }, readUsage: async () => null,
  readTeam: async () => children.map(m => ({ sessionId: m.child, state: 'stopped' })), recordReport: () => {},
  devin: { beforeRequest: () => {}, target: () => target, readiness: (...args) => readiness(...args) },
});
const reply = data => Response.json({ data });
function installTransport() {
  vi.stubGlobal('fetch', async (url, init) => {
    const { pathname } = new URL(url);
    const proof = new Headers(init.headers).get('x-openchamber-watch-proof');
    if (pathname.endsWith('/synthetic')) {
      const request = JSON.parse(init.body);
      const { id, text, description, metadata } = request;
      const batch = runtime.devin.batch(owner, id).value;
      posts.push({ request, proofDigest: digest(proof), committed: batch.state, redirect: init.redirect,
        visible: init.body.includes(proof) || JSON.stringify(batch).includes(proof) });
      const stamp = { sessionID: owner, messageID: id, agent: pin.agent, modelID: pin.modelID };
      evidence.row = { id, type: 'synthetic', text, description, metadata: { ...metadata, openchamberDevinWake: stamp } };
      throw new Error('Lost acknowledgement');
    }
    if (proof !== null) throw new Error('Unexpected Watch header');
    if (pathname.endsWith('/leadPin')) {
      evidence.checkedPin = true;
      return Response.json({ output: { version: 1, status: origin, pin: evidence.pin ?? pin } });
    }
    if (pathname.endsWith('/active')) {
      evidence.checkedActivity = true;
      return reply(evidence.active ? { [owner]: {} } : {});
    }
    if (pathname.endsWith('/inbox')) {
      if (evidence.mode !== 'inbox' || !evidence.row) return reply([]);
      const { id, type, ...payload } = evidence.row;
      return reply([{ id, type, payload, delivery: 'steer', sessionID: owner }]);
    }
    if (pathname.includes('/message/')) {
      if (evidence.mode === 'history') return reply(evidence.row);
      return reply({ ...evidence.row, text: 'different' });
    }
    throw new Error('Unexpected SDK request');
  });
}
const turn = () => runtime.devin.read(owner).value[0];
const delivery = () => db.get('SELECT id,payload FROM watch_deliveries WHERE owner=?', [owner]);
const done = async (n, id = `msg_report${n}`) => {
  const { child, assignmentID } = children[n - 1];
  const message = buildDispatchResultMessage({ sessionId: child, status: 'done', outcome: { state: 'completed', text: `result ${n}` } });
  message.metadata.assignment = { id: assignmentID, started: 1, ended: 2 };
  await runtime.reports.accept(owner, id, message, true, { registrationID: `reg${n}`, childIdleID: `msg_idle${n}` });
};
const drain = async () => { await runtime.reconcile(); await runtime.reconcile(); };
const flush = () => runtime.reports.flush(owner, { everyoneStopped: true });
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'watch-wake-'));
  db = openOrchestrator(directory);
  now = Date.now();
  ordinary = [];
  posts = [];
  evidence = { mode: 'inbox' };
  readiness = async () => 'settled';
  origin = 'complete';
  offline = false;
  installTransport();
  runtime = start();
  for (const [i, member] of children.entries()) {
    expect(runtime.devin.beginMember(pin, member)).toBe('applied');
    expect(runtime.devin.registered(owner, pin.origin, member.assignmentID, `reg${i + 1}`)).toBe('applied');
  }
});
afterEach(() => {
  runtime.stop();
  db.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it.each(['active', 'live activity', 'busy', 'unknown', 'failed read', 'restart'])('keeps both reports pending during early %s and wakes once without another report', async mode => {
  await done(1);
  await done(2);
  const deadline = runtime.subscriptions(owner)[0].nextDueAt;
  evidence.active = mode === 'live activity';
  origin = evidence.active ? 'complete' : 'active';
  readiness = vi.fn(async () => {
    if (mode === 'failed read') throw new Error('unavailable');
    return mode === 'busy' || mode === 'unknown' ? mode : 'settled';
  });
  flush();
  if (evidence.active) await vi.waitFor(() => expect(evidence.checkedActivity).toBe(true));
  if (mode === 'active' || mode === 'restart') await vi.waitFor(() => expect(evidence.checkedPin).toBe(true));
  await drain();
  expect(ordinary).toEqual([]);
  expect(runtime.reports.pendingChildren(owner)).toHaveLength(2);
  expect(runtime.subscriptions(owner)[0].nextDueAt).toBe(deadline);
  expect(readiness).toHaveBeenCalledTimes(1);
  expect(turn().state.phase).toBe('collecting');
  expect(posts).toEqual([]);
  origin = 'complete';
  evidence.active = false;
  readiness = async () => 'settled';
  if (mode === 'restart') {
    runtime.stop();
    runtime = start();
    await runtime.reconcile();
  }
  await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 3000 });
  expect(posts).toHaveLength(1);
  expect(posts[0].request.metadata.count).toBe(2);
  expect(turn().state.phase).toBe('claimed');
  expect(runtime.reports.pendingChildren(owner)).toEqual([]);
  expect(ordinary).toEqual([]);
});

it('keeps retrying a persisted early group after an unreadable private snapshot', async () => {
  await done(1);
  await done(2);
  readiness = async () => 'busy';
  flush();
  runtime.stop();
  const { body } = db.get('SELECT body FROM watch_devin_turns_v1 WHERE owner=?', [owner]);
  db.run("UPDATE watch_devin_turns_v1 SET body='{}' WHERE owner=?", [owner]);
  runtime = start();
  await runtime.reconcile();
  expect(runtime.devin.read(owner).status).toBe('unavailable');
  expect(ordinary).toEqual([]);
  expect(posts).toEqual([]);
  db.run('UPDATE watch_devin_turns_v1 SET body=? WHERE owner=?', [body, owner]);
  readiness = async () => 'settled';
  await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 3000 });
});

it('bounds retries, coalesces flushes and leaves the original deadline fallback intact', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  readiness = vi.fn(async () => 'busy');
  await done(1);
  await done(2);
  const deadline = runtime.subscriptions(owner)[0].nextDueAt;
  flush();
  flush();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(readiness).toHaveBeenCalledTimes(6);
  expect(ordinary).toEqual([]);
  now = deadline;
  await drain();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(readiness).toHaveBeenCalledTimes(7);
  expect(posts).toEqual([]);
  expect(ordinary).toHaveLength(1);
  expect(ordinary[0].metadata.count).toBe(2);
  expect(runtime.subscriptions(owner)[0].nextDueAt).toBeNull();
});

it.each(['settled', 'busy'])('ignores a stale early check after the deadline wins with %s readiness', async state => {
  const delayed = Promise.withResolvers();
  readiness = vi.fn(async () => state).mockImplementationOnce(() => delayed.promise);
  await done(1);
  await done(2);
  flush();
  expect(readiness).toHaveBeenCalledTimes(1);
  now = runtime.subscriptions(owner)[0].nextDueAt;
  await drain();
  delayed.resolve('settled');
  await drain();
  expect(posts).toHaveLength(state === 'settled' ? 1 : 0);
  expect(ordinary).toHaveLength(state === 'settled' ? 0 : 1);
  expect(runtime.reports.pendingChildren(owner)).toEqual([]);
});

it('leaves a late extra report out of an obsolete early check and lets another owner deliver', async () => {
  const delayed = Promise.withResolvers();
  readiness = () => delayed.promise;
  await done(1);
  await done(2);
  flush();
  const extra = buildDispatchResultMessage({ sessionId: 'ses_extra', status: 'done', outcome: { state: 'completed', text: 'extra' } });
  await runtime.reports.accept(owner, 'msg_extra', extra, true);
  await runtime.reports.accept('ses_other', 'msg_next', extra, true);
  runtime.reports.flush('ses_other', { everyoneStopped: true });
  await drain();
  expect(ordinary.map(b => b.sessionID)).toEqual(['ses_other']);
  delayed.resolve('settled');
  await new Promise(resolve => setImmediate(resolve));
  await drain();
  expect(runtime.reports.pendingChildren(owner)).toHaveLength(3);
  flush();
  await drain();
  expect(ordinary.map(b => b.metadata.count)).toEqual([1, 3]);
  expect(posts).toEqual([]);
});

it('includes previously published followers in retry and claim readiness', async () => {
  await done(1);
  await done(2);
  flush();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  await drain();
  const inputID = posts[0].request.id;
  expect(runtime.devin.published(turn(), { owner, mark: pin.mark, inputID, assistantID: 'msg_answer', callId: 'devin_a1', idleID: 'msg_end' })).toBe('applied');
  evidence.pin = { ...pin, origin: 'msg_next' };
  const member = { ...children[0], child: 'ses_3', assignmentID: 'msg_work3', workerID: 'worker3' };
  expect(runtime.devin.beginMember(evidence.pin, member)).toBe('applied');
  expect(runtime.devin.registered(owner, evidence.pin.origin, member.assignmentID, 'reg3')).toBe('applied');
  evidence.row = undefined;
  const message = buildDispatchResultMessage({ sessionId: member.child, status: 'done', outcome: { state: 'completed', text: 'third' } });
  message.metadata.assignment = { id: member.assignmentID, started: 1, ended: 2 };
  await runtime.reports.accept(owner, 'msg_report3', message, true, { registrationID: 'reg3', childIdleID: 'msg_idle3' });
  readiness = vi.fn(async () => 'settled').mockResolvedValueOnce('busy');
  flush();
  await vi.waitFor(() => expect(posts).toHaveLength(2), { timeout: 3000 });
  expect(readiness).toHaveBeenCalledTimes(3);
  for (const [, members] of readiness.mock.calls) expect(members.map(m => m.registrationID).sort()).toEqual(['reg1', 'reg2', 'reg3']);
  expect(posts[1].request.metadata.count).toBe(1);
});

it('survives restart before claim, freezes one early opening and reconciles lost ACK from inbox', async () => {
  await done(1);
  await done(1);
  expect(turn().members[0].eventID).toBe('msg_report1');
  expect(runtime.read(owner, {}).events).toHaveLength(1);
  await done(2);
  offline = true;
  flush();
  await vi.waitFor(() => expect(turn().state.phase).toBe('batched'));
  const { id } = delivery();
  expect(id).toMatch(/_ocw1$/);
  expect(runtime.read(owner, {}).events.map(e => e.batchId)).toEqual([id, id]);
  expect(posts).toHaveLength(0);
  runtime.stop();
  offline = false;
  runtime = start();
  await drain();
  expect(posts).toHaveLength(1);
  const [{ request, proofDigest, committed, redirect, visible }] = posts;
  expect(request.text).toMatch(/^Every agent this session runs has stopped\.\n/);
  expect(request.metadata).toEqual({ source: 'openchamber-watch', kind: 'batch', batchId: id, count: 2, watchId: 'lead-default' });
  expect(redirect).toBe('error');
  expect(visible).toBe(false);
  expect(committed).toEqual({ phase: 'claimed', batch: id, claim: { proofDigest, bodyDigest: devinBodyDigest({ sessionID: owner, ...request }) } });
  expect(delivery()).toBeNull();
  expect(turn().state.phase).toBe('claimed');
  expect(ordinary).toEqual([]);
});

it('never reposts or rotates on uncertain history and reconciles an exact promoted input after restart', async () => {
  evidence.mode = 'mismatch';
  await done(1);
  await done(2);
  now += 20 * 60_000;
  await drain();
  expect(posts).toHaveLength(1);
  expect(posts[0].request.text).toMatch(/^Watch collected/);
  const row = delivery();
  expect(row.id).toBe(posts[0].request.id);
  runtime.stop();
  runtime = start();
  const other = buildDispatchResultMessage({ sessionId: 'ses_other', status: 'done', outcome: { state: 'completed', text: 'other' } });
  await runtime.reports.accept('ses_next', 'msg_next', other, true);
  runtime.reports.flush('ses_next', { everyoneStopped: true });
  await drain();
  expect(ordinary.map(b => b.sessionID)).toEqual(['ses_next']);
  expect(delivery()).toEqual(row);
  evidence.mode = 'history';
  await drain();
  expect(delivery()).toBeNull();
  expect(posts).toHaveLength(1);
});

it.each(['partial', 'mixed', 'explicit', 'replacement', 'unknown', 'active'])('preserves ordinary %s delivery without private authority', async mode => {
  if (mode === 'explicit') await runtime.execute(owner, 'watch.start', { watchId: 'lead-default', mode: 'batch', minutes: 1 });
  await done(1);
  if (mode !== 'partial') await done(2);
  if (mode === 'unknown') readiness = async () => 'unknown';
  if (mode === 'active') origin = 'active';
  if (mode === 'mixed') await runtime.reports.accept(owner, 'msg_extra', buildDispatchResultMessage({ sessionId: 'ses_other', status: 'done', outcome: { state: 'completed', text: 'extra' } }), true);
  if (mode === 'replacement') await runtime.execute(owner, 'watch.stop', {});
  now += 20 * 60_000;
  await drain();
  expect(posts).toEqual([]);
  expect(ordinary).toHaveLength(1);
  expect(ordinary[0].id).not.toMatch(/_ocw1$/);
  expect(ordinary[0].metadata.count).toBe(mode === 'mixed' ? 3 : mode === 'partial' ? 1 : 2);
  expect(turn().state.phase).toBe('collecting');
});

it('does not combine conflicting private evidence for a repeated event ID', async () => {
  await done(1);
  await done(2, 'msg_report1');
  expect(turn().state.phase).toBe('held');
  expect(runtime.read(owner, {}).events).toHaveLength(1);
  flush();
  await drain();
  expect(ordinary).toHaveLength(1);
  expect(posts).toEqual([]);
});

it('does not flush a replacement schedule when a late readiness check finishes', async () => {
  await done(1);
  await done(2);
  const delayed = Promise.withResolvers();
  readiness = () => delayed.promise;
  flush();
  await runtime.execute(owner, 'watch.start', { mode: 'batch', minutes: 5 });
  await done(1, 'msg_later');
  delayed.resolve('settled');
  await drain();
  await vi.waitFor(() => expect(ordinary).toHaveLength(1));
  expect(ordinary[0].metadata.count).toBe(2);
  expect(runtime.reports.pendingChildren(owner)).toEqual(['ses_1']);
  expect(posts).toEqual([]);
});

it.each(['template', 'assignment', 'archive'])('revalidates %s before sending a persisted batch', async change => {
  await done(1);
  await done(2);
  offline = true;
  flush();
  await vi.waitFor(() => expect(turn().state.phase).toBe('batched'));
  if (change === 'template') db.run("UPDATE watch_deliveries SET payload=json_set(payload,'$.text','replaced')");
  if (change === 'assignment') readiness = async () => 'busy';
  if (change === 'archive') runtime.remove(owner, false);
  runtime.stop();
  offline = false;
  runtime = start();
  await drain();
  expect(posts).toEqual([]);
  expect(ordinary).toEqual([]);
  expect(turn().state.phase).toBe(change === 'archive' ? 'held' : 'batched');
});

it('rolls back a failed claim with the frozen delivery and retries only before a successful claim', async () => {
  await done(1);
  await done(2);
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON watch_deliveries BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  flush();
  await vi.waitFor(() => expect(turn().state.phase).toBe('batched'));
  await drain();
  expect(posts).toEqual([]);
  expect(JSON.parse(delivery().payload).early).toBe(true);
  db.exec('DROP TRIGGER refuse');
  await drain();
  expect(posts).toHaveLength(1);
});
