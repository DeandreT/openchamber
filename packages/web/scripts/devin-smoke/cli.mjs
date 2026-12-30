import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { listing, selectors } from './options.mjs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const scenario = readFileSync(join(process.env.HOME, 'fixture-scenario'), 'utf8');
const record = value => appendFileSync(join(process.env.HOME, 'calls.txt'), `${value}\n`);
const command = process.argv.slice(2).join(' ');
record(command);
if (command === 'auth status') {
  console.log('Logged in\nEmail: fixture@example.invalid\nTeam ID: fixture-team');
} else if (command === 'models list --format json') {
  console.log(JSON.stringify(listing));
} else if (command === 'acp --process-model in-process') {
  await run();
} else {
  process.exitCode = 1;
}

async function hostTool(server, input) {
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const rpc = async (method, params, id) => {
    const response = await fetch(server.url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const projects = { name: 'openchamber', arguments: { action: 'projects.list', parameters: {} } };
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
  const config = selectors(scenario, record);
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
      input = params.prompt.at(-1).text;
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
      break;
    } else {
      throw Error('Unexpected ACP request');
    }
  }
}
