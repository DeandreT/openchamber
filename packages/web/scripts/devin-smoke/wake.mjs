import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { guardEnv, openCodeArmed, createGuardReader } from '../../../../scripts/verify/guard.mjs';
import { phrase } from './lead.mjs';
import { inspect, requirePublished } from './wake-history.mjs';
import { submission } from './submission.mjs';
import { devinEntry } from './queue.mjs';

const web = fileURLToPath(new URL('../../', import.meta.url));
const desktop = process.argv.includes('--electron');
const empty = process.argv.includes('--empty');
const double = process.argv.includes('--double');
const native = process.argv.includes('--native');
const early = process.argv.includes('--early');
assert.ok(!early || !empty, 'Early reports require workers');
const executable = desktop ? (await import('node:module')).createRequire(new URL('../../../electron/package.json', import.meta.url))('electron') : Bun.which('node');
const home = await realpath(await mkdtemp(join(tmpdir(), 'oc-wake-')));
const project = join(home, 'project');
const data = join(home, 'oc');
const cli = join(home, process.platform === 'win32' ? 'fixture.exe' : 'fixture');
const guard = join(home, 'guard.log');
const hosted = createGuardReader(guard);
const permissions = ['provider.use', 'subagent', 'openchamber'].map(action => ({ action, resource: '*', effect: 'allow' }));
const env = {
  PATH: [dirname(Bun.which('node')), dirname(process.execPath), process.env.SystemRoot && join(process.env.SystemRoot, 'System32')].filter(Boolean).join(delimiter),
  SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: home, TEMP: home, TMP: home,
  XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
  OPENCHAMBER_DATA_DIR: data, OPENCHAMBER_RELAY_HOST: 'off', OPENCHAMBER_SKIP_ONBOARDING: '1',
  OPENCHAMBER_DEVIN: '1', OPENCHAMBER_DEVIN_CLI: cli, OPENCHAMBER_ENTERPRISE_MODE: '0',
  OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR: desktop ? join(web, '..', 'electron', 'resources', 'opencode-server') : join(web, 'build', 'opencode-server'),
  OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions }), BUN_INSTALL_CACHE_DIR: join(home, 'cache'), ...guardEnv(guard),
};
if (desktop) env.ELECTRON_RUN_AS_NODE = '1';
const calls = async () => (await readFile(join(home, 'calls.txt'), 'utf8').catch(() => '')).trim().split('\n');
async function until(label, read, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error(`Timeout: ${label}`);
}

async function lifetime(run) {
  const since = Date.now();
  const child = spawn(executable, [join(import.meta.dir, 'wake-host.mjs')], {
    cwd: web, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const exit = once(child, 'exit');
  let port, managed, offline = false;
  for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', line => {
    if (line === 'wake-transport-offline') offline = true;
    if (line.includes('[watch]')) console.log('Watch retry');
    if (/^wake-port:\d+$/.test(line)) port = Number(line.slice(10));
    if (/^managed-port:\d+$/.test(line)) managed = Number(line.slice(13));
  });
  try {
    await until('Web startup', () => {
      assert.equal(child.exitCode, null, 'Web host exited');
      return port && openCodeArmed(guard, since);
    }, 60000);
    const request = async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(project) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000), redirect: 'error',
      });
      assert.ok(response.ok, `${route}: ${response.status}`);
      const text = await response.text();
      return text && JSON.parse(text);
    };
    await until('managed OpenCode', async () => (await request('/api/info').catch(() => null))?.version === '2.6.7');
    await until('managed port', () => managed);
    console.log('Cold Web and managed 2.6.7 ready', port, managed);
    return await run(request, () => offline);
  } finally {
    if (child.exitCode === null) child.stdin.end('stop\n');
    const timer = setTimeout(() => child.kill(), 30000);
    const [code, signal] = await exit;
    clearTimeout(timer);
    for (const p of [port, managed].filter(Boolean)) {
      const alive = await fetch(`http://127.0.0.1:${p}/health`, { redirect: 'manual', signal: AbortSignal.timeout(2000) }).catch(() => null);
      assert.ok(!alive, 'Previous process is still serving');
    }
    assert.equal(code, 0, `Web host shutdown (${signal ?? 'exit'})`);
    assert.equal(hosted().length, 0);
  }
}

