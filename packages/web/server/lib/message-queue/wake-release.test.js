import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { devinInputs } from '../devin/context.js';
import { confirmationID } from '../devin/journal.js';
import { proveLeadHistory } from '../devin/lead-history.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { devinAnchor } from '../session-lead/devin-publication.js';
import { createLeadJournal } from '../session-lead/journal.js';
import { createPublications } from '../session-lead/publication.js';
import { createDevinTurnStore } from '../watch/devin-turn-store.js';
import { devinBodyDigest, readDevinBatch, readDevinTurns } from '../watch/devin-turn.js';
import { createHostMessageQueue } from './host.js';

const owner = 'ses_lead';
const batch = 'msg_batch_ocw1';
const agent = 'build';
const modelID = `local-${'a'.repeat(64)}`;
const revision = 'b'.repeat(64);
const pin = { owner, agent, modelID, revision, origin: 'msg_user', projectID: 'global', directory: '/fixture', providerID: 'devin', variant: 'default', mark: 1 };
const model = { providerID: 'devin', id: modelID, variant: 'default' };
const proof = { owner, mark: 1, assistantID: 'msg_answer', callId: 'devin_b2', idleID: 'msg_idle', inputID: batch };
const member = { agent, modelID, revision, child: 'ses_child', assignmentID: 'msg_child', bindingID: 'c'.repeat(64), workerID: 'test' };
const done = { child: member.child, assignmentID: member.assignmentID, registrationID: 'registration', childIdleID: 'msg_done', eventID: 'event' };
const metadata = { source: 'openchamber-watch', watchId: 'lead-default', count: 1, batchId: batch, kind: 'batch' };
const body = { sessionID: owner, id: batch, description: 'Watch: batch', text: 'Report', metadata, delivery: 'steer', resume: true };
const claim = { bodyDigest: devinBodyDigest(body), proofDigest: 'a'.repeat(64) };
const success = { action: 'lead.publish', schemaVersion: 1, ok: true };
const data = { pending: true, instruction: 'Write the final answer now, without further tools.' };
const tool = { type: 'tool', id: proof.callId, name: 'openchamber', time: { completed: 5 }, executed: false,
  state: { status: 'completed', input: { action: success.action }, metadata: { openchamber: success }, content: [{ type: 'text', text: JSON.stringify({ ...success, data }) }] } };
const text = value => ({ type: 'text', text: value });
const history = [
  { type: 'idle', id: proof.idleID, outcome: 'succeeded' },
  { type: 'assistant', id: proof.assistantID, model, agent, time: { completed: 6 }, finish: 'stop', rawFinish: 'openchamber-devin:end_turn',
    content: [text('Private. '), { ...tool, id: 'devin_a1', name: 'other', state: { status: 'completed', input: {} } }, tool, text('Answer.')] },
  { type: 'synthetic', id: batch, text: body.text, description: body.description,
    metadata: { ...metadata, openchamberDevinWake: { messageID: batch, sessionID: owner, agent, modelID } } },
  { type: 'idle', id: 'msg_start', outcome: 'succeeded' }, { type: 'assistant', id: 'msg_initial' }, { type: 'user', id: pin.origin },
];
const entry = { content: 'queued text', sendConfig: { providerID: 'devin', agent, modelID, devinRevision: revision } };
const response = data => Response.json({ data });
let db, store, queue, directory, state, timers;
const turn = () => readDevinTurns(db, owner).value[0];
const saved = () => JSON.parse(readFileSync(join(directory, 'message-queue.json'), 'utf8')).sessions[owner]?.items[0]?.pin;
const hold = () => queue.sessionSnapshot(owner).items[0]?.devin.holdReason;

function claimBatch() {
  store.beginMember(pin, member);
  store.registered(owner, pin.origin, member.assignmentID, done.registrationID);
  store.completed(owner, pin.origin, done);
  store.batched(turn(), batch, [done.eventID], 'b'.repeat(64));
  store.claim(turn(), claim);
  expect(turn().state.phase).toBe('claimed');
}

