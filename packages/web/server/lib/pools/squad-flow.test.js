import crypto from 'node:crypto';
import { existsSync, mkdtempSync, promises as fsPromises, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { createLeadActions } from '../session-lead/actions.js';
import { createWorkflowAgentSessions } from '../workflows/agent-session.js';
import { createFakeOpenCode } from '../workflows/agent-session.test-support.js';
import { createPoolServer } from './server.js';
import { createPoolStore } from './store.js';
import { assertOrdinarySquad, assertSquadExecution } from './execution-policy.js';
import { checkBatch } from '../devin/managed.js';

// Each session has its own transcript. A follow-up keeps the original idle records.
function workers(rpc, agentRules = [], promptResponse) {
  const sessions = new Map();
  const owner = createFakeOpenCode({ sessionId: 'ses_owner' });
  const prompts = [];
  const local = createWorkflowAgentSessions({
    ...owner.options,
    fetchImpl(url, init) {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === '/api/model') return Response.json({ data: [{ providerID: 'fixture', id: 'approved', limit: { context: 200000 } }] });
      if (rpc && pathname === '/api/config') return Response.json([]);
      if (rpc && pathname === '/api/agent/build') return Response.json({ data: {
        id: 'build', permissions: [{ action: 'write', resource: 'restricted/*', effect: 'deny' }, ...agentRules],
      } });
      if (rpc && pathname === '/api/session/ses_owner') return Response.json({ data: {
        id: 'ses_owner', agent: 'build', location: { directory: decodeURIComponent(new Headers(init.headers).get('x-opencode-directory')) },
      } });
      if (rpc && pathname.endsWith('/inbox')) {
        const worker = sessions.get(pathname.split('/')[3]);
        return worker?.state.inboxFails ? new Response('{}', { status: 503 }) : Response.json({ data: worker?.state.inbox ?? [] });
      }
      if (pathname.startsWith('/api/rpc/openchamber.devin/')) {
        return Response.json({ output: rpc(pathname.split('/').at(-1), JSON.parse(init.body).input, sessions) });
      }
      let id = pathname.split('/')[3];
      if (pathname === '/api/session' && init?.method === 'POST') {
        id = `ses_worker${sessions.size}`;
        const worker = createFakeOpenCode({ sessionId: id });
        const { model, agent } = JSON.parse(init.body);
        Object.assign(worker.state, { model, agent });
        sessions.set(id, worker);
      }
      const [, jobId] = /^\/api\/(?:shell|experimental\/job)\/([^/]+)/.exec(pathname) ?? [];
      const jobOwner = [...sessions.values()].find(({ state }) => jobId && state.jobs.some((job) => job.id === jobId));
      const session = jobOwner ?? sessions.get(searchParams.get('sessionID') ?? id) ?? owner;
      if (rpc && sessions.has(id) && pathname === `/api/session/${id}` && init.method !== 'PATCH' && !session.state.deleted) {
        const { metadata, permissions, model, agent } = session.state;
        return Response.json({ data: { id, metadata, permissions, model, agent } });
      }
      if (pathname.endsWith('/prompt')) {
        const { poolFence, poolId } = session.state.metadata.openchamber;
        const { id: messageID, text } = JSON.parse(init.body);
        const submission = { id, poolFence, poolId, session, text, messageID };
        prompts.push(submission);
        const response = promptResponse?.(submission);
        if (response) return response;
        if (rpc) {
          session.state.records.unshift({ id: messageID, type: 'user', sessionID: id });
          return Response.json({ data: { id: messageID } });
        }
      }
      return session.options.fetchImpl(url, init);
    },
  });
  return { local, prompts, sessions, notes: owner.state.notes };
}

