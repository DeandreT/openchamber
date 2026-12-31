import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { createGlobalMessageStreamHub } from '../../server/lib/event-stream/global-hub.ts';
import { createOpenCodeSessionMetadata, createSessionMetadataStore } from '../../server/lib/openchamber-sessions/session-metadata-store.ts';
import { createPoolRuntime } from '../../server/lib/pools/runtime.ts';
import { createWorkflowAgentSessions } from '../../server/lib/workflows/agent-session.ts';
import { ownerPrompt } from './pool-provider.mjs';

const ordinary = 'fixture/lead';
const restriction = { action: 'write', resource: 'restricted/*', effect: 'deny' };
const role = (name, model) => ({ name, model, target: { kind: 'local' } });
const task = (key, worker, role, dependsOn = []) => ({ key, worker, role, dependsOn, brief: 'Local provider check' });

async function until(label, check) {
  const deadline = Date.now() + 90000;
  do {
    const result = await check();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw Error(`Timed out waiting for ${label}`);
}

function scheduler({ home, project, origin, headers, control }, client) {
  const dataDir = join(home, 'oc');
  const connection = { buildOpenCodeUrl: route => new URL(route, origin).href, getOpenCodeAuthHeaders: () => headers };
  const globalEventHub = createGlobalMessageStreamHub(connection);
  const metadata = createSessionMetadataStore({ dataDir, openCode: createOpenCodeSessionMetadata(connection) });
  let restartOnReceipt = false;
  let recovering;
  let inboxChecked = false;
  const local = createWorkflowAgentSessions({ ...connection, globalEventHub, pollMs: 250, updateSessionMetadata: metadata.updateSessionMetadata,
    async fetchImpl(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, origin.origin);
      const response = await fetch(input, { ...init, redirect: 'error' });
      if (response.ok && restartOnReceipt && url.pathname.endsWith('/prompt')) {
        restartOnReceipt = false;
        recovering = url.pathname.slice(0, -'/prompt'.length);
        restart();
      } else if (response.ok && recovering && url.pathname === `${recovering}/inbox`) {
        inboxChecked = true;
      }
      return response;
    },
  });
  const readCaller = sessionID => client.session.get({ sessionID });
  const open = () => createPoolRuntime({ dataDir, local, postSynthetic: local.postSynthetic, enabled: async () => true,
    machines: () => null, events: globalEventHub, changed: () => {},
    async ownerDirectory(id) {
      const session = await readCaller(id);
      assert.ok(!session.parentID && session.metadata?.openchamber?.kind !== 'workflow-agent');
      assert.equal(session.location.directory, project);
      return project;
    },
  });
  let runtime = open();
  control.usePools({ readCaller, executeAction: (...args) => runtime.executeAction(...args) });
  globalEventHub.start();
  function restart() {
    runtime.shutdown();
    runtime = open();
    runtime.wake();
  }
  return {
    restart,
    loseNextReceipt() { restartOnReceipt = true; },
    recovered(id) { return inboxChecked && recovering === `/api/session/${id}`; },
    stop() {
      runtime.shutdown();
      local.stop();
      globalEventHub.stop();
    },
  };
}

