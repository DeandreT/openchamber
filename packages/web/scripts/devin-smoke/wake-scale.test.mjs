import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { guardPrompt, settleBatch } from '../../server/lib/devin/admission.ts';
import { readDevinCatalog } from '../../server/lib/devin/catalog/index.ts';
import { devinInputs } from '../../server/lib/devin/context.ts';
import { pickerRPC } from '../../server/lib/devin/display.ts';
import { confirmationID, journalOwner, saveBinding } from '../../server/lib/devin/journal.ts';
import { createDevinPicker } from '../../server/lib/devin/picker.ts';
import { checkQueuePrompt } from '../../server/lib/devin/queue.ts';
import { createDispatchResultsRuntime } from '../../server/lib/dispatch-results/runtime.ts';
import { createHostMessageQueue } from '../../server/lib/message-queue/host.ts';
import { openOrchestrator } from '../../server/lib/orchestrator/database.ts';
import { readDevinTurns } from '../../server/lib/watch/devin-turn.ts';
import { listing } from './options.mjs';

const sessionID = 'ses_scale';
const agent = 'build';
const key = 'scale-follow-up';
const content = 'Continue from the last answer.';
const text = value => [{ type: 'text', text: value }];
const digest = value => createHash('sha256').update(value).digest('hex');
const response = data => Response.json({ data });

// Generate one consistent provider checkpoint in memory, without launching one CLI per turn.
async function authority(directory, count, queued) {
  const catalog = await readDevinCatalog(directory, 'fixture', async op => op === 'models'
    ? JSON.stringify(listing) : 'Logged in\nEmail: fixture@example.invalid\nTeam ID: fixture-team');
  const { revision, scope } = catalog;
  const choice = catalog.choices.find(row => row.label === 'Fixture XHigh');
  const { modelID } = choice.route;
  const location = { directory };
  const model = { id: modelID, providerID: 'devin', variant: 'default' };
  const session = { id: sessionID, projectID: 'global', location, agent, model, metadata: { openchamber: { lead: { at: 1 } } } };
  const owner = journalOwner(directory, sessionID, JSON.stringify([null, session.projectID, null]), agent, scope);
  const provider = { id: 'devin', package: 'aisdk:openchamber-devin', activation: 'enabled' };
  const values = new Map();
  const rows = [], context = [], confirmations = [];
  const costs = { snapshots: [], catalogs: 0, receipts: 0, checkpoints: 0 };
  const storage = {
    async get(name) {
      if (name.startsWith('devin-outcome/')) costs.receipts++;
      if (name.startsWith('devin-v1/')) costs.checkpoints++;
      return structuredClone(values.get(name));
    },
    async set(name, value) { values.set(name, structuredClone(value)); },
  };
  const host = {
    ...location, projectID: session.projectID, active: () => true, check: async () => {}, storage,
    session: async () => session,
    async history(id) {
      const prefix = `devin-outcome/${id}/`;
      const outcomes = [...values].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name.slice(prefix.length), value }));
      costs.snapshots.push([rows.length, outcomes.length]);
      return structuredClone({ messages: rows.slice().reverse(), context, outcomes,
        checkpoint: values.get(`devin-v1/${id}`), batch: values.get(`devin-batch/${id}`) });
    },
    provider: async () => ({ location, data: provider }),
    async models() {
      costs.catalogs++;
      return { location, data: [{ ...model, modelID, enabled: true, package: provider.package, name: choice.label, variants: [] }] };
    },
  };
  const picker = createDevinPicker(catalog, host);
  const stamp = { version: 1, sessionID, agent, modelID, revision };
  function append(id, prompt, isQueue) {
    const reply = `Answer ${id}`;
    const metadata = { openchamberDevin: { ...stamp, messageID: id, assignmentID: null } };
    if (isQueue) metadata.openchamberDevinQueue = true;
    const answer = { id: `${id}_answer`, agent, model, type: 'assistant', finish: 'stop', rawFinish: 'openchamber-devin:end_turn',
      time: { completed: rows.length + 2 }, content: text(reply) };
    rows.push({ type: 'user', text: prompt, id, metadata }, answer, { type: 'idle', id: `${id}_idle`, outcome: 'succeeded' });
    context.push({ role: 'user', id, content: text(prompt) }, { role: 'assistant', id: answer.id, content: answer.content });
    const confirmation = confirmationID(owner, revision, modelID, id);
    confirmations.push(confirmation);
    return confirmation;
  }
  function checkpoint(id, isQueue, successful) {
    values.set(`devin-v1/${sessionID}`, { ...saveBinding({ ...choice, revision, scope }), owner, confirmations, acp: 'fixture', messageID: id,
      selectors: [{ id: 'mode', category: null, value: 'ask', label: 'Ask' }, { id: 'model', category: null, value: choice.config.modelID, label: choice.label }],
      status: 'complete', history: devinInputs(context.slice(0, -1)).history, reply: digest(`Answer ${id}`), calls: [] });
    const batch = { users: [id], agent, modelID, revision, assignmentID: null, leadMark: 1 };
    if (isQueue) batch.queued = true;
    if (successful) batch.successful = true;
    values.set(`devin-batch/${sessionID}`, batch);
  }
  for (let i = 1; i <= count; i++) {
    const id = `msg_${i}`;
    const isQueue = queued && i > 1;
    const confirmation = append(id, `Question ${i}`, isQueue);
    if (isQueue) values.set(`devin-outcome/${sessionID}/${id}`, { confirmation, status: 'complete' });
  }
  checkpoint(`msg_${count}`, queued, true);
  async function accept(body) {
    checkQueuePrompt(session, body, { ...body, prompt: body });
    await guardPrompt(host, picker, new AbortController().signal)({ sessionID, messageID: body.id, metadata: body.metadata });
    const confirmation = append(body.id, body.text, true);
    checkpoint(body.id, true, false);
    values.set(`devin-held/${sessionID}`, [body.id]);
    await settleBatch(storage, revision, { ...stamp, messageID: body.id, users: [{ id: body.id }] },
      { confirmation, status: 'complete', successful: true });
  }
  return { values, rows, picker, session, stamp, costs, accept };
}

