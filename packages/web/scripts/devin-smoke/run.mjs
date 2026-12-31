import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createManagedConfigRuntime } from '../../server/lib/opencode/managed-config-file.ts';
import { bundledOpenCodeServerLaunch } from '../../server/lib/opencode/bundled-opencode-server.ts';
import { startControl } from './control.mjs';
import { displayChecks } from './picker.mjs';
import { ordinaryProvider, scheduledDefault, workers } from './workers.mjs';
import { fusionLabel } from './options.mjs';
import { turns, regressions, refusals } from './turns.mjs';

const desktop = process.argv.includes('--electron');
const electron = createRequire(new URL('../../../electron/package.json', import.meta.url));
const node = desktop ? electron('electron') : Bun.which('node');
const entry = fileURLToPath(new URL(desktop ? '../../../electron/resources/opencode-server/serve.mjs' : '../../build/opencode-server/serve.mjs', import.meta.url));
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'oc-devin-smoke-')));
const cli = path.join(root, process.platform === 'win32' ? 'fixture.exe' : 'fixture');

async function smoke(mode) {
  const home = path.join(root, mode);
  const project = path.join(home, 'project');
  await fs.mkdir(project, { recursive: true });
  const scenario = { pins: 'representative-low', queue: 'representative-queue' };
  await fs.writeFile(path.join(home, 'fixture-scenario'), scenario[mode] ?? 'literal');
  if (mode === 'pins') await fs.writeFile(path.join(home, 'low-catalog'), '');
  const env = {
    PATH: path.dirname(node), SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    OPENCHAMBER_DATA_DIR: path.join(home, 'oc'), OPENCODE_PASSWORD: randomUUID(),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCHAMBER_DEVIN: mode === 'off' ? '0' : '1', OPENCHAMBER_DEVIN_CLI: cli, OPENCHAMBER_ENTERPRISE_MODE: mode === 'blocked' ? '1' : '0',
  };
  const control = await startControl(env.OPENCHAMBER_DATA_DIR, project);
  if (['workers', 'pools', 'off', 'pins', 'operator', 'queue'].includes(mode)) {
    if (mode === 'workers' || mode === 'operator') {
      env.OPENCODE_CONFIG = path.join(home, 'operator.json');
      await fs.writeFile(env.OPENCODE_CONFIG, '{}');
    }
    const fixture = { package: '@opencode/ai/providers/openai-compatible', name: 'Fixture',
      settings: { baseURL: control.baseURL, apiKey: 'unused' },
      models: { lead: { modelID: 'lead', name: 'Fixture Lead', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 200000, output: 4000 } } } };
    const plugins = mode === 'pins' ? [await (await import('./race.mjs')).barrier(home)] : [];
    const model = mode === 'off' ? 'fixture/lead' : undefined;
    const scheduled = { ...fixture, models: { review: { ...fixture.models.lead, variants: [{ id: 'deep' }] } } };
    const agents = model ? { reviewer: { mode: 'primary', model: { providerID: 'scheduled', model: 'review', variant: 'deep' } } } : undefined;
    const defaultAgent = process.argv.includes('--scheduled-only') ? 'reviewer' : undefined;
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugins, model, agents, default_agent: defaultAgent, providers: { fixture, ...(model && { scheduled }) }, permissions: [
      ...(mode === 'operator' ? [{ action: 'openchamber_report', resource: '*', effect: 'deny' }] : []),
      { action: 'provider.use', resource: 'devin', effect: 'allow' },
      { action: 'openchamber', resource: '*', effect: 'allow' },
    ] });
  }
  const denials = [];
  const runtime = createManagedConfigRuntime({
    readPluginDenials: () => [...denials],
    env, path, fsPromises: fs, instanceDir: env.OPENCHAMBER_DATA_DIR, readSettings: () => ({}), bundledServerEntry: () => entry,
    agentToolRuntime: control.agentToolRuntime,
  });
  try {
    await exercise({ runtime, control, env, project, home, mode, denials });
    if (mode === 'pins') await exercise({ runtime, control, env, project, home, mode: 'restart', denials });
    if (mode === 'queue') await exercise({ runtime, control, env, project, home, mode: 'queue-restart', denials });
  } finally {
    await runtime.close();
    await control.close();
  }
  console.log(`Managed Devin ${mode} passed`);
}