async function team({ project, request, control }, client, selected, transition = false) {
  const model = selected && `devin/${selected.modelID}`;
  const permissions = ['provider.use', 'subagent', 'openchamber'].map(action => ({ action, resource: '*', effect: 'allow' }));
  const owner = await client.session.create({ location: { directory: project }, agent: 'build', title: 'Local Squad owner',
    model: { providerID: 'fixture', id: 'lead' }, permissions: [...permissions, restriction] });
  const messages = async id => (await request(`/api/session/${id}/message`)).data;
  let squadId;
  const status = () => control.submit(owner.id, { action: 'squad.status', parameters: { squadId } });
  const send = async (action, squad = {}) => {
    const start = control.actions.length;
    const text = ownerPrompt({ action, parameters: { squadId, squad } });
    const sent = await client.session.prompt({ sessionID: owner.id, text });
    return until(action, async () => {
      const rows = await messages(owner.id);
      if (rows[0]?.error) throw Error(rows[0].error.message);
      if (rows[0]?.type !== 'idle' || !rows.some(row => row.id === sent.id)) return;
      const calls = control.actions.slice(start).filter(row => row.caller === owner.id && row.action === action);
      assert.equal(calls.length, 1, `Expected one ${action} from the managed owner`);
      return calls[0].result;
    });
  };
  const tasks = [task('plain', 'local', 'execute'), task('repeat', 'local', 'execute', ['plain'])];
  if (transition) tasks.push({ ...task('gate', 'approval', 'execute'), requireAcceptance: true }, task('pending', 'approval', 'execute', ['gate']));
  if (model) tasks.push(task('first', 'neon', 'native'), task('second', 'neon', 'native', ['first']));
  const created = await send('squad.create', { goal: 'Local Squad smoke', limit: 2, tasks,
    approvedModels: model ? [ordinary, model] : [ordinary],
    roles: [role('execute', ordinary), ...(model ? [role('native', model)] : [])],
  });
  squadId = created.squadId;
  assert.match(squadId, /^squad_/);
  const wait = (key, state = 'done') => until(`${key} ${state}`, async () => {
    const row = (await status()).tasks.find(item => item.key === key);
    if (row?.state === 'blocked' && state !== 'blocked') throw Error(`${key}: ${row.question}`);
    return row?.state === state && row;
  });
  const verify = async (keys, expected) => {
    const done = await Promise.all(keys.map(key => wait(key)));
    const sessionID = done[0].sessionId;
    const child = await client.session.get({ sessionID });
    assert.equal(child.metadata.openchamber.parentID, owner.id);
    assert.equal(child.metadata.openchamber.kind, 'workflow-agent');
    assert.equal(`${child.model.providerID}/${child.model.id}`, expected);
    const users = (await messages(sessionID)).filter(row => row.type === 'user');
    assert.equal(new Set(users.map(row => row.id)).size, keys.length);
    assert.equal(users.length, keys.length);
    assert.equal(control.actions.filter(row => row.caller === sessionID && row.action === 'report.send').length, keys.length);
    for (const row of done) {
      assert.equal(row.sessionId, sessionID);
      assert.ok(row.accepted && row.outcome === 'pass');
      assert.equal(row.model, expected);
      assert.equal(row.summary, `Checked ${row.key}`);
      const user = users.find(item => item.text.includes(`Task ${row.key}:`));
      assert.ok(user);
      if (expected === ordinary) continue;
      assert.deepEqual(row.confirmed, selected);
      const input = { version: 1, sessionID, messageID: user.id };
      const receipt = await client.rpc.call({ rpcID: 'openchamber.devin', method: 'confirmed', input });
      assert.deepEqual(receipt.output.confirmed, selected);
    }
    return child;
  };
  const child = await verify(['plain', 'repeat'], ordinary);
  if (model) await assert.rejects(client.session.fork({ sessionID: child.id }));
  else if (!transition) {
    const parentHistory = await messages(child.id);
    const reports = () => control.actions.filter(row => row.action === 'report.send').length;
    const before = reports();
    const fork = await client.session.fork({ sessionID: child.id });
    assert.notEqual(fork.id, child.id);
    assert.equal(fork.fork.sessionID, child.id);
    assert.ok(child.metadata.openchamber.poolId);
    assert.equal(fork.metadata.openchamber.poolId, child.metadata.openchamber.poolId);
    const sent = await client.session.prompt({ sessionID: fork.id, text: 'Explain your result' });
    await until('ordinary fork reply', async () => {
      const rows = await messages(fork.id);
      const index = rows.findIndex(row => row.id === sent.id && row.type === 'user');
      if (index < 1 || rows[0].type !== 'idle') return false;
      assert.ok(!rows[0].error, rows[0].error?.message);
      return rows.slice(0, index).some(row => row.type === 'assistant' && row.content.some(part => part.text === 'Squad result received'));
    });
    assert.equal(reports(), before);
    assert.deepEqual(await messages(child.id), parentHistory);
    console.log('Completed ordinary worker fork answered without another report or parent message');
  }
  return { model, messages, send, status, verify, wait };
}