async function runSquad(tasks, scenario, limit = 2, { rpc, config, agentRules, promptResponse } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'squad-flow-'));
  const { local, prompts, notes, sessions } = workers(rpc, agentRules, promptResponse);
  const owner = 'ses_owner';
  const client = () => ({ session: { get: async ({ sessionID }) => ({
    id: sessionID, location: { directory: dataDir }, metadata: sessions.get(sessionID)?.state.metadata,
  }) } });
  const open = () => createPoolServer(dataDir, local, { shutdown() {} }, client, async () => ({}), () => {});
  let runtime = open();
  const poolRuntime = { executeAction: (...args) => runtime.executeAction(...args), readCaller: (id) => runtime.readCaller(id),
    details: (...args) => runtime.details(...args) };
  const control = createOpenChamberControlService({ poolRuntime });
  const tools = createAgentToolRuntime({ crypto, fsPromises, path, instanceDir: dataDir, executeAction: control.execute });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const tick = () => vi.advanceTimersByTimeAsync(5000);
  const restart = async () => {
    runtime.shutdown();
    runtime = open();
    runtime.wake();
    await tick();
  };
  try {
    const { squadId } = await runtime.executeAction('squad.create', { squad: {
      goal: 'Prepare release', approvedModels: ['fixture/approved'], tasks, limit, ...config,
    } }, owner);
    const act = async (action, squad, worker) => {
      const tool = action === 'report.send' ? 'openchamber_report' : 'openchamber';
      if (worker) expect(isActionDenied(worker.session.state.permissions, tool)).toBe(false);
      const result = await tools.execute({
        tool, sessionID: worker?.id ?? owner, poolFence: worker?.poolFence,
        input: tool === 'openchamber_report' ? { action, ...squad } : { action, squadId, ...(squad && { squad }) },
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    };
    const report = (worker, summary, extra) => act('report.send',
      { state: 'done', outcome: 'pass', summary, evidence: [summary], ...extra }, worker);
    const idle = async (worker, total) => {
      worker.session.reportTurn('See my submitted report.');
      if (total) Object.assign(worker.session.state.records[1], { model: { providerID: 'fixture', id: 'approved' }, tokens: { total } });
      await tick();
    };
    await tick();
    const loseReceipt = ({ poolId, messageID, session, id }) => {
      const store = createPoolStore(dataDir);
      try {
        store.transaction(save => {
          const pool = store.get(poolId);
          Object.assign(pool.tasks[0].attempt, { dispatching: true, admitted: false });
          save(pool);
        });
        session.state.records = session.state.records.filter(row => row.id !== messageID);
        session.state.inbox = [{ id: messageID, type: 'user', sessionID: id }];
      } finally {
        store.close();
      }
    };
    await scenario({ runtime: poolRuntime, restart, owner, prompts, notes, tick, act, report, idle, loseReceipt, dataDir });
  } finally {
    runtime.shutdown();
    local.stop();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function devinFixture() {
  const modelID = `local-${'a'.repeat(64)}`;
  const model = `devin/${modelID}`;
  const config = { approvedModels: [model, 'fixture/approved'], roles: [{ name: 'verify', model: 'fixture/approved' }] };
  const row = { id: modelID, modelID, label: 'Test model', revision: 'b'.repeat(64), bindingID: 'c'.repeat(64) };
  const bound = [];
  const confirmations = [];
  const rpc = (method, input, sessions) => {
    if (method === 'resolveWorkers') return { version: 1, ok: true, workers: [{ id: row.id, modelID, label: row.label, revision: row.revision, bindingID: row.bindingID }] };
    if (method === 'bindWorker') {
      const link = sessions.get(input.sessionID).state.metadata.openchamber;
      bound.push({ input, link });
      return { version: 1, bound: !row.denied };
    }
    if (method === 'confirmed') {
      confirmations.push(input.messageID);
      return { version: 1, confirmed: row.unconfirmed ? null : { modelID, label: row.label } };
    }
    throw new Error('Unexpected RPC');
  };
  return { rpc, config, bound, model, row, confirmations };
}

it('authorizes the current ordinary claim after a named worker finishes its previous task', async () => {
  await runSquad(['one', 'two'].map(key => ({ key, worker: 'named', brief: 'Check' })),
    async ({ prompts, report, idle, dataDir }) => {
      const [first] = prompts;
      vi.stubEnv('OPENCHAMBER_DATA_DIR', dataDir);
      try {
        const check = () => assertOrdinarySquad({ poolId: first.poolId, sessionID: first.id });
        check();
        await report(first, 'Checked');
        await idle(first);
        expect(prompts[1].id).toBe(first.id);
        expect(prompts[1].poolFence).not.toBe(first.poolFence);
        check();
        await report(prompts[1], 'Checked again');
        await idle(prompts[1]);
        expect(check).toThrow();

        const { model, agent, metadata } = first.session.state;
        const parent = { id: first.id, model, agent, metadata };
        const fork = { ...parent, id: 'ses_fork', fork: { sessionID: first.id } };
        const messages = [{ type: 'user', id: 'msg_followup' }];
        const followUp = (session, live = session, claim) => checkBatch({ session, model: { ref: model }, agent: { id: agent }, messages },
          live, messages, undefined, undefined, claim);
        expect(followUp(fork)).toBeUndefined();
        expect(() => followUp(parent)).toThrow();
        expect(() => followUp(fork, { ...fork, fork: undefined })).toThrow();
        expect(() => followUp({ ...parent, metadata: { ...metadata, fork: fork.fork } })).toThrow();
        expect(() => followUp({ ...parent, fork: fork.fork })).toThrow();
        expect(() => followUp(fork, fork, { poolId: first.poolId, model: 'fixture/approved', agent })).toThrow();
      } finally {
        vi.unstubAllEnvs();
      }
    }, 1);
});

it('requires a new guarded session when the owner adds Devin after an ordinary named turn', async () => {
  const fixture = devinFixture();
  const approvedModels = ['fixture/approved', fixture.model];
  fixture.config = { approvedModels: ['fixture/approved'] };
  await runSquad(['first', 'next'].map(key => ({ key, worker: 'named', brief: 'Check' })),
    async ({ act, prompts, report, idle, dataDir, tick }) => {
      const [first] = prompts;
      const policy = () => assertOrdinarySquad({ poolId: first.poolId, sessionID: first.id });
      vi.stubEnv('OPENCHAMBER_DATA_DIR', dataDir);
      try {
        policy();
        await expect(act('squad.configure', { approvedModels })).rejects.toThrow(/active workers/);
        await act('squad.pause');
        await report(first, 'Checked');
        await idle(first);
        await act('squad.configure', { approvedModels });
        await act('squad.resume');
        await tick();
        expect(prompts).toHaveLength(1);
        expect(policy).toThrow();
        expect((await act('squad.status')).tasks[1]).toMatchObject({ state: 'blocked', question: expect.stringContaining('squad.answer') });
        await act('squad.answer', { key: 'next', answer: 'Use a fresh session' });
        await tick();
        expect(prompts[1].id).not.toBe(first.id);
        expect(prompts[1].session.state.metadata.openchamber).toMatchObject({ poolModel: 'fixture/approved', poolAgent: 'build' });
        expect(() => assertOrdinarySquad({ poolId: first.poolId, sessionID: prompts[1].id })).toThrow();
        const { id, messageID, session: { state: { model, agent, metadata } } } = prompts[1];
        const claim = { poolId: first.poolId, model: 'fixture/approved', agent };
        const session = { id, model, agent, metadata };
        const messages = [{ type: 'user', id: messageID }];
        const execute = current => checkBatch({ session: current, model: { ref: model }, agent: { id: agent }, messages },
          current, messages, undefined, undefined, claim);
        expect(execute(session)).toBeUndefined();
        expect(() => execute({ ...session, metadata: { ...first.session.state.metadata, fork: { sessionID: first.id } } })).toThrow();
        expect(() => execute({ ...session, id: 'ses_fork', fork: { sessionID: id } })).toThrow();
      } finally {
        vi.unstubAllEnvs();
      }
    }, 1, fixture);
});

it('preserves the original model and legacy latest completed definition through role edits and Devin approval', async () => {
  const fixture = devinFixture();
  fixture.config = { approvedModels: ['fixture/approved', 'fixture/new'] };
  const definition = { title: 'First task', role: 'execute', brief: 'Check the file', acceptance: 'Evidence' };
  await runSquad([{ key: 'first', ...definition }, { key: 'next', brief: 'Next' }],
    async ({ act, prompts, report, idle, dataDir, runtime, owner }) => {
      const [first] = prompts;
      await act('squad.pause');
      await report(first, 'Checked');
      await idle(first);
      const store = createPoolStore(dataDir);
      try {
        store.transaction(save => {
          const pool = store.get(first.poolId);
          delete pool.tasks[0].history[0].definition;
          save(pool);
        });
      } finally {
        store.close();
      }
      await act('squad.configure', { roles: [{ name: 'execute', model: 'fixture/new' }] });
      await act('squad.configure', { approvedModels: ['fixture/approved', 'fixture/new', fixture.model] });
      for (const view of [await act('squad.status'), runtime.details(owner, first.poolId)]) {
        expect(view.tasks.map(task => task.model)).toEqual(['fixture/approved', 'fixture/new']);
      }
      const original = async () => (await act('squad.result', { key: 'first', attempt: 1 })).tasks[0];
      expect(await original()).toMatchObject({ ...definition, model: 'fixture/approved' });
      await act('squad.rework', { key: 'first', reason: 'Verify again' });
      await act('squad.configure', { tasks: [{ key: 'first', brief: 'Replacement', role: 'verify' }] });
      expect(await original()).toMatchObject({ ...definition, model: 'fixture/approved' });
    }, 1, fixture);
});

it.each(['poolAgent', 'poolModel', 'poolFence'])('refuses guarded ordinary reuse after loss of the original %s', async field => {
  const fixture = devinFixture();
  await runSquad(['one', 'two'].map(key => ({ key, role: 'verify', worker: 'named', brief: 'Check' })),
    async ({ act, prompts, report, idle }) => {
      const [first] = prompts;
      await report(first, 'Checked');
      delete first.session.state.metadata.openchamber[field];
      await idle(first);
      expect(prompts).toHaveLength(1);
      expect((await act('squad.status')).tasks[1]).toMatchObject({ state: 'blocked', question: expect.stringContaining('squad.answer') });
    }, 1, fixture);
});

it.each([400, 401, 403, 404, 422])('releases a rejected prompt on HTTP %i without a repost', async status => {
  const fixture = devinFixture();
  fixture.promptResponse = () => Response.json({ message: 'Rejected' }, { status });
  await runSquad([{ key: 'first', brief: 'Check' }], async ({ act, prompts, restart, tick }) => {
    await restart();
    expect(await act('squad.status')).toMatchObject({ running: 0, blocked: 1, free: 1 });
    await act('squad.stop');
    await tick();
    expect(await act('squad.status')).toMatchObject({ state: 'stopped', free: 1 });
    expect(prompts).toHaveLength(1);
  }, 1, fixture);
});

it('settles a definite rejection even when Stop arrives before the reply', async () => {
  const pending = Promise.withResolvers();
  const fixture = devinFixture();
  fixture.promptResponse = () => pending.promise;
  await runSquad([{ key: 'first', brief: 'Check' }], async ({ act, prompts, tick }) => {
    await act('squad.stop');
    pending.resolve(Response.json({ message: 'Bad request' }, { status: 400 }));
    await tick();
    expect(await act('squad.status')).toMatchObject({ state: 'stopped', free: 1 });
    expect(prompts).toHaveLength(1);
  }, 1, fixture);
});

it.each(['network', 'malformed', 'conflict', 'server'])('retains ambiguous %s admissions until exact history arrives', async cause => {
  const fixture = devinFixture();
  fixture.promptResponse = () => {
    if (cause === 'network') throw new Error('Transport lost');
    if (cause === 'malformed') return Response.json({ data: { id: 'msg_wrong' } });
    return Response.json({ message: 'Uncertain' }, { status: cause === 'conflict' ? 409 : 502 });
  };
  await runSquad([{ key: 'first', brief: 'Check' }], async ({ act, prompts, report, idle, restart }) => {
    const [first] = prompts;
    await restart();
    expect(await act('squad.status')).toMatchObject({ running: 1, free: 0 });
    first.session.state.records.unshift({ type: 'user', id: first.messageID, sessionID: first.id });
    await restart();
    await report(first, 'Checked');
    await idle(first);
    expect(await act('squad.status')).toMatchObject({ done: 1, free: 1 });
    expect(prompts).toHaveLength(1);
  }, 1, fixture);
});

it('releases an unacknowledged prompt on Stop only after interruption and successful idle reads', async () => {
  const fixture = devinFixture();
  fixture.promptResponse = () => { throw new Error('Transport lost'); };
  await runSquad([{ key: 'first', brief: 'Check' }], async ({ act, prompts, tick, restart }) => {
    const { state } = prompts[0].session;
    state.inboxFails = true;
    await act('squad.stop');
    await tick();
    expect(await act('squad.status')).toMatchObject({ state: 'stopping', free: 0 });
    state.inboxFails = false;
    await restart();
    expect(state.interrupts).toBeGreaterThan(0);
    expect(await act('squad.status')).toMatchObject({ state: 'stopped', free: 1 });
    expect(prompts).toHaveLength(1);
  }, 1, fixture);
});

it('pins a mixed squad before role edits, reattaches once and rebinds only the next assignment', async () => {
  const fixture = devinFixture();
  const { model, bound, row, confirmations } = fixture;
  await runSquad([
    { key: 'one', worker: 'dev', brief: 'Build' }, { key: 'two', worker: 'dev', brief: 'Check' },
    { key: 'review', role: 'verify', brief: 'Review' },
  ], async ({ act, prompts, restart, report, idle }) => {
    expect(prompts).toHaveLength(1);
    await act('squad.configure', { roles: [{ name: 'execute', model: 'fixture/approved' }, { name: 'verify', model }] });
    await restart();
    expect(prompts).toHaveLength(1);
    const [first] = prompts;
    expect(first.session.state.permissions.at(-1)).toEqual({ action: 'write', resource: 'restricted/*', effect: 'deny' });
    await report(first, 'Built');
    await idle(first);
    const second = prompts[1];
    expect(second.id).toBe(first.id);
    expect(second.poolFence).not.toBe(first.poolFence);
    expect(bound).toHaveLength(2);
    for (const [index, prompt] of prompts.entries()) {
      expect(bound[index]).toMatchObject({
        input: { ownerID: 'ses_owner', sessionID: first.id, modelID: row.modelID, revision: row.revision, fence: prompt.poolFence, messageID: prompt.messageID },
        link: { devinWorker: true, poolFence: prompt.poolFence, parentID: 'ses_owner' },
      });
    }
    await report(second, 'Checked');
    await idle(second);
    expect(confirmations).toEqual([first.messageID, second.messageID]);
    expect(prompts[2].session.state.metadata.openchamber.devinWorker).toBeUndefined();
    const results = await act('squad.result');
    expect(results.tasks.map(t => t.model)).toEqual([model, model, 'fixture/approved']);
    expect(results.tasks[0].history[0].confirmed).toEqual({ modelID: row.modelID, label: row.label });
    expect(JSON.stringify(results)).not.toContain(row.bindingID);
    expect(bound).toHaveLength(2);
  }, 1, fixture);
});

it('checks removal of claimed models on messages, restart and managed execution', async () => {
  const fixture = devinFixture();
  await runSquad([{ key: 'one', brief: 'Build' }], async ({ act, prompts, tick, restart, dataDir }) => {
    const { id, session, poolId, poolFence, messageID } = prompts[0];
    const check = (overrides = {}) => assertSquadExecution({ poolId, poolFence, messageID, sessionID: id, agent: 'build',
      model: fixture.model, revision: fixture.row.revision, bindingID: fixture.row.bindingID, ...overrides });
    vi.stubEnv('OPENCHAMBER_DATA_DIR', dataDir);
    try {
      check();
      for (const key of ['poolFence', 'messageID', 'sessionID', 'agent', 'model', 'revision', 'bindingID']) {
        expect(() => check({ [key]: 'wrong' })).toThrow();
      }
      await act('squad.message', { to: { task: 'one' }, text: 'Allowed' });
      await tick();
      expect(session.state.notes).toMatchObject([{ resume: true, metadata: { poolFence, poolId } }]);
      await act('squad.configure', { approvedModels: ['fixture/approved'],
        roles: ['execute', 'discover', 'integrate'].map(name => ({ name, model: 'fixture/approved' })) });
      expect(check).toThrow(/approved/);
      await act('squad.message', { to: { task: 'one' }, text: 'Revoked' });
      await restart();
      await vi.advanceTimersByTimeAsync(180000);
      expect(session.state.notes).toHaveLength(1);
      expect((await act('squad.status')).tasks[0].state).toBe('blocked');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 1, fixture);
});

it.each(['*', 'write'])('rejects a later %s grant over inherited restrictions', async action => {
  const fixture = devinFixture();
  await runSquad([{ key: 'one', worker: 'dev', brief: 'Build' }, { key: 'two', worker: 'dev', brief: 'Check' }],
    async ({ act, prompts, report, idle }) => {
      await report(prompts[0], 'Built');
      prompts[0].session.state.permissions.push({ action, resource: '*', effect: 'allow' });
      await idle(prompts[0]);
      expect(prompts).toHaveLength(1);
      expect((await act('squad.status')).tasks[1].question).toMatch(/restrictions/);
    }, 1, fixture);
});

it.each(['model', 'agent', 'none'])('checks ordinary named workers in a mixed squad on wake and reuse: %s', async change => {
  const fixture = devinFixture();
  const tasks = ['one', 'two'].map(key => ({ key, worker: 'dev', role: 'verify', brief: 'Check' }));
  await runSquad(tasks, async ({ act, prompts, report, idle, tick }) => {
    const [worker] = prompts;
    const { state } = worker.session;
    if (change === 'model') state.model.id = 'unapproved';
    if (change === 'agent') state.agent = 'plan';
    await act('squad.message', { to: { task: 'one' }, text: 'Review files' });
    await tick();
    expect(state.notes).toHaveLength(change === 'none' ? 1 : 0);
    await report(worker, 'Built');
    await idle(worker);
    if (change === 'none') expect(prompts[1].id).toBe(worker.id);
    else {
      expect(prompts.filter(prompt => prompt.id === worker.id)).toHaveLength(1);
      const blocked = (await act('squad.status')).tasks[1];
      expect(blocked.state).toBe('blocked');
      expect(blocked.sessionId).toBeUndefined();
    }
  }, 1, fixture);
});

it('keeps a replaced task separate from its previous confirmation and session', async () => {
  const fixture = devinFixture();
  await runSquad([{ key: 'one', worker: 'dev', title: 'Original', brief: 'Build', acceptance: 'Compile' }], async ({ act, prompts, idle }) => {
    await act('report.send', { state: 'needs-decision', summary: 'Waiting', question: 'What next?' }, prompts[0]);
    await idle(prompts[0]);
    await act('squad.configure', { approvedModels: ['fixture/approved'],
      roles: ['execute', 'discover', 'integrate'].map(name => ({ name, model: 'fixture/approved' })),
      tasks: [{ key: 'one', role: 'verify', brief: 'Check' }] });
    const [task] = (await act('squad.status')).tasks;
    expect(task).toMatchObject({ role: 'verify', brief: 'Check', model: 'fixture/approved' });
    for (const field of ['worker', 'confirmed', 'sessionId', 'summary', 'context']) expect(task[field]).toBeUndefined();
    const [past] = (await act('squad.result', { key: 'one', attempt: 1 })).tasks;
    expect(past).toMatchObject({ role: 'execute', title: 'Original', brief: 'Build', acceptance: 'Compile', model: fixture.model,
      worker: 'dev', sessionId: prompts[0].id, confirmed: { modelID: fixture.row.modelID } });
  }, 1, fixture);
});

it('recovers a lost admission by exact inbox ID, retaining the claim across uncertain reads', async () => {
  const fixture = devinFixture();
  await runSquad([{ key: 'one', brief: 'Build', resources: ['checkout'] }, { key: 'two', brief: 'Check', resources: ['checkout'] }],
    async ({ act, prompts, restart, loseReceipt, report, idle }) => {
      const [worker] = prompts;
      loseReceipt(worker);
      const { state } = worker.session;
      state.inboxFails = true;
      await restart();
      expect((await act('squad.status')).tasks[0].state).toBe('running');
      state.inboxFails = false;
      await restart();
      await vi.advanceTimersByTimeAsync(120000);
      expect(state.notes).toHaveLength(0);
      expect((await act('squad.status')).tasks[0].state).toBe('running');
      const [admitted] = state.inbox;
      state.inbox = [{ ...admitted, id: 'msg_unrelated' }];
      await restart();
      expect((await act('squad.status')).tasks[0].state).toBe('running');
      state.records.unshift(admitted);
      state.inbox = [];
      await vi.advanceTimersByTimeAsync(11000);
      expect(prompts).toHaveLength(1);
      expect(fixture.bound).toHaveLength(1);
      await report(worker, 'Built');
      await idle(worker);
      expect((await act('squad.status')).tasks[0].state).toBe('done');
      expect(prompts).toHaveLength(2);
    }, 1, fixture);
});

it.each([false, true])('limits read-only answers to the exact provider while preserving a host deny: %s', async denied => {
  const fixture = devinFixture();
  const restriction = { action: 'provider.*', resource: 'dev*', effect: 'deny' };
  if (denied) fixture.agentRules = [restriction];
  await runSquad([{ key: 'one', brief: 'Build' }, { key: 'two', brief: 'Check' }], async ({ act, prompts, report, idle, tick }) => {
    await report(prompts[0], 'Built');
    await idle(prompts[0]);
    await act('squad.message', { to: { task: 'one' }, text: 'Which file?' });
    await tick();
    const rules = prompts[2].session.state.permissions;
    expect(rules.filter(rule => rule.action === 'provider.use')).toEqual(denied ? [] : [{ action: 'provider.use', resource: 'devin', effect: 'allow' }]);
    expect(isActionDenied(rules, 'execute')).toBe(true);
    expect(rules.at(-1)).toEqual(denied ? restriction : { action: 'write', resource: 'restricted/*', effect: 'deny' });
  }, 2, fixture);
});

it('blocks an unconfirmed report and keeps the requested model distinct from the missing confirmation', async () => {
  const fixture = devinFixture();
  fixture.row.unconfirmed = true;
  await runSquad([{ key: 'one', brief: 'Build' }], async ({ act, prompts, report, idle }) => {
    await report(prompts[0], 'Built');
    await idle(prompts[0]);
    const task = (await act('squad.result', { key: 'one' })).tasks[0];
    expect(task).toMatchObject({ state: 'blocked', accepted: false, model: fixture.model, confirmed: null });
    expect(task.history[0].confirmed).toBeNull();
  }, 1, fixture);
});

it('refuses nonlocal placement before a Devin worker starts', async () => {
  const fixture = devinFixture();
  fixture.config.roles.push({ name: 'execute', model: fixture.model, target: { kind: 'auto' } });
  await expect(runSquad([{ key: 'one', brief: 'Build' }], async () => {}, 1, fixture)).rejects.toThrow(/local placement/);
  expect(fixture.bound).toHaveLength(0);
});

it.each(['stale', 'denied', 'revoked', 'intervening claim'])('refuses Devin follow-up before prompting: %s', async reason => {
  const fixture = devinFixture();
  await runSquad([{ key: 'one', worker: 'dev', brief: 'Build' }, { key: 'two', worker: 'dev', brief: 'Check' }],
    async ({ act, prompts, report, idle }) => {
      const [worker] = prompts;
      if (reason === 'stale') fixture.row.revision = 'e'.repeat(64);
      if (reason === 'denied') fixture.row.denied = true;
      await report(worker, 'Built');
      if (reason === 'intervening claim') worker.session.state.metadata.openchamber.poolFence = 'other';
      if (reason === 'revoked') await act('squad.configure', {
        approvedModels: ['fixture/approved'], roles: ['execute', 'discover', 'integrate'].map(name => ({ name, model: 'fixture/approved' })),
      });
      await idle(worker);
      expect((await act('squad.status')).tasks[1].state).toBe('blocked');
      expect(prompts).toHaveLength(1);
    }, 1, fixture);
});

it('lets only the owner assign help and resumes with evidence or a refusal on one shared slot', () => runSquad([
  { key: 'build', brief: 'Build package', resources: ['checkout'] },
], async ({ prompts, notes, tick, act, report, idle }) => {
  const [worker] = prompts;
  const help = { task: 'Check the package exports', reason: 'An independent audit can catch a missing entry' };
  const request = { state: 'needs-decision', summary: 'Package ready', help };
  const helper = { key: 'audit', brief: help.task, role: 'verify', resources: ['checkout'] };
  const approve = { key: 'build', attempt: 1, decision: 'approve', reason: 'The release depends on these exports', helper };
  for (const extra of [{ help: { ...help, reason: ' ' } }, { help: { reason: 'Review' } },
    { target: 'verify' }, { tasks: [helper] }, { state: 'done' }]) {
    await expect(act('report.send', { ...request, ...extra }, worker)).rejects.toThrow();
  }
  await expect(act('squad.enqueue', { tasks: [helper] }, worker)).rejects.toThrow(/worker/i);
  await act('report.send', request, worker);
  await expect(act('report.send', request, worker)).rejects.toThrow(/already accepted/);
  await tick();
  expect(notes).toHaveLength(0);
  await idle(worker, 42000);
  expect(notes[0].text).toContain('Context: 42k/200k (21%) · 0 compactions');
  expect(notes).toMatchObject([{ resume: true, text: expect.stringContaining(help.task) }]);
  expect(notes[0].text).toContain(help.reason);
  expect(notes[0].text).toContain('attempt:1');
  expect(await act('squad.status')).toMatchObject({ free: 1, total: 1, blocked: 1 });
  await expect(act('squad.answer', approve, worker)).rejects.toThrow(/worker/i);
  await expect(act('squad.answer', { key: 'build', answer: 'Yes' })).rejects.toThrow(/attempt/);
  await expect(act('squad.answer', { ...approve, helper: { ...helper, role: 'unknown' } })).rejects.toThrow(/role/);
  await expect(act('squad.answer', { ...approve, helper: { ...helper, model: 'other/model' } })).rejects.toThrow();
  await expect(act('squad.answer', { ...approve, decision: 'decline' })).rejects.toThrow();
  await expect(act('squad.answer', { ...approve, reason: ' ' })).rejects.toThrow();
  expect(await act('squad.status')).toMatchObject({ total: 1, blocked: 1 });
  await act('squad.answer', approve);
  await expect(act('squad.answer', approve)).rejects.toThrow(/pending/);
  await tick();
  const audit = prompts[1];
  expect(audit.id).not.toBe(worker.id);
  expect(audit.text).toContain(help.task);
  expect(prompts).toHaveLength(2);
  await report(audit, 'Missing CLI export', { outcome: 'fail' });
  await idle(audit);
  const resumed = prompts[2];
  expect(resumed.id).toBe(worker.id);
  expect(resumed.text).toContain(approve.reason);
  expect(resumed.text).toContain('Missing CLI export');
  await expect(act('report.send', request, worker)).rejects.toThrow(/claim/);
  await act('report.send', { ...request, help: { task: 'Repeat audit', reason: 'CLI restored' } }, resumed);
  await idle(resumed);
  await expect(act('squad.answer', { ...approve, helper: { ...helper, key: 'late' } })).rejects.toThrow(/attempt/);
  const decline = { key: 'build', attempt: 2, decision: 'decline', reason: 'Use the existing CLI check' };
  await act('squad.answer', decline);
  await tick();
  const last = prompts[3];
  expect(last.id).toBe(worker.id);
  expect(last.text).toContain(`Help declined: ${decline.reason}`);
  expect(last.text).not.toContain(approve.reason);
  await report(last, 'CLI check passed');
  await idle(last);
  expect(await act('squad.status')).toMatchObject({ state: 'done', total: 2, done: 2 });
  expect(prompts).toHaveLength(4);
}, 1));

it('keeps rejected work out of integration until a fresh check and owner acceptance, preserving the original proof', () => runSquad([
  { key: 'build', worker: 'author', brief: 'Build package', requireAcceptance: true },
  { key: 'check', verifies: 'build', brief: 'Install and test package' },
  { key: 'publish', worker: 'author', dependsOn: ['build'], dependencyConditions: { build: 'pass' }, brief: 'Publish package' },
], async ({ runtime, owner, prompts, notes, tick, act, report, idle }) => {
  const accept = () => act('squad.accept', { key: 'build', reason: 'Verified package' });
  let staged;
  try {
    const [author] = prompts;
    await report(author, 'Built package');
    await tick();
    expect(prompts).toHaveLength(1);
    await idle(author, 142000);
    const check = prompts[1];
    await expect(accept()).rejects.toThrow(/acceptance/i);
    staged = join(tmpdir(), check.text.match(/oc-squad-[a-f0-9]+-proof\.png/)[0].replace('proof.png', 'install.txt'));
    writeFileSync(staged, 'Missing entry point');
    await report(check, 'Install failed', {
      outcome: 'fail', findings: [{ id: 'entry', title: 'Broken package', detail: 'Missing entry point' }],
      artifacts: [{ kind: 'test', name: 'install.txt', label: 'Install log' }],
    });
    expect(existsSync(staged)).toBe(false);
    await idle(check);
    const fix = prompts[2];
    expect(fix.id).toBe(author.id);
    expect(fix.text).toContain('Missing entry point');
    await expect(accept()).rejects.toThrow(/completed task/);
    expect((await act('squad.status', {}, fix)).tasks[2]).toMatchObject({ key: 'publish', state: 'queued', attempts: 0 });
    await expect(report(author, 'Late response')).rejects.toThrow(/claim/);
    await expect(act('squad.messages', {}, author)).rejects.toThrow(/claim/);
    await act('squad.message', { to: { agent: 'author' }, text: 'Include the CLI' });
    await tick();
    expect(fix.session.state.notes).toMatchObject([{ resume: true, text: expect.stringContaining('Include the CLI') }]);
    expect(await act('squad.messages', {}, fix)).toMatchObject({ messages: [{ text: 'Include the CLI' }] });
    await report(fix, 'Restored entry point');
    await expect(act('squad.status', {}, fix)).rejects.toThrow(/claim/);
    fix.session.state.records.unshift({ id: 'compact', type: 'compaction', status: 'completed' });
    await idle(fix, 38000);
    const context = 'Context: 38k/200k (19%) · 1 compaction';
    expect((await act('squad.status')).tasks[0].context).toBe(context);
    expect((await act('squad.result', { key: 'build', attempt: 1 })).tasks[0]).toMatchObject({
      summary: 'Built package', context: 'Context: 142k/200k (71%) · 0 compactions',
    });
    const recheck = prompts[3];
    expect(recheck.id).not.toBe(check.id);
    expect(recheck.text).toContain('Restored entry point');
    await act('squad.message', { to: { agent: 'author' }, text: 'Confirm the package name' }, recheck);
    await tick();
    const reply = prompts[4];
    expect(reply.id).not.toBe(author.id);
    expect(isActionDenied(reply.session.state.permissions, 'execute')).toBe(true);
    expect(reply.text).toContain('Restored entry point');
    expect(reply.text).toContain('Confirm the package name');
    expect(await act('squad.result', { key: 'build', attempt: 2 }, reply)).toMatchObject({
      tasks: [{ context, evidence: ['Restored entry point'] }],
    });
    await act('squad.message', { to: { task: 'check' }, text: 'Use the CLI package' }, reply);
    await tick();
    expect(recheck.session.state.notes).toMatchObject([{ resume: true, text: expect.stringContaining('Use the CLI package') }]);
    await report(reply, 'Confirmed the name');
    await idle(reply);
    await report(recheck, 'Install succeeded');
    await idle(recheck);
    expect(prompts).toHaveLength(5);
    expect(notes).toMatchObject([{ text: expect.stringContaining('squad.accept') }]);
    expect(notes[0].text).toContain(context);
    await accept();
    await tick();
    const publish = prompts[5];
    expect(publish.id).toBe(author.id);
    expect(publish.text).toContain('Install succeeded');
    await report(publish, 'Published');
    publish.session.state.records.unshift({ id: 'compact_again', type: 'compaction', status: 'completed' });
    await idle(publish);
    expect(notes.at(-1).text).toContain(`build (pass): Restored entry point\n${context}`);
    expect((await act('squad.result', { key: 'publish' })).tasks[0].context).toBeUndefined();
    expect(await act('squad.result')).toMatchObject({ state: 'done', questions: [], outcome: 'pass', tasks: [
      { key: 'build', accepted: true, attempts: 2 }, { key: 'check', accepted: true, attempts: 2 },
      { key: 'publish', attempts: 1 }, { replyTo: 'build', replyAttempt: 2, summary: 'Confirmed the name' },
    ] });

    const { execute } = createLeadActions({
      getSession: async id => ({ id, metadata: { openchamber: { lead: { at: 1 } } } }),
      createError: message => new Error(message), readPool: runtime.details,
    });
    const details = input => execute('lead.poolDetails', { sessionId: owner, poolId: author.poolId, ...input }, null);
    const view = await details({ selectedKey: 'check' });
    expect(view.details).toMatchObject({ revision: view.revision, history: [
      { report: { outcome: 'fail' } }, { report: { outcome: 'pass' } },
    ] });
    const [{ id: artifactId }] = view.details.history[0].report.artifacts;
    const file = { key: 'check', artifactId };
    await expect(details({ ...file, sessionId: 'ses_other' })).rejects.toThrow(/not found/);
    expect(Buffer.from((await details(file)).base64, 'base64').toString()).toBe('Missing entry point');
    expect((await details({ messages: true })).messages).toMatchObject([
      { text: 'Include the CLI' }, { text: 'Confirm the package name' }, { text: 'Use the CLI package' },
    ]);
  } finally {
    if (staged) rmSync(staged, { force: true });
  }
}));

it('lets synthesis retrieve the original large audit after a retry and keeps cancellation final across later work', () => runSquad([
  { key: 'audit', role: 'verify', brief: 'Inspect release', maxRework: 0 },
  { key: 'summary', brief: 'Explain findings', dependsOn: ['audit'], dependencyConditions: { audit: 'result' } },
  { key: 'ship', brief: 'Release only if clean', dependsOn: ['audit'], dependencyConditions: { audit: 'pass' } },
], async ({ prompts, notes, tick, act, report, idle }) => {
  const [audit] = prompts;
  const evidence = Array.from({ length: 6 }, (_, i) => `${i}: ${'x'.repeat(6000)}`);
  await report(audit, 'Missing license', { outcome: 'fail', evidence });
  await idle(audit);
  const summary = prompts[1];
  const inputs = JSON.parse(summary.text.split('\n').find(line => line.startsWith('Inputs: ')).slice(8));
  expect(inputs).toMatchObject({
    truncated: true, read: expect.stringContaining('squad.result'),
    results: [{ key: 'audit', attempt: 1, outcome: 'fail' }],
  });
  expect(summary.text).not.toContain(evidence.at(-1));
  expect(notes[0].text).toContain('squad.resolve');
  const retry = { key: 'audit', attempt: 1, decision: 'retry', reason: 'Inspect the corrected release' };
  await act('squad.resolve', retry);
  await tick();
  const second = prompts[2];
  await report(second, 'Missing attribution', { outcome: 'fail' });
  await idle(second);
  await expect(act('squad.resolve', retry)).rejects.toThrow(/escalation/);
  const cancel = { ...retry, attempt: 2, decision: 'cancel', reason: 'Skip this release' };
  await act('squad.resolve', cancel);
  const [{ key, attempt }] = inputs.results;
  expect(await act('squad.result', { key, attempt }, summary)).toMatchObject({
    tasks: [{ outcome: 'fail', summary: 'Missing license', evidence }],
  });
  await report(summary, 'Explained the original license issue');
  await idle(summary);
  expect(await act('squad.status')).toMatchObject({ state: 'done', tasks: [
    { attempts: 2 }, { state: 'done' }, { state: 'cancelled', attempts: 0 },
  ] });
  const followUp = { tasks: [{ key: 'notes', brief: 'Write release notes', dependsOn: ['summary'] }] };
  await act('squad.enqueue', followUp);
  await tick();
  await expect(act('squad.resolve', cancel)).rejects.toThrow(/escalation/);
  const writer = prompts[3];
  expect(writer.text).toContain('Explained the original license issue');
  await report(writer, 'Notes prepared');
  await idle(writer);
  await act('squad.close');
  await expect(act('squad.enqueue', { tasks: [{ key: 'late', brief: 'Too late' }] })).rejects.toThrow(/closed/);
  expect(await act('squad.result', { key: 'notes' })).toMatchObject({ tasks: [{ summary: 'Notes prepared' }] });
  expect(prompts).toHaveLength(4);
}));

const chain = [{ key: 'build', brief: 'Build package' }, { key: 'check', brief: 'Test package', dependsOn: ['build'] }];
const leaveCommand = ({ session }, shell) => Object.assign(session.state, {
  jobs: [session.job()], shells: { job_1: shell }, staleJobs: true,
});

it('settles a report accepted before a restart when the background command died with it', () => runSquad(chain,
  async ({ prompts, act, report, idle, restart, tick }) => {
    const [worker] = prompts;
    leaveCommand(worker, 'running');
    await report(worker, 'Package ready');
    await idle(worker);
    expect((await act('squad.status')).tasks[0]).toMatchObject({ state: 'running', reported: true });
    await expect(report(worker, 'Package ready')).rejects.toThrow(/already accepted/);
    await expect(act('squad.status', undefined, worker)).rejects.toThrow(/already accepted/);
    worker.session.state.shells.job_1 = 'gone';
    await restart();
    await tick();
    expect((await act('squad.status')).tasks).toMatchObject([{ state: 'done' }, { state: 'running' }]);
    expect(worker.session.state.notes).toEqual([]);
  }));

it('lets the worker of a claim made before a restart report after it', () => runSquad(chain,
  async ({ prompts, act, report, idle, restart, tick, notes }) => {
    const [worker] = prompts;
    leaveCommand(worker, 'gone');
    worker.session.endTurn('Waiting for the tests');
    await restart();
    for (let i = 0; i < 8; i++) await tick();
    expect(worker.session.state.notes).toMatchObject([{ resume: true }]);
    await report(worker, 'Tests pass');
    await idle(worker);
    await tick();
    expect((await act('squad.status')).tasks).toMatchObject([{ state: 'done', attempts: 1 }, { state: 'running' }]);
    expect(notes).toEqual([]);
  }));

it.each([
  ['cancel', false, [{ state: 'cancelled' }, { state: 'cancelled' }], 1],
  ['retry', false, [{ state: 'running', attempts: 2 }, { state: 'queued' }], 2],
  ['finish', true, [{ state: 'done', attempts: 1 }, { state: 'running' }], 2],
])('lets the owner %s a running task held by a command that never ends', (decision, reported, tasks, prompted) => runSquad(chain,
  async ({ prompts, act, report, idle, restart, tick }) => {
    const [worker] = prompts;
    leaveCommand(worker, 'running');
    if (reported) await report(worker, 'Package ready');
    await idle(worker);
    await restart();
    const resolve = (squad) => act('squad.resolve', { key: 'build', attempt: 1, decision, reason: 'Stuck', ...squad });
    await expect(resolve({ attempt: 2 })).rejects.toThrow(/attempt 1/);
    if (!reported) await expect(resolve({ decision: 'finish' })).rejects.toThrow(/not sent a final report/);
    await expect(act('squad.accept', { key: 'build', reason: 'Fine' })).rejects.toThrow(/squad\.resolve/);
    await resolve();
    for (let i = 0; i < 20; i++) await tick();
    expect(worker.session.state.removed).toEqual(['job_1']);
    expect((await act('squad.status')).tasks).toMatchObject(tasks);
    expect(prompts).toHaveLength(prompted);
  }));

it('leaves the checked work to the owner when they cancel a stuck check', () => runSquad([
  { key: 'build', brief: 'Build package' }, { key: 'check', brief: 'Test package', verifies: 'build' },
  { key: 'ship', brief: 'Ship package', dependsOn: ['build'] },
], async ({ prompts, act, report, idle, tick, notes }) => {
  await report(prompts[0], 'Package ready');
  await idle(prompts[0]);
  leaveCommand(prompts[1], 'running');
  await idle(prompts[1]);
  await act('squad.resolve', { key: 'check', attempt: 1, decision: 'cancel', reason: 'Stuck' });
  for (let i = 0; i < 20; i++) await tick();
  expect((await act('squad.status')).tasks).toMatchObject([{ state: 'done' }, { state: 'cancelled' }, { state: 'queued' }]);
  expect(notes.at(-1).text).toContain('squad.accept');
  await act('squad.accept', { key: 'build', reason: 'Checked by hand' });
  await tick();
  expect((await act('squad.status')).tasks[2]).toMatchObject({ state: 'running' });
}));

it('keeps the accepted report when the owner finishes a task whose worker session is gone', () => runSquad(chain,
  async ({ prompts, act, report, idle, tick }) => {
    const [worker] = prompts;
    leaveCommand(worker, 'running');
    await report(worker, 'Package ready');
    await idle(worker);
    await act('squad.resolve', { key: 'build', attempt: 1, decision: 'finish', reason: 'Stuck' });
    worker.session.state.deleted = true;
    for (let i = 0; i < 20; i++) await tick();
    expect((await act('squad.status')).tasks[0]).toMatchObject({ state: 'done', summary: 'Package ready' });
  }));