async function start(request, offline) {
  const models = await until('Devin catalog', async () => {
    const list = (await request('/api/model')).data.filter(m => m.providerID === 'devin');
    return list.length && list;
  });
  const model = { providerID: 'devin', id: models.find(m => m.name === 'Fixture XHigh').id };
  const { data: lead } = await request('/api/session', { location: { directory: project }, title: 'Wake fixture', agent: 'build', model, permissions,
    metadata: { openchamber: { lead: { at: Date.now() } } } });
  const route = `/api/session/${lead.id}`;
  const prompt = await submission(request, route, empty ? 'No workers' : phrase);
  await request(`${route}/prompt`, prompt);
  console.log('Lead', lead.id, prompt.id);
  await until('Lead worker plan', async () => (await calls()).includes('wake:plan'));
  const entry = devinEntry(project, 'wake-follow-up', prompt.metadata.openchamberDevin);
  const queue = `/api/message-queue/sessions/${lead.id}`;
  const result = await request(`${queue}/items`, entry);
  assert.equal(result.status, 'queued');
  console.log('queued', result.itemId);
  const queued = [{ entry, itemId: result.itemId, receipt: `${queue}/enqueues/${entry.clientKey}` }];
  if (double) {
    const next = devinEntry(project, 'second-follow-up', prompt.metadata.openchamberDevin);
    const item = await request(`${queue}/items`, next);
    assert.equal(item.status, 'queued');
    queued.push({ entry: next, itemId: item.itemId, receipt: `${queue}/enqueues/${next.clientKey}` });
  }
  const saved = JSON.parse(await readFile(join(data, 'message-queue.json'), 'utf8')).sessions[lead.id];
  assert.equal(saved.items.length, queued.length);
  for (const [index, item] of saved.items.entries()) {
    const pending = queued[index];
    assert.equal(item.id, pending.itemId);
    assert.deepEqual(item.sendConfig, pending.entry.item.sendConfig);
    assert.equal(item.pin.sessionID, lead.id);
    assert.equal(item.pin.directory.replaceAll('\\', '/'), project.replaceAll('\\', '/'));
    assert.equal(item.pin.state.leadMark, lead.metadata.openchamber.lead.at);
    assert.match(item.pin.messageID, /^msg_/);
    pending.messageID = item.pin.messageID;
  }
  const base = { home, lead, route, calls, prompt, queued, empty, native, ...queued[0] };
  await writeFile(join(home, 'dispatch'), '');
  if (empty) return base;
  await until('both assignments', async () => (await calls()).includes('wake:dispatched'));
  await until('both child tools', async () => (await calls()).filter(line => line === 'wake:ok:projects.list').length === 2);
  const idle = () => until('Lead idle', async () => (await request(`${route}/message`)).data[0]?.outcome === 'succeeded');
  if (!early) await idle();
  await writeFile(join(home, 'worker-one'), '');
  const watch = `/api/openchamber/sessions/${lead.id}/watch`;
  const first = JSON.parse(await readFile(join(home, 'assignment-one'), 'utf8'));
  await until('first child idle and pending Watch report', async () => {
    const { events } = await request(watch);
    return events.length === 1 && events[0].sessionId === first.id && !events[0].batchId
      && (await request(`/api/session/${first.id}/message`)).data[0]?.outcome === 'succeeded';
  });
  assert.equal((await calls()).filter(line => line === 'session/prompt').length, 3);
  console.log('First child idle, Watch report pending');
  assert.equal((await request(`${queue}/enqueues/${entry.clientKey}`)).status, 'queued');
  await writeFile(join(home, 'worker-two'), '');
  await until('second Watch report', async () => (await request(watch)).events.length === 2);
  console.log('second Watch report');
  if (early) {
    const { Database } = await import('bun:sqlite');
    const db = new Database(join(data, 'openchamber.sqlite'), { readonly: true });
    try {
      const check = db.query(`SELECT json_extract(payload,'$.earlyPending') AS retry, due,
        (SELECT count(*) FROM watch_events WHERE owner=?1 AND pending=1) AS pending,
        (SELECT count(*) FROM watch_deliveries WHERE owner=?1) AS deliveries
        FROM watch_subscriptions WHERE owner=?1 AND id='lead-default'`);
      await until('durable early flush', () => {
        const row = check.get(lead.id);
        assert.equal(row.deliveries, 0, 'Watch dispatched before the original Lead completed');
        assert.equal(row.pending, 2);
        return row.retry === 1 && row.due !== null;
      });
      await until('incomplete Lead pin during early flush', () => readFile(join(home, 'pin-pending'), 'utf8').catch(() => false), 15000);
      const { events } = await request(watch);
      assert.equal(events.length, 2);
      for (const event of events) {
        assert.ok(!event.batchId && event.state === 'done');
        assert.equal((await request(`/api/session/${event.sessionId}/message`)).data[0].outcome, 'succeeded');
      }
      assert.ok(!(await request(`${route}/message`)).data.some(row => row.type === 'idle'));
      assert.equal((await request(base.receipt)).status, 'queued');
      assert.equal(await readFile(join(home, 'wire.jsonl'), 'utf8').catch(error => error.code), 'ENOENT');
      console.log('Early flush pending with both children idle and original Lead still running');
    } finally {
      db.close();
      await writeFile(join(home, 'finish-lead'), '');
    }
    await idle();
  }
  const receipt = `${queue}/enqueues/${entry.clientKey}`;
  const state = { ...base, watch, neon: models.find(m => m.name === 'Gemini 4 Neon XHigh') };
  await until('transport barrier', async () => {
    assert.equal((await calls()).filter(line => line === 'session/prompt').length, 3);
    return offline();
  });
  const { events } = await request(watch);
  assert.ok(events[0].batchId && events.every(e => e.state === 'done' && e.batchId === events[0].batchId));
  for (const event of events) {
    const page = (await request(`/api/session/${event.sessionId}/message`)).data;
    assert.equal(page[0].outcome, 'succeeded');
  }
  assert.equal((await request(receipt)).status, 'queued');
  assert.deepEqual((await request(`${route}/message`)).data.map(row => row.type), ['idle', 'assistant', 'user']);
  assert.match(events[0].batchId, /_ocw1$/);
  assert.equal(await readFile(join(home, 'wire.jsonl'), 'utf8').catch(error => error.code), 'ENOENT');
  console.log('Cold checkpoint before Watch POST', events[0].batchId);
  return { ...state, events };
}

