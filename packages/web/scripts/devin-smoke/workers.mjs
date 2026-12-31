import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { submission } from './submission.mjs';
import { dispatch, phrase, resolve, workerPlan } from './lead.mjs';

async function until(label, check) {
  const deadline = Date.now() + 45000;
  do {
    const ready = await check();
    if (ready) return ready;
    await delay(150);
  } while (Date.now() < deadline);
  throw Error(`Timeout waiting for ${label}`);
}

export function checkReadbacks(lines) {
  const prompts = lines.filter(line => line.includes(':prompt:worker-'));
  assert.equal(prompts.length, 2);
  const ids = new Set();
  for (const name of ['one', 'two']) {
    const id = prompts.find(line => line.endsWith(`:worker-${name}`))?.split(':')[0];
    assert.ok(id);
    ids.add(id);
    assert.deepEqual(lines.filter(line => line.startsWith(`${id}:`)).map(line => line.slice(id.length + 1)), [
      'readback:mode=ask', 'readback:model=gemini-4-neon-high', 'readback:thought_level=xhigh', `prompt:worker-${name}`,
    ]);
  }
  assert.equal(ids.size, 2);
}

const permissions = ['provider.use', 'subagent', 'openchamber'].map(action => ({ action, resource: '*', effect: 'allow' }));
const denial = { action: 'provider.use', resource: 'devin', effect: 'deny' };
const deliveries = rows => rows.filter(row => row.type === 'synthetic' && row.metadata?.source === 'openchamber-session');
const replied = rows => rows.some(row => row.type === 'assistant' && row.content.some(part => part.text === 'Received result'));

async function positive({ control, client, rpc, log, messages, selected, owner, request }) {
  const initial = await client.session.get({ sessionID: owner });
  const start = (await log()).length;
  const input = initial.model.providerID === 'devin' ? await submission(request, `/api/session/${owner}`, phrase) : { text: phrase };
  await client.session.prompt({ sessionID: owner, ...input });
  const actions = id => control.actions.filter(item => item.caller === id);
  const receipts = await until('two owned dispatches', async () => {
    await messages(owner);
    const created = actions(owner).filter(item => item.action === 'session.create').map(item => item.result);
    return created.length === 2 && created;
  });
  assert.deepEqual(actions(owner).map(item => item.action), ['models.resolveWorkers', 'session.create', 'session.create']);
  const plan = actions(owner)[0].result;
  assert.ok(plan.ok);
  assert.deepEqual(plan.workers.map(row => row.model), Array(2).fill(`devin/${selected.modelID}`));
  const ids = receipts.map(row => row.sessionId);
  assert.equal(new Set([owner, ...ids]).size, 3);
  assert.equal(new Set(receipts.map(row => row.assignmentId)).size, 2);
  for (const [index, receipt] of receipts.entries()) {
    const { sessionId, assignmentId } = receipt;
    assert.ok(receipt.promptDispatched && assignmentId);
    assert.equal(receipt.resultDelivery.status, 'pending');
    const rows = await until(`child ${index + 1} idle`, async () => {
      const page = await messages(sessionId);
      return page[0]?.type === 'idle' && page;
    });
    const user = rows.filter(item => item.type === 'user');
    assert.deepEqual(user.map(row => row.id), [assignmentId]);
    const input = dispatch(plan.workers[index]).parameters.prompt;
    assert.equal(user[0].text, input);
    const child = await client.session.get({ sessionID: sessionId });
    assert.equal(child.metadata.openchamber.parentID, owner);
    assert.equal(child.metadata.openchamber.kind, 'operator-child');
    assert.equal(child.metadata.openchamber.report.state, 'done');
    assert.equal(child.metadata.openchamber.report.summary, `${input} checked ${control.id}`);
    assert.deepEqual(actions(sessionId).map(item => item.action), ['projects.list', 'report.send']);
    const confirmed = messageID => rpc('confirmed', { sessionID: sessionId, messageID });
    assert.deepEqual(await confirmed(assignmentId), { version: 1, confirmed: selected });
    assert.deepEqual(await confirmed(receipts[1 - index].assignmentId), { version: 1, confirmed: null });
    const status = await control.submit(owner, { action: 'session.status', parameters: { sessionId } });
    assert.deepEqual(status.workerSelection, { requested: selected, confirmed: selected, assignmentId });
    control.idle(sessionId);
  }
  const settled = await until('synthetic results and Lead response', async () => {
    const page = await messages(owner);
    return page[0]?.type === 'idle' && deliveries(page).length >= 2 && replied(page) && page;
  });
  assert.deepEqual(deliveries(settled).map(row => row.metadata.sessionID).sort(), [...ids].sort());
  assert.deepEqual(settled.filter(item => item.type === 'user').map(row => row.text), [phrase]);
  const final = await client.session.get({ sessionID: owner });
  assert.deepEqual(final.model, initial.model);
  assert.equal(final.agent, initial.agent);
  const lines = (await log()).slice(start);
  checkReadbacks(lines);
  assert.equal(lines.filter(line => line === 'session/new').length, initial.model.providerID === 'devin' ? 3 : 2);
  for (const id of ids) control.idle(id);
  console.log(`Managed ${initial.model.providerID} Lead ${owner} confirmed`, receipts.map(row => [row.sessionId, row.assignmentId]));
  return async () => {
    assert.deepEqual(deliveries(await messages(owner)).map(row => row.id), deliveries(settled).map(row => row.id));
    assert.equal((await client.session.inbox.list({ sessionID: owner })).length, 0);
  };
}