function historyProof({ publicationIdleID }) {
  const messages = state.history;
  const inputs = messages.filter(row => row.type === 'user' && row.metadata?.openchamberDevin);
  const context = inputs.toReversed().flatMap(({ id, text: request }) => [
    { id, role: 'user', content: [text(request)] }, { id: `answer_${id}`, role: 'assistant', content: [text('Direct reply')] },
  ]);
  const confirm = id => confirmationID(owner, revision, modelID, id);
  const checkpoint = { owner, messageID: state.lead?.pin.origin ?? batch, acp: 'fixture', status: 'complete', calls: [],
    config: { modelID, effortID: null, options: {} }, selectors: ['ask', 'model'].map(id => ({ id, category: null, label: id, value: id })),
    route: { providerID: 'devin', modelID }, revision, confirmations: inputs.map(input => confirm(input.id)),
    history: inputs.length ? devinInputs(context.slice(0, -1)).history : [], reply: createHash('sha256').update('Direct reply').digest('hex') };
  const current = inputs[0];
  const binding = { users: [current?.id], agent, modelID, revision, assignmentID: null, leadMark: 1,
    successful: state.lead?.status === 'complete' };
  if (current?.metadata.openchamberDevinQueue) binding.queued = true;
  const outcomes = Array.from(state.outcomes, ([key, status]) => ({ key, value: { status, confirmation: confirm(key) } }));
  return proveLeadHistory(state.session, revision, checkpoint, { messages, context, checkpoint, outcomes, batch: binding, worker: state.worker }, publicationIdleID);
}

async function transport(url, init) {
  const route = new URL(url).pathname;
  if (route.endsWith('/wakeOutcome')) return Response.json({ output: state.receipt });
  if (route.endsWith('/leadHistory')) {
    state.reads++;
    if (state.historyFailure) return state.historyFailure();
    return Response.json({ output: historyProof(JSON.parse(init.body).input) });
  }
  if (route.endsWith('/confirmed') || route.endsWith('/leadPin')) throw Error('Unexpected individual read');
  if (route.endsWith('/queueOutcome')) {
    const { input } = JSON.parse(init.body);
    const status = state.outcomes.get(input.messageID) ?? 'unknown';
    return Response.json({ output: { version: 1, status, messageID: input.messageID } });
  }
  if (route.includes('/rpc/')) return Response.json({ output: { version: 1, revision, selected: { modelID, label: 'Fixture' } } });
  if (route.endsWith(owner)) return response(state.session);
  if (route.endsWith('/active')) return response(state.active);
  if (route.endsWith('/message')) {
    const params = new URL(url).searchParams;
    const offset = Number(params.get('cursor'));
    const limit = Number(params.get('limit'));
    if (limit === 100) state.pages.push(offset);
    if (offset) throw Error('Unexpected continuation');
    const data = state.history.slice(offset, offset + limit);
    return Response.json({ data, cursor: data.length ? { next: String(offset + data.length) } : {} });
  }
  if (route.endsWith('/permission') || route.endsWith('/form')) {
    if (state.failed) return new Response(null, { status: 503 });
    return response(route.includes(member.child) ? state.requests : []);
  }
  if (route.endsWith('/inbox')) return response(state.inbox);
  if (route.endsWith('/prompt')) {
    const snapshot = readDevinTurns(db, owner);
    state.posts.push({ phase: snapshot.value?.[0].state.phase, saved: saved().state.phase });
    state.prompt = JSON.parse(init.body);
    state.outcomes.set(state.prompt.id, 'complete');
    throw Error('Lost acknowledgment');
  }
  if (route.includes('/message/')) {
    if (state.lost) throw Error('Unavailable');
    const { id, text, metadata } = state.prompt;
    return response({ type: 'user', id, text, metadata: { ...metadata, openchamberDevin: { ...metadata.openchamberDevin, assignmentID: null } } });
  }
  throw Error('Unexpected request');
}