async function resume(request, state) {
  const { route, queued } = state;
  const { receipt } = queued.at(-1);
  const final = double ? 'Second reply' : 'Queued reply';
  let completed;
  await until('grouped wake and terminal answer', async () => {
    const page = (await request(`${route}/message`)).data;
    if (page[0]?.outcome !== 'succeeded' || !page[1]?.content?.some(p => ['Direct answer', 'Both workers finished', 'Unexpected publication cancellation', 'Queued reply', 'Second reply'].includes(p.text))) return false;
    completed ??= Date.now();
    const status = (await request(receipt)).status;
    return (status === 'delivered' && page[1].content.some(p => p.text === final)) || Date.now() - completed > 20000;
  }, 65000);
  return inspect(request, state);
}

try {
  await mkdir(project);
  await mkdir(data);
  const id = `path_${Buffer.from(project).toString('base64url')}`;
  await writeFile(join(data, 'settings.json'), JSON.stringify({ homeDirectory: home, projects: [{ id, path: project, label: 'Wake fixture', addedAt: Date.now() }], activeProjectId: id, lastDirectory: project }));
  await writeFile(join(home, 'fixture-scenario'), 'wake');
  if (native) await writeFile(join(home, 'native-read'), '');
  if (early) await writeFile(join(home, 'early-workers'), '');
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, 'cli.mjs')], compile: { outfile: cli } });
  assert.ok(result.success);
  const barrier = join(home, 'offline-watch');
  if (!empty) await writeFile(barrier, '');
  const { state, snapshot } = await lifetime(async (request, offline) => {
    const state = await start(request, offline);
    return { state, snapshot: empty ? await resume(request, state) : undefined };
  });
  if (!empty) await rm(barrier);
  const completed = snapshot ?? await lifetime(request => resume(request, state));
  const prompts = (await calls()).filter(line => line === 'session/prompt').length;
  for (let pass = 0; pass < 2; pass++) await lifetime(async request => {
    await until('restored session', async () => (await request(state.route)).data.id === state.lead.id);
    await delay(4000);
    const restored = await inspect(request, state);
    assert.deepEqual(restored, completed);
    assert.equal((await calls()).filter(line => line === 'session/prompt').length, prompts);
  });
  requirePublished(completed, state);
} finally {
  console.log(await readFile(join(home, 'wire.jsonl'), 'utf8').catch(() => 'No recorded POST'));
  console.log((await calls()).filter(line => line.startsWith('wake:') || line.startsWith('session/')).join(' '));
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