async function refusals({ client, project, control, owner, selected, rpc, log, messages, reload }) {
  const routes = await rpc('resolveWorkers', { ownerID: owner, ...workerPlan });
  assert.ok(routes.ok);
  const before = async () => [(await log()).filter(line => line === 'session/prompt').length, control.fixtureCalls(), control.actions.length];
  const baseline = await before();
  const child = await client.session.create({ location: { directory: project }, title: 'Explicit child allow', agent: 'build',
    model: { providerID: 'devin', id: selected.modelID }, permissions,
    metadata: { openchamber: { kind: 'operator-child', devinWorker: true, parentID: owner } } });
  const { bindingID, revision, modelID, id } = routes.workers[0];
  const pending = await control.submit(owner, resolve);
  assert.ok(pending.ok);
  async function expectRefused(plan) {
    for (const row of plan.workers) {
      const refused = await control.submit(owner, dispatch(row));
      assert.equal(refused.promptDispatched, false);
      assert.equal(refused.resultDelivery.status, 'not-scheduled');
      const sessionID = refused.sessionId;
      const created = await client.session.get({ sessionID });
      assert.equal(created.model.providerID, 'devin');
      assert.equal(created.model.id, modelID);
      assert.ok(!(await messages(sessionID)).some(item => item.type === 'user'));
      assert.ok((await client.session.inbox.list({ sessionID })).every(item => item.type === 'synthetic'));
    }
    assert.deepEqual(await before(), baseline);
  }
  await client.session.update({ sessionID: owner, permissions: [denial] });
  const denied = await control.submit(owner, resolve);
  assert.equal(denied.reason, 'denied');
  assert.equal(denied.ok, false);
  await assert.rejects(rpc('selected', { sessionID: child.id }), error => error.type === 'rpc.internal');
  await assert.rejects(rpc('bindWorker', { ownerID: owner, sessionID: child.id, messageID: 'msg_denied', agent: 'build',
    workerID: id, modelID, revision, bindingID }), error => error.type === 'rpc.internal');
  assert.deepEqual(await messages(child.id), []);
  await expectRefused(pending);
  await client.session.update({ sessionID: owner, permissions });
  const queued = await control.submit(owner, resolve);
  assert.ok(queued.ok);
  const next = await reload();
  assert.notEqual(next.revision, revision);
  assert.ok(next.choices.some(row => row.modelID === modelID));
  await expectRefused(queued);
}

export async function scheduledDefault({ origin, headers, project, home }) {
  const client = OpenCode.make({ baseUrl: origin.origin, headers });
  const fallback = (await client.model.default({ location: { directory: project } })).data;
  assert.equal(fallback.providerID, 'fixture');
  await checkScheduled(client, project, home, 'build', { providerID: 'fixture', id: 'lead', variant: 'default' });
  const preferred = { providerID: 'scheduled', id: 'review', variant: 'deep' };
  await checkScheduled(client, project, home, 'reviewer', preferred);
  if (process.argv.includes('--scheduled-only')) await checkScheduled(client, project, home, undefined, preferred);
}