// Await the queue's asynchronous tick, including its durable writes, without racing a clock.
function dispatchClock() {
  const timers = new Map();
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((run, delay, ...args) => {
    if (delay !== 7 && delay !== 2000) return schedule(run, delay, ...args);
    const timer = { unref() {} };
    timers.set(timer, run);
    return timer;
  });
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => { if (!timers.delete(timer)) cancel(timer); });
  return async () => {
    expect(timers.size).toBe(1);
    const [[timer, run]] = timers;
    timers.delete(timer);
    await run();
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function exercise(directory, count, queued, loseReceipt) {
  const { values, rows, picker, session, stamp, costs, accept } = await authority(directory, count, queued);
  const saved = () => JSON.parse(readFileSync(join(directory, 'message-queue.json'), 'utf8')).sessions[sessionID].items[0].pin;
  const tick = dispatchClock();
  const checks = [], posts = [], pages = [], calls = [], errors = [];
  const target = { baseUrl: 'http://127.0.0.1:12345', headers: {}, generation: {} };
  async function transport(url, init) {
    const { pathname, searchParams } = new URL(url);
    const method = pathname.split('/').at(-1);
    if (pathname.includes('/rpc/')) {
      calls.push(method);
      const spec = pickerRPC.methods[method];
      const input = spec.input.parse(JSON.parse(init.body).input);
      if (method === 'leadHistory') {
        const phase = saved().state.phase;
        checks.push(phase);
        if (loseReceipt && phase === 'claimed') values.delete(`devin-outcome/${sessionID}/msg_2`);
      }
      try {
        const output = await picker[method](input, { signal: init.signal });
        return Response.json({ output: spec.output.parse(output) });
      } catch (error) {
        errors.push([method, error.message]);
        return new Response(null, { status: 503 });
      }
    }
    if (method === sessionID) return response(session);
    if (method === 'active') return response({});
    if (['inbox', 'permission', 'form'].includes(method)) return response([]);
    if (method === 'message') {
      const limit = Number(searchParams.get('limit'));
      const cursor = searchParams.get('cursor');
      // OpenCode 2.6.7 includes both cursors even when the descending page is short.
      const encode = ({ id }, direction) => Buffer.from(JSON.stringify({ id, order: 'desc', direction })).toString('base64url');
      const end = cursor ? rows.findIndex(row => encode(row, 'next') === cursor) : rows.length;
      const data = end < 0 ? [] : rows.slice(Math.max(0, end - limit), end).reverse();
      pages.push([limit, cursor]);
      return Response.json({ data, cursor: data.length ? { previous: encode(data[0], 'previous'), next: encode(data.at(-1), 'next') } : {} });
    }
    if (method === 'prompt') {
      const body = JSON.parse(init.body);
      posts.push({ phase: saved().state.phase, body });
      await accept(body);
      throw new Error('Lost acknowledgment');
    }
    if (pathname.includes('/message/')) return response(rows.find(row => row.id === method));
    throw new Error(`Unexpected request ${pathname}`);
  }
  vi.stubGlobal('fetch', transport);
  const db = openOrchestrator(directory);
  const options = {
    dataDir: directory, fetchImpl: transport, buildOpenCodeUrl: path => `${target.baseUrl}${path}`, getOpenCodeAuthHeaders: () => ({}),
    globalEventHub: { isConnected: () => true, subscribeStatus: () => () => {}, subscribeEvent: () => () => {} },
  };
  const dispatch = createDispatchResultsRuntime({ ...options, readRemoteTeam: async () => [] });
  const queue = createHostMessageQueue({
    ...options, dispatchQuietMs: 7, abortHoldMs: 0,
    wake: { target: () => target, beforeRequest: () => {}, ready: () => true },
    isTrusted: async () => true, active: async () => true, pending: () => false,
    host: () => ({ ready: true, wrapperType: 'bundled-server' }),
    publication: () => ({ dispatch, pages: { load: async () => {}, readyForQueue: () => true },
      watch: { devin: { read: id => readDevinTurns(db, id) }, reports: { pendingChildren: () => [] } } }),
    review: { startupLoad: Promise.resolve(), holdsDelivery: () => false },
  });
  try {
    dispatch.start();
    queue.start();
    await queue.load();
    const entry = { content, sendConfig: { providerID: 'devin', agent, modelID: stamp.modelID, devinRevision: stamp.revision } };
    await queue.enqueue(sessionID, directory, entry, key);
    const { messageID } = saved();
    const before = rows.slice();
    await tick();
    expect(checks, JSON.stringify({ calls, errors, pages })).toEqual(['queued', 'claimed']);
    expect(costs.snapshots).toEqual([[count * 3, queued ? count - 1 : 0], [count * 3, queued ? count - 1 - Number(loseReceipt) : 0]]);
    expect(pages).toEqual(loseReceipt ? [[2, null], [1, null]] : [[2, null], [1, null], [1, null]]);
    expect(costs.catalogs).toBeLessThanOrEqual(6);
    expect(costs.checkpoints).toBeLessThanOrEqual(7);
    expect(costs.receipts).toBe(loseReceipt ? 0 : 1);
    expect(calls).toEqual(['queueIntent', 'leadHistory', 'selected', 'leadHistory', ...(loseReceipt ? [] : ['queueOutcome'])]);
    if (loseReceipt) {
      expect(posts).toEqual([]);
      expect(saved()).toMatchObject({ messageID, state: { phase: 'queued', holdReason: 'waiting-publication' } });
      expect(rows).toEqual(before);
      return;
    }
    expect(errors).toEqual([]);
    expect(posts).toEqual([{ phase: 'claimed', body: { id: messageID, text: content, delivery: 'queue',
      metadata: { openchamberDevinQueue: true, openchamberDevin: { ...stamp, messageID } } } }]);
    expect(rows).toHaveLength(count * 3 + 3);
    expect(rows.slice(-3)).toMatchObject([{ type: 'user', id: messageID, text: content },
      { type: 'assistant', content: text(`Answer ${messageID}`) }, { type: 'idle', outcome: 'succeeded' }]);
    expect((await queue.receipt(sessionID, key)).status).toBe('delivered');
    expect((await queue.enqueue(sessionID, directory, entry, key)).status).toBe('delivered');
    expect(queue.hasLiveWork()).toBe(false);
    expect(posts).toHaveLength(1);
  } finally {
    queue.stop();
    await queue.flush();
    dispatch.stop();
    await dispatch.flush();
    db.close();
  }
}

it.each([[334, false, false], [512, true, false], [512, true, true]])(
  'checks %i Lead turns through the managed picker (queued history: %s, lose early receipt after claim: %s)',
  async (count, queued, loseReceipt) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'wake-scale-')));
    try { await exercise(directory, count, queued, loseReceipt); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  },
);