async function exercise({ runtime, control, env, project, home, mode, denials }) {
  const launch = desktop
    ? { binary: node, args: [entry], env: { ELECTRON_RUN_AS_NODE: '1' } }
    : bundledOpenCodeServerLaunch(entry, () => node);
  const child = spawn(launch.binary, [...launch.args, 'serve', '--stdio', '--port', '0'], {
    cwd: project, env: { ...env, ...launch.env, ...await runtime.buildManagedChildEnv() }, windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 420000,
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([once(lines, 'line'), exit.then(() => { throw Error('Child stopped before readiness'); })]);
    const origin = new URL(JSON.parse(line).url);
    assert.equal(origin.hostname, '127.0.0.1');
    const headers = { 'x-opencode-directory': encodeURIComponent(project), Authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString('base64')}` };
    control.connect(origin, headers);
    const display = displayChecks(origin, headers, project, home);
    const request = async (route, body) => {
      const response = await fetch(new URL(route, origin), {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(20000),
      }).catch(error => { throw Error(`${route}: ${error.name}`); });
      assert.ok(response.ok, `${route}: ${response.status}`);
      const text = await response.text();
      return text && JSON.parse(text);
    };
    assert.equal((await request('/api/info')).version, '2.6.7');
    const deadline = Date.now() + 60000;
    const models = async () => (await request('/api/model')).data.filter(model => model.providerID === 'devin');
    const registered = async () => (await request('/api/plugin')).data.some(plugin => plugin.id === 'openchamber.devin');
    const context = { project, home, request, origin, headers, control };
    if (mode === 'queue' || mode === 'queue-restart') return await (await import('./queue.mjs')).queue(context, mode === 'queue-restart');
    if (mode === 'restart') return await (await import('./race.mjs')).restart(context);
    if (mode === 'pins') return await (await import('./pins.mjs')).pins(context);
    if (mode === 'operator') return await (await import('./pins.mjs')).operator(context);
    if (mode === 'workers') return await workers(context);
    if (mode === 'pools') return await (await import('./pools.mjs')).pools(context);
    if (mode !== 'allowed') {
      while (!Object.keys((await request('/api/agent')).data).length) {
        if (Date.now() > deadline) throw Error('No managed agents available');
        await delay(200);
      }
      assert.deepEqual(await models(), []);
      assert.ok(!await registered());
      await display.denied();
      if (mode === 'off') {
        await ordinaryProvider(project, request);
        await scheduledDefault(context);
        if (process.argv.includes('--pools-only')) await (await import('./pools.mjs')).ordinaryPool(context);
      }
      await assert.rejects(fs.access(path.join(home, 'calls.txt')), { code: 'ENOENT' });
      return;
    }
    do {
      const found = await models();
      if (found.length) {
        assert.deepEqual(found.map(model => model.name).sort(), ['Fixture XHigh', fusionLabel, 'Gemini 4 Neon High', 'Gemini 4 Neon XHigh']);
        await display.catalog(found);
        const fixture = found.find(model => model.name === 'Fixture XHigh');
        const neon = found.find(model => model.name === 'Gemini 4 Neon XHigh');
        const calls = await fs.readFile(path.join(home, 'calls.txt'), 'utf8');
        assert.ok(calls.includes('models list --format json'));
        assert.ok(!calls.includes('acp'));
        for (const scenario of ['literal', 'split']) {
          await turns(request, project, home, fixture, control, scenario, display);
        }
        await turns(request, project, home, neon, control, 'representative', display);
        const deniedSession = await request('/api/session', {
          location: { directory: project }, title: 'Denied Devin selection', agent: 'build', model: { providerID: 'devin', id: neon.id },
          permissions: [{ action: 'provider.use', resource: 'devin', effect: 'deny' }],
        });
        const deniedID = deniedSession.data?.id ?? deniedSession.id;
        assert.ok(deniedID);
        await display.sessionDenied(deniedID);
        await refusals(request, project, home, fixture, neon);
        env.OPENCHAMBER_ENTERPRISE_MODE = '1';
        await runtime.refreshManagedConfigFile();
        const removal = Date.now() + 15000;
        do {
          if (!(await models()).length && !await registered()) {
            await display.denied();
            env.OPENCHAMBER_ENTERPRISE_MODE = '0';
            await runtime.refreshManagedConfigFile();
            const restored = Date.now() + 15000;
            do {
              if ((await models()).some(item => item.id === fixture.id) && await registered()) {
                await display.catalog(await models());
                await regressions(request, project, home, fixture, control);
                denials.push({ action: 'provider.use', resource: 'devin', effect: 'deny' });
                await runtime.refreshManagedConfigFile();
                const blocked = Date.now() + 30000;
                while ((await models()).length || !await registered()) {
                  if (Date.now() >= blocked) throw Error('Expected provider.use to remove Devin without unloading its plugin');
                  await delay(200);
                }
                await display.denied(true);
                console.log('Managed Devin display, history and provider policy passed');
                return;
              }
              await delay(200);
            } while (Date.now() < restored);
            throw Error('Devin did not return after policy refresh');
          }
          await delay(200);
        } while (Date.now() < removal);
        throw Error('Devin remained visible after managed policy refresh');
      }
      await delay(200);
    } while (Date.now() < deadline);
    throw Error('Devin model did not appear in managed OpenCode');
  } finally {
    child.stdin.end();
    const [status] = await exit;
    assert.equal(status, 0, 'OpenCode failed to shut down');
  }
}

try {
  const result = await Bun.build({ entrypoints: [fileURLToPath(new URL('./cli.mjs', import.meta.url))], compile: { outfile: cli } });
  assert.ok(result.success);
  if (process.argv.includes('--queue-only')) {
    await smoke('queue');
  } else if (process.argv.includes('--scheduled-only')) {
    await smoke('off');
  } else if (process.argv.includes('--pins-only')) {
    await smoke('pins');
    await smoke('operator');
  } else if (process.argv.includes('--pools-only')) {
    await smoke('off');
    await smoke('pools');
  } else if (!process.argv.includes('--workers-only')) {
    if (!process.argv.includes('--turn-only')) {
      await smoke('off');
      await smoke('blocked');
      await smoke('pins');
      await smoke('operator');
    }
    await smoke('allowed');
  }
  if (!['--queue-only', '--scheduled-only', '--turn-only', '--pools-only', '--pins-only'].some(flag => process.argv.includes(flag))) await smoke('workers');
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
}
