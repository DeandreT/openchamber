import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { poolTurn } from './pool-provider.mjs';
import { wakeTurn, workerSession } from './wake-provider.mjs';
import { editedQueueText, listing, selectors } from './options.mjs';
import { dispatch, phrase, resolve } from './lead.mjs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const scenario = readFileSync(join(process.env.HOME, 'fixture-scenario'), 'utf8');
const record = value => appendFileSync(join(process.env.HOME, 'calls.txt'), `${value}\n`);
const command = process.argv.slice(2).join(' ');
record(command);
if (command === 'auth status') {
  console.log('Logged in\nEmail: fixture@example.invalid\nTeam ID: fixture-team');
} else if (command === 'models list --format json') {
  if (existsSync(join(process.env.HOME, 'low-catalog'))) listing.families[1].variants.push({ model_uid: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' });
  if (scenario === 'workers-changed') listing.families[0].variants[0].max_context_tokens++;
  console.log(JSON.stringify(listing));
} else if (command === 'acp --process-model in-process') {
  await run();
} else {
  process.exitCode = 1;
}

async function hostTool(server, input, sessionId, resumed) {
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const rpc = async (method, params, id) => {
    const response = await fetch(server.url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  if (scenario === 'wake') return wakeTurn(rpc, input, record, sessionId, resumed);
  const projects = { name: 'openchamber', arguments: { action: 'projects.list', parameters: {} } };
  if (scenario.startsWith('workers')) {
    let sequence = 0;
    const call = async (args, name = 'openchamber') => {
      const result = await rpc('tools/call', { name, arguments: args }, ++sequence);
      assert.ok(!result.isError);
      const payload = JSON.parse(result.content[0].text);
      assert.ok(payload.ok);
      return payload.data;
    };
    if (input === phrase) {
      const plan = await call(resolve);
      assert.equal(plan.workers.length, 2);
      writeFileSync(join(process.env.HOME, 'workers-started'), '1');
      for (const row of plan.workers) assert.ok((await call(dispatch(row))).promptDispatched);
      return 'Dispatched workers';
    }
    assert.match(input, /^worker-(one|two)$/);
    const project = (await call(projects.arguments)).projects.find(item => item.path === process.cwd());
    const summary = `${input} checked ${project.id}`;
    assert.ok((await rpc('tools/list', {}, 90)).tools.some(tool => tool.name === 'openchamber_report'));
    await call({ parameters: { state: 'done', summary } }, 'openchamber_report');
    return summary;
  }
  if (input === 'after-denial') {
    record('post-denial-attempt');
    const result = await rpc('tools/call', projects, 3).catch(() => undefined);
    assert.ok(!result || result.isError);
    record('post-denial-blocked');
    return;
  }
  const { tools } = await rpc('tools/list', {}, 1);
  if (input === 'mcp-decline' || input === 'feedback') {
    const read = tools.find(tool => tool.name === 'read');
    assert.ok(read);
    assert.ok(read.inputSchema.properties.path);
    const readCall = rpc('tools/call', { name: 'read', arguments: { path: 'approval.txt' } }, 2);
    if (input === 'mcp-decline') {
      const denied = await readCall.catch(() => undefined);
      assert.ok(!denied || denied.isError);
      return;
    }
    const corrected = await readCall;
    assert.equal(corrected.isError, true);
    assert.ok(corrected.content.some(part => part.text.includes('Use ./docs instead.')));
    record('correction-received');
    return 'Received correction';
  }
  assert.ok(tools.some(tool => tool.name === 'openchamber'));
  record('tool-offered');
  const result = await rpc('tools/call', projects, 2);
  assert.ok(!result.isError);
  const project = JSON.parse(result.content[0].text).data.projects.find(item => item.path === process.cwd());
  record('tool-complete');
  return project.id;
}

async function run() {
  let sessionId;
  let pending;
  const write = payload => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  const chunk = text => write({ method: 'session/update', params: { sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } });
  let server;
  let input;
  let config;
  let resumed;
  const workerMode = scenario.startsWith('workers') || scenario === 'wake';
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (id === 'approval') {
      if (input === 'approve') {
        assert.deepEqual(result.outcome, { outcome: 'selected', optionId: 'once' });
        record('grant-confirmed');
        chunk('Approved');
        write({ id: pending, result: { stopReason: 'end_turn' } });
        continue;
      }
      assert.equal(result.outcome.outcome, 'cancelled');
      record('declined');
      continue;
    }
    record(method);
    const reply = result => write({ id, result });
    if (method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } });
    } else if (method === 'session/new' || method === 'session/load') {
      sessionId = method === 'session/load' ? params.sessionId : crypto.randomUUID();
      record(`acp-id:${sessionId}`);
      resumed = method === 'session/load';
      const child = scenario === 'wake' ? workerSession(sessionId, resumed) : !resumed && existsSync(join(process.env.HOME, 'workers-started'));
      config = selectors(workerMode ? (child ? 'representative' : 'literal') : scenario, value => {
        record(workerMode ? `${sessionId}:${value}` : value);
      });
      server = params.mcpServers[0];
      const opened = { configOptions: config.fields };
      if (method === 'session/new') opened.sessionId = sessionId;
      reply(opened);
    } else if (method === 'session/set_config_option') {
      if (scenario === 'hold-model' && params.configId === 'model') {
        record('holding-model');
        continue;
      }
      config.set(params, sessionId);
      reply({ configOptions: config.fields });
    } else if (method === 'session/prompt') {
      assert.equal(params.sessionId, sessionId);
      config.verify();
      if (scenario === 'representative-pool') {
        chunk(await poolTurn(params.prompt, server, record));
        reply({ stopReason: 'end_turn' });
        continue;
      }
      input = params.prompt.at(-1).text;
      assert.doesNotMatch(JSON.stringify(params.prompt), /forbidden-(text|context)/);
      if (scenario === 'representative-queue') {
        if (input !== editedQueueText) assert.match(input, /^queue-[a-z-]+$/);
        record(`queue:${input === editedQueueText ? 'queue-edited' : input}`);
        if (input === 'queue-stop') {
          pending = id;
          chunk('Waiting for Stop');
          continue;
        }
        if (input.startsWith('queue-hold-')) {
          const deadline = Date.now() + 60000;
          pending = id;
          const timer = setInterval(() => {
            if (pending !== id) return clearInterval(timer);
            assert.ok(Date.now() < deadline, 'Queue latch was never released');
            if (!existsSync(join(process.env.HOME, input))) return;
            clearInterval(timer);
            pending = undefined;
            chunk(`Received ${input}`);
            reply({ stopReason: 'end_turn' });
          }, 40);
          timer.unref();
          continue;
        }
        chunk(`Received ${input}`);
        reply({ stopReason: 'end_turn' });
        continue;
      }
      if (scenario === 'representative-low') {
        record(`low:${input}`);
      }
      if (workerMode) {
        if (scenario === 'wake') {
          const batch = input.includes('worker-one checked') && input.includes('worker-two checked');
          if (batch) chunk('Private worker notes.\n');
          if ((batch || input === 'No workers') && existsSync(join(process.env.HOME, 'native-read'))) {
            const toolCallId = 'fixture-read';
            for (const update of [
              { sessionUpdate: 'tool_call', toolCallId, title: 'Private fixture read', kind: 'read', status: 'pending' },
              { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' },
            ]) write({ method: 'session/update', params: { sessionId, update } });
            record('wake:native-read');
          }
          chunk(await hostTool(server, input, sessionId, resumed));
        }
        else if (resumed) {
          assert.ok(params.prompt.some(part => /worker-(one|two) checked/.test(part.text)));
          chunk('Received result');
        } else {
          record(`${sessionId}:prompt:${input === phrase ? 'lead' : input.match(/^worker-(one|two)$/)?.[0] ?? 'unexpected'}`);
          chunk(await hostTool(server, input));
        }
        reply({ stopReason: 'end_turn' });
        continue;
      }
      if (input === 'next-after-refusal') {
        assert.deepEqual(params.prompt.filter(part => !part.text?.startsWith('OpenChamber instructions:\n')),
          [{ type: 'text', text: 'next-after-refusal' }]);
        record('fresh-only');
        chunk('Fresh input only');
        reply({ stopReason: 'end_turn' });
        continue;
      }
      if (input === 'next') {
        assert.ok(!params.prompt.some(part => part.text?.includes('stopped-before-dispatch')));
        assert.ok(!params.prompt.some(part => ['block', 'projects', 'truncated', 'truncated-empty', 'thought', 'empty', 'refusal'].includes(part.text)));
        chunk('Fresh input only');
        reply({ stopReason: 'end_turn' });
        continue;
      }
      if (input === 'block') {
        pending = id;
        chunk('Waiting for interruption');
        continue;
      }
      if (input === 'thought') {
        write({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Fixture reasoning' },
        } } });
        reply({ stopReason: 'end_turn' });
        continue;
      }
      if (input === 'text-refusal') {
        chunk('I cannot do that.');
        record('refusal-text-sent');
        reply({ stopReason: 'refusal' });
        continue;
      }
      if (input === 'empty' || input === 'refusal') {
        reply({ stopReason: input === 'empty' ? 'end_turn' : 'refusal' });
        continue;
      }
      if (input === 'truncated' || input === 'truncated-empty') {
        if (input === 'truncated') chunk('Truncated fixture');
        reply({ stopReason: 'max_tokens' });
        continue;
      }
      if (input === 'decline' || input === 'interrupt' || input === 'approve') {
        pending = id;
        write({ id: 'approval', method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'read-file', kind: 'read', rawInput: { path: 'approval.txt' } },
          options: [{ name: 'Once', optionId: 'once', kind: 'allow_once' }],
        } });
        continue;
      }
      if (input === 'mcp-decline') {
        pending = id;
        await hostTool(server, input);
        continue;
      }
      if (input !== 'feedback') {
        assert.equal(input, 'projects');
        chunk('Project: ');
      }
      chunk(await hostTool(server, input));
      reply({ stopReason: 'end_turn' });
    } else if (method === 'session/cancel') {
      assert.equal(params.sessionId, sessionId);
      if (input === 'decline' || input === 'mcp-decline') await hostTool(server, 'after-denial');
      if (pending !== undefined) write({ id: pending, result: { stopReason: 'cancelled' } });
      pending = undefined;
      break;
    } else {
      throw Error('Unexpected ACP request');
    }
  }
}