async function start() {
  db = openOrchestrator(directory);
  store = createDevinTurnStore(db);
  state.dispatch = createDispatchResultsRuntime({
    dataDir: directory, globalEventHub: { isConnected: () => true, subscribeStatus: () => () => {}, subscribeEvent: () => () => {} },
    buildOpenCodeUrl: path => `${state.target.baseUrl}${path}`, getOpenCodeAuthHeaders: () => ({}),
    fetchImpl: transport, readRemoteTeam: async () => state.remote ?? [],
  });
  state.dispatch.start();
  const devin = { read: id => readDevinTurns(db, id), batch: (id, key) => readDevinBatch(db, id, key), published: (...args) => store.published(...args) };
  queue = createHostMessageQueue({
    dataDir: directory, dispatchQuietMs: 7, abortHoldMs: 0, fetchImpl: transport,
    wake: { target: () => state.target, beforeRequest: () => {}, ready: () => !state.staged },
    isTrusted: async () => true, active: async () => true, pending: id => state.pending === id,
    host: () => ({ ready: true, wrapperType: 'bundled-server' }),
    publication: () => ({
      watch: { devin, reports: { pendingChildren: () => state.reports } },
      pages: { load: async () => {}, readyForQueue: id => state.page !== id },
      dispatch: { load: async () => {}, pending: () => state.followers, readiness: async (id, members) => {
        state.checks.push({ id, members });
        state.race?.();
        return members.length ? state.readiness : state.dispatch.readiness(id, members);
      } },
    }),
    review: { startupLoad: Promise.resolve(), holdsDelivery: () => false },
    globalEventHub: { isConnected: () => true, subscribeStatus: () => () => {}, subscribeEvent: () => () => {} },
    buildOpenCodeUrl: path => `${state.target.baseUrl}${path}`, getOpenCodeAuthHeaders: () => ({}),
  });
  queue.start();
  await queue.load();
}
async function close() {
  queue.stop();
  await queue.flush();
  state.dispatch.stop();
  await state.dispatch.flush();
  db.close();
}
async function tick() {
  expect(timers.size).toBe(1);
  const [[timer, run]] = timers;
  timers.delete(timer);
  await run();
}
beforeEach(async () => {
  timers = new Map();
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
    if (ms !== 7 && ![2000, 4000, 8000, 16000, 32000, 60000].includes(ms)) return schedule(fn, ms, ...args);
    const timer = { unref() {} };
    timers.set(timer, fn);
    return timer;
  });
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => { if (!timers.delete(timer)) cancel(timer); });
  directory = mkdtempSync(join(tmpdir(), 'wake-release-'));
  state = { reads: 0, pages: [], history: structuredClone(history), active: {}, inbox: [], requests: [], checks: [], posts: [], reports: [], readiness: 'settled', outcomes: new Map(),
    followers: [{ id: done.registrationID, sessionId: member.child, parentSessionId: owner, follow: true, afterIdleId: done.childIdleID }],
    target: { baseUrl: 'http://127.0.0.1:12345', headers: {}, generation: {} },
    receipt: { batch, version: 1, status: 'complete', calls: ['devin_a1', proof.callId], bodyDigest: claim.bodyDigest,
      replyDigest: createHash('sha256').update('Private. Answer.').digest('hex') },
    session: { id: owner, model, agent, projectID: pin.projectID, location: { directory: pin.directory },
      metadata: { openchamber: { lead: { at: 1 }, leadPublished: { [proof.assistantID]: { kind: 'devin', callId: proof.callId } } } } },
  };
  vi.stubGlobal('fetch', transport);
  await start();
  await queue.enqueue(owner, pin.directory, entry, 'fixture-key');
});
afterEach(async () => {
  await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

function direct(prompt) {
  const { id, text: content, metadata: submitted } = prompt;
  const stamp = { version: 1, sessionID: owner, messageID: id, modelID, revision, agent, assignmentID: null };
  state.lead = { version: 1, status: 'complete', pin: { ...pin, origin: id } };
  state.history.unshift(
    { id: `idle_${id}`, type: 'idle', outcome: 'succeeded' },
    { ...history[1], id: `answer_${id}`, content: [text('Direct reply')] },
    { id, type: 'user', text: content, metadata: { ...submitted, openchamberDevin: stamp } },
  );
}
function noWorkers() {
  state.followers = [];
  state.history = [];
  delete state.session.metadata.openchamber.leadPublished;
  direct({ id: pin.origin, text: 'Direct request' });
}

function padHistory(size) {
  while (state.history.length < size) state.history.push({ type: 'system', id: `system_${state.history.length}` });
}

it.each([99, 100, 101, 999, 1000, 1001, 1002, 3000])('checks a %i-row direct history exactly once per admission check', async size => {
  noWorkers();
  while (state.history.length + 3 <= size) direct({ id: `msg_${state.history.length}`, text: 'More' });
  padHistory(size);
  await tick();
  expect(state.posts).toHaveLength(1);
  expect(state.pages).toEqual([]);
  expect(state.reads).toBe(2);
  expect(state.checks).toEqual(Array(2).fill({ id: owner, members: [] }));
});

it.each([
  ['empty history', s => { s.history = []; }],
  ['orphaned publication', s => { s.session.metadata.openchamber.leadPublished = { [proof.assistantID]: { kind: 'devin', callId: proof.callId } }; }],
  ['active original', s => { s.lead.status = 'active'; }],
  ['different original', s => { s.lead.pin.origin = 'other'; }],
  ['unexpected synthetic', s => { s.history.push(history[2]); }],
  ['missing confirmation', s => { s.history[2].metadata.openchamberDevin.messageID = 'other'; }],
  ['unverified prior worker', s => { s.history[1].content.push(tool); }],
  ['corrupt worker record', s => { s.worker = null; }],
  ['remote team', s => { s.remote = [{ sessionId: 'another', state: 'working' }]; }],
  ['failed read', s => { s.historyFailure = () => new Response(null, { status: 503 }); }],
  ['incomplete result', s => { s.historyFailure = () => Response.json({ output: s.lead }); }],
  ['duplicate row', s => { s.history.push(...s.history); }],
  ['missing original input', s => { s.history.pop(); }],
])('holds a direct Lead for %s', async (_, change) => {
  noWorkers();
  change(state);
  await tick();
  expect(state.posts).toEqual([]);
  expect(hold()).toBe('waiting-publication');
});

it.each([
  ['first worker', () => store.beginMember(pin, member)],
  ['remote work', s => { s.remote = [{ sessionId: 'remote', state: 'working' }]; }],
  ['new request', s => { s.pending = owner; }],
  ['new page', s => { s.page = owner; }],
  ['changed generation', s => { s.target.generation = {}; }],
  ['interrupted completion', s => { s.history[0].outcome = 'interrupted'; }],
])('rechecks a direct Lead after claim for %s', async (_, change) => {
  noWorkers();
  state.race = () => { if (state.checks.length === 2) change(state); };
  await tick();
  expect(state.checks).toHaveLength(2);
  expect(state.posts).toEqual([]);
});

it.each(['direct', 'published'])('delivers both queued messages after a %s Lead answer with reload between them', async mode => {
  const initial = saved();
  await queue.enqueue(owner, pin.directory, { ...entry, content: 'Second' }, 'fixture-two');
  if (mode === 'direct') noWorkers();
  else {
    claimBatch();
    await queue.confirmPublication(proof);
  }
  await tick();
  expect(state.posts).toHaveLength(1);
  expect(state.prompt.id).toBe(initial.messageID);
  const second = saved();
  direct(state.prompt);
  await close();
  await start();
  state.outcomes.clear();
  await tick();
  expect(state.posts).toHaveLength(1);
  expect(hold()).toBe('waiting-publication');
  state.outcomes.set(initial.messageID, 'complete');
  state.reads = 0;
  await tick();
  expect(state.reads).toBe(2);
  expect(state.pages).toEqual([]);
  expect(state.posts).toHaveLength(2);
  expect(state.prompt).toMatchObject({ id: second.messageID, text: 'Second' });
  expect((await queue.receipt(owner, 'fixture-two')).status).toBe('delivered');
  expect(state.followers).toHaveLength(mode === 'direct' ? 0 : 1);
});

it.each(['clean', 'changed answer', 'lost receipt', 'earlier delegation', 'missing anchor'])('checks a Watch publication under 512 queued turns: %s', async mode => {
  claimBatch();
  await queue.confirmPublication(proof);
  state.reads = 0;
  for (let index = 0; index < 512; index++) {
    const id = `msg_${index}`;
    direct({ id, text: 'Follow-up', metadata: { openchamberDevinQueue: true } });
    state.outcomes.set(id, 'complete');
  }
  state.race = () => {
    if (state.checks.length !== 2) return;
    const earlier = state.history.find(row => row.id === 'answer_msg_0');
    if (mode === 'changed answer') earlier.content[0].text = 'changed';
    if (mode === 'lost receipt') state.outcomes.delete('msg_0');
    if (mode === 'earlier delegation') earlier.content.push(tool);
    if (mode === 'missing anchor') state.history.splice(-6);
  };
  await tick();
  expect(state.reads).toBe(2);
  expect(state.pages).toEqual([]);
  expect(state.posts).toHaveLength(mode === 'clean' ? 1 : 0);
});

it('checks the original publication through multiple later user turns after claiming', async () => {
  claimBatch();
  await queue.confirmPublication(proof);
  direct({ id: 'msg_next', text: 'Next question' });
  direct({ id: 'msg_more', text: 'One more question' });
  state.race = () => {
    if (state.checks.length === 2) state.history.find(row => row.id === proof.assistantID).content.at(-1).text = 'changed';
  };
  await tick();
  expect(state.checks).toHaveLength(2);
  expect(state.posts).toEqual([]);
  expect(hold()).toBe('waiting-publication');
});

it('waits through enrollment, a copied marker, failed confirmation and restart, then posts the saved row once', async () => {
  const initial = saved();
  await tick();
  expect(hold()).toBe('waiting-publication');
  claimBatch();
  await close();
  await start();
  await tick();
  expect(state.posts).toEqual([]);
  const receipt = state.receipt;
  state.receipt = { version: 1, batch, status: 'unknown' };
  await expect(queue.confirmPublication(proof)).rejects.toThrow();
  expect(turn().state.phase).toBe('claimed');
  state.receipt = receipt;
  state.staged = true;
  await queue.confirmPublication(proof);
  expect(turn().state.publication).toEqual(proof);
  await tick();
  expect(state.posts).toEqual([]);
  await close();
  await start();
  const version = turn().version;
  await queue.confirmPublication(proof);
  expect(turn().version).toBe(version);
  state.staged = false;
  state.lost = true;
  await tick();
  expect(state.checks).toEqual(Array(2).fill({ id: owner, members: [{ ...member, ...done }] }));
  expect(state.posts).toEqual([{ phase: 'published', saved: 'claimed' }]);
  expect(state.prompt).toMatchObject({ id: initial.messageID, delivery: 'queue', text: entry.content,
    metadata: { openchamberDevin: { sessionID: owner, modelID, revision, agent, messageID: initial.messageID } } });
  expect(hold()).toBe('outcome-unknown');
  await close();
  await start();
  state.lost = false;
  await tick();
  expect((await queue.receipt(owner, 'fixture-key')).status).toBe('delivered');
  expect(state.posts).toHaveLength(1);
  expect(state.followers).toHaveLength(1);
});

it.each([
  ['changed body', s => { s.history[2].text = 'changed'; }],
  ['mixed input', s => { s.history.splice(3, 0, { type: 'user', id: 'extra' }); }],
  ['different origin', s => { s.history.at(-1).id = 'msg_else'; }],
  ['intervening idle', s => { s.history.splice(2, 0, { ...history[0], id: 'idle2' }); }],
  ['unfinished tool', s => { s.history[1].content[2].state.status = 'running'; }],
  ['later tool', s => { s.history[1].content.push(tool); }],
  ['different order', s => s.receipt.calls.reverse()],
  ['modified final', s => { s.history[1].content.at(-1).text = 'other'; }],
  ['interrupted', s => { s.history[0].outcome = 'interrupted'; }],
  ['stopped receipt', s => { s.receipt = { version: 1, batch, status: 'stopped' }; }],
  ['wrong marker', s => { s.session.metadata.openchamber.leadPublished[proof.assistantID] = true; }],
  ['changed mark', s => { s.session.metadata.openchamber.lead.at++; }],
])('cannot confirm %s', async (_, mutate) => {
  claimBatch();
  mutate(state);
  await expect(queue.confirmPublication(proof)).rejects.toThrow();
  expect(turn().state.phase).toBe('claimed');
  await tick();
  expect(state.posts).toEqual([]);
});

it.each([
  ['pending Lead answer', s => { s.staged = true; }], ['restored page', s => { s.page = member.child; }],
  ['pending request', s => { s.pending = owner; }], ['worker form', s => { s.requests = [{}]; }],
  ['failed request read', s => { s.failed = true; }], ['late report', s => { s.reports = ['another']; }],
  ['busy registration', s => { s.readiness = 'busy'; }], ['unknown registration', s => { s.readiness = 'unknown'; }],
  ['new process', s => { s.target.generation = {}; }], ['new input', s => { s.inbox = [{}]; }],
  ['active worker', s => { s.active = { [member.child]: { type: 'running' } }; }],
  ['new assignment', () => store.beginMember({ ...pin, origin: 'msg_later' }, { ...member, child: 'ses_other' })],
  ['changed registration', s => { s.followers[0].afterIdleId = 'msg_changed'; }],
  ['removed marker', s => { s.session.metadata.openchamber.leadPublished = {}; }],
  ['missing receipt', s => { s.receipt = { version: 1, batch, status: 'unknown' }; }],
  ['changed history', s => { s.history[1].content.at(-1).text = 'another answer'; }],
  ['later turn', s => { s.history.unshift({ ...history[0], id: 'msg_other' }); }],
])('rechecks %s during the final admission check', async (_, change) => {
  claimBatch();
  await queue.confirmPublication(proof);
  state.race = () => { if (state.checks.length === 2) change(state); };
  await tick();
  expect(state.checks).toHaveLength(2);
  expect(state.posts).toEqual([]);
  expect(hold()).toBe('waiting-publication');
});

it('recovers a missed callback from the real Lead journal without resending or deleting an unconfirmed stage', async () => {
  claimBatch();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const journal = createLeadJournal(directory, message => Error(message));
  const staged = () => db.get('SELECT owner FROM lead_publications WHERE owner=?', [owner]);
  const client = { session: { get: async () => state.session }, message: { list: async () => ({ data: state.history }) } };
  const publications = createPublications(journal, () => client, async () => pin.directory,
    async (_, decide) => { decide(state.session.metadata); }, vi.fn(), {
      isManagedOpenCode: () => true, confirmPublication: queue.confirmPublication,
    });
  try {
    journal.stagePublication(owner, devinAnchor(proof.assistantID, proof.callId), 1);
    const original = store.published;
    store.published = () => { throw Error('commit failed'); };
    publications.recover();
    await vi.waitFor(() => expect(warning).toHaveBeenCalled());
    expect(staged()).toEqual({ owner });
    expect(turn().state.phase).toBe('claimed');
    await tick();
    expect(state.posts).toEqual([]);
    store.published = original;
    publications.recover();
    await vi.waitFor(() => expect(staged()).toBeNull());
    expect(turn().state.publication).toEqual(proof);
    await tick();
    expect(state.posts).toHaveLength(1);
  } finally {
    publications.stop();
    journal.close();
  }
});

it('retains the Lead mark when both the role and the original registrations disappear', async () => {
  expect(saved().state.leadMark).toBe(1);
  expect(queue.sessionSnapshot(owner).items[0].devin).not.toHaveProperty('leadMark');
  state.session.metadata = {};
  state.followers = [];
  await close();
  await start();
  await tick();
  expect(hold()).toBe('waiting-publication');
  expect(state.posts).toEqual([]);
});

it('keeps Stop through publication replay and restart', async () => {
  claimBatch();
  await queue.confirmPublication(proof);
  state.race = () => { if (state.checks.length === 2) queue.processPayload({ type: 'session.idle', properties: { sessionID: owner, aborted: true } }); };
  await tick();
  await close();
  await start();
  await queue.confirmPublication(proof);
  expect(hold()).toBe('stopped');
  expect(timers.size).toBe(0);
  expect(state.posts).toEqual([]);
});