async function checkScheduled(client, project, home, agent, expected) {
  const session = await client.session.create({ location: { directory: project }, title: 'Scheduled default', agent, permissions });
  assert.ok(!session.model);
  const sessionID = session.id;
  const saved = process.env.OPENCHAMBER_DATA_DIR;
  process.env.OPENCHAMBER_DATA_DIR = join(home, 'oc');
  try {
    const { startScheduledGoal } = await import('../../server/lib/scheduled-tasks/goal.ts');
    let persisted;
    const verify = await startScheduledGoal(client, {
      sessionID, directory: project, objective: 'Verify the ordinary scheduled default',
      persistSessionGoal: async (id, directory, goal) => {
        assert.equal(id, sessionID);
        assert.equal(directory, project);
        assert.equal(goal.status, 'active');
        const current = await client.session.get({ sessionID });
        assert.equal(current.agent, agent ?? 'reviewer');
        assert.deepEqual(current.model, expected);
        persisted = goal.id;
      },
    }, {});
    assert.ok(persisted);
    await verify();
    const selected = await client.session.get({ sessionID });
    assert.equal(selected.agent, agent ?? 'reviewer');
    assert.deepEqual(selected.model, expected);
    console.log(`Scheduled Goal verified ${agent ?? 'default agent'} -> ${selected.agent}: ${expected.providerID}/${expected.id} ${expected.variant}`);
  } finally {
    if (saved === undefined) delete process.env.OPENCHAMBER_DATA_DIR;
    else process.env.OPENCHAMBER_DATA_DIR = saved;
  }
}

export async function ordinaryProvider(project, request) {
  const model = { providerID: 'fixture', id: 'lead' };
  const session = await request('/api/session', { location: { directory: project }, title: 'Ordinary provider', agent: 'build', model, permissions });
  const route = `/api/session/${session.data.id}`;
  await request(`${route}/prompt`, { text: 'ordinary-provider-check' });
  await until('ordinary provider reply with Devin disabled', async () => {
    const { data } = await request(`${route}/message`);
    if (data[0]?.error) throw Error(data[0].error.message);
    return data[0]?.type === 'idle' && data.some(item => item.type === 'assistant' && item.model.providerID === 'fixture'
      && item.content.some(part => part.text === 'Ordinary reply'));
  });
}

export async function workers({ project, home, request, origin, headers, control }) {
  const client = OpenCode.make({ baseUrl: origin.origin, headers, fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) });
  const rpc = async (method, input = {}) => (await client.rpc.call({ rpcID: 'openchamber.devin', method, input: { version: 1, ...input } },
    { signal: AbortSignal.timeout(10000) })).output;
  const log = async () => (await readFile(join(home, 'calls.txt'), 'utf8')).trim().split('\n');
  const messages = async id => {
    const page = (await request(`/api/session/${id}/message`)).data;
    if (page[0]?.error) throw Error(`${id}: ${page[0].error.message}`);
    return page;
  };
  const catalog = () => until('worker catalog', async () => {
    const models = (await request('/api/model')).data;
    return models.some(item => item.providerID === 'devin') && rpc('picker');
  });
  const { choices } = await catalog();
  const { modelID, label } = choices.find(row => row.label === 'Gemini 4 Neon XHigh');
  const fixture = choices.find(row => row.label === 'Fixture XHigh');
  const scenario = name => writeFile(join(home, 'fixture-scenario'), name);
  await scenario('workers');
  let changed = false;
  const reload = async () => {
    changed = !changed;
    await scenario(changed ? 'workers-changed' : 'workers');
    await client.debug.location.evict({ location: { directory: project } });
    return catalog();
  };
  const checks = [];
  for (const model of [{ providerID: 'devin', id: fixture.modelID }, { providerID: 'fixture', id: 'lead' }]) {
    const lead = await client.session.create({ location: { directory: project }, title: 'Fixture Lead', agent: 'build', model, permissions,
      metadata: { openchamber: { lead: { at: Date.now() } } } });
    assert.equal(lead.model.providerID, model.providerID);
    assert.equal(lead.model.id, model.id);
    const context = { client, control, request, owner: lead.id, selected: { modelID, label }, rpc, log, messages, project, reload };
    checks.push(await positive(context));
    await refusals(context);
    for (const check of checks) await check();
  }
}