async function mixed(context, client, runtime) {
  const { home, request } = context;
  await writeFile(join(home, 'fixture-scenario'), 'representative-pool');
  await until('Squad catalog', async () => (await request('/api/model')).data.some(row => row.providerID === 'devin'));
  const picker = await client.rpc.call({ rpcID: 'openchamber.devin', method: 'picker', input: { version: 1 } });
  const { modelID, label } = picker.output.choices.find(choice => choice.label === 'Gemini 4 Neon XHigh');
  const log = async () => (await readFile(join(home, 'calls.txt'), 'utf8')).trim().split('\n');
  const prompts = async () => (await log()).filter(line => line === 'session/prompt').length;
  const prior = await team(context, client, undefined, true);
  await prior.wait('gate');
  const plain = await prior.verify(['plain', 'repeat'], ordinary);
  assert.ok(!plain.metadata.openchamber.poolModel);
  await prior.send('squad.configure', { approvedModels: [ordinary, `devin/${modelID}`] });
  await prior.send('squad.enqueue', { tasks: [task('next', 'local', 'execute')] });
  assert.match((await prior.wait('next', 'blocked')).question, /squad.answer/);
  await prior.send('squad.answer', { key: 'next', answer: 'Use a fresh session' });
  const replacement = await prior.verify(['next'], ordinary);
  assert.notEqual(replacement.id, plain.id);
  assert.equal(replacement.metadata.openchamber.poolModel, ordinary);
  assert.equal((await prior.messages(plain.id)).filter(row => row.type === 'user').length, 2);
  await prior.send('squad.stop');
  console.log('Adding Devin required a fresh guarded ordinary session');
  const { model, messages, send, status, verify, wait } = await team(context, client, { modelID, label });
  const neon = await verify(['first', 'second'], model);
  await assert.rejects(client.session.fork({ sessionID: neon.id }));
  console.log('Mixed ordinary and Devin worker forks refused');
  assert.ok(neon.permissions.some(rule => rule.action === restriction.action && rule.resource === restriction.resource && rule.effect === 'deny'));
  assert.equal(await prompts(), 2);
  await client.session.update({ sessionID: neon.id, permissions: [...neon.permissions, { action: 'write', resource: '*', effect: 'allow' }] });
  await send('squad.enqueue', { tasks: [task('restricted', 'neon', 'native')] });
  assert.match((await wait('restricted', 'blocked')).question, /permission restrictions/);
  assert.equal(await prompts(), 2);
  runtime.loseNextReceipt();
  await send('squad.enqueue', { tasks: [task('live', 'listener', 'native')] });
  const live = await until('active idle worker', async () => {
    const row = await wait('live', 'running');
    if (!row.sessionId) return;
    const page = await messages(row.sessionId);
    if (page[0]?.error) throw Error(page[0].error.message);
    return page[0]?.type === 'idle' && row.sessionId;
  });
  await until('inbox reconciliation after lost prompt receipt', () => runtime.recovered(live));
  assert.equal(await prompts(), 3);
  const notice = text => send('squad.message', { to: { task: 'live' }, text });
  assert.deepEqual((await notice('pool-wake')).recipients, ['listener']);
  await until('live ACP wake after scheduler restart', async () => {
    const page = await messages(live);
    if (page[0]?.error) throw Error(page[0].error.message);
    return page[0]?.type === 'idle' && page.some(row => row.type === 'assistant' && row.content.some(part => part.text === 'Received live notice'));
  });
  assert.equal(await prompts(), 4);
  await send('squad.message', { to: { task: 'second' }, text: 'pool-question' });
  const standby = (await status()).tasks.find(item => item.replyTo === 'second');
  assert.ok(standby);
  await until('read-only report', async () => {
    const row = (await status()).tasks.find(item => item.key === standby.key);
    if (row.state === 'blocked') throw Error(row.question);
    return row.reported || row.state === 'done';
  });
  const count = await prompts();
  assert.equal(count, 5);
  await send('squad.configure', { approvedModels: [ordinary], roles: [role('native', ordinary)] });
  assert.deepEqual((await status()).approvedModels, [ordinary]);
  assert.deepEqual((await notice('pool-revoked')).recipients, ['listener']);
  assert.equal((await wait('live', 'running')).sessionId, live);
  runtime.restart();
  const reply = await verify([standby.key], model);
  assert.notEqual(reply.id, neon.id);
  assert.ok(reply.permissions.some(rule => rule.action === '*' && rule.effect === 'deny'));
  assert.deepEqual(reply.permissions.filter(rule => rule.action === 'provider.use' && rule.effect === 'allow').map(rule => rule.resource), ['devin']);
  await wait('live', 'blocked');
  const history = await messages(live);
  assert.equal(history.filter(row => row.type === 'user').length, 1);
  assert.equal(history.filter(row => row.type === 'synthetic' && row.metadata?.kind === 'message').length, 1);
  assert.ok(!history.some(row => row.text?.includes('pool-revoked')));
  assert.deepEqual(await client.session.inbox.list({ sessionID: live }), []);
  assert.equal(await prompts(), count);
  const lines = await log();
  assert.deepEqual(lines.filter(line => line.startsWith('pool:')), ['pool:first', 'pool:second', 'pool:live', 'pool:wake', `pool:${standby.key}`]);
  assert.equal(lines.filter(line => line === 'readback:thought_level=xhigh').length, count);
  await send('squad.stop');
  console.log(`Mixed Squad confirmed ${label}, named reuse, inherited denial, restart, live and read-only replies. Revoked prompt count ${count} -> ${await prompts()}`);
}

async function exercise(context, enabled) {
  assert.equal(context.origin.hostname, '127.0.0.1');
  const client = OpenCode.make({ baseUrl: context.origin.origin, headers: context.headers,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) });
  const runtime = scheduler(context, client);
  try {
    if (enabled) await mixed(context, client, runtime);
    else await team(context, client);
  } finally {
    runtime.stop();
  }
}

export const pools = context => exercise(context, true);
export const ordinaryPool = context => exercise(context, false);
