import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const scenario = process.argv[2];
const sessionId = 'fixture';
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const text = (text, target = sessionId) => write({ method: 'session/update', params: {
  sessionId: target, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
} });
const option = (currentValue) => ({ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue,
  options: ['first', 'second'].map((value) => ({ name: value, value })) });
const modes = ['accept-edits', 'smart', 'ask', 'plan', 'bypass'];
const mode = (currentValue) => ({ id: 'mode', category: 'mode', name: 'Mode', type: 'select', currentValue,
  options: modes.map((value) => ({ name: value, value })) });
const update = (fields) => write({ method: 'session/update', params: { sessionId, update: fields } });
const modeUpdate = (currentModeId) => update({ sessionUpdate: 'current_mode_update', currentModeId });
const configUpdate = (configOptions) => update({ sessionUpdate: 'config_option_update', configOptions });
const ask = (id) => write({ id, method: 'session/request_permission', params: {
  sessionId, toolCall: { toolCallId: 'read-1' }, options: [{ name: 'Once', optionId: 'once', kind: 'allow_once' }],
} });
let prompted = false;
let current = ['new', 'resume', 'ack'].includes(scenario) || scenario.startsWith('setup-') ? 'accept-edits' : 'ask';
let pending;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => write({ id, result });
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1);
    assert.deepEqual(params.clientCapabilities, {});
    if (scenario === 'exit') process.exit(10);
    if (scenario === 'blocked') continue;
    reply({ protocolVersion: scenario === 'version' ? 99 : 1, agentCapabilities: {
      loadSession: scenario !== 'no-load', mcpCapabilities: { http: scenario !== 'no-http' },
      promptCapabilities: { image: true, audio: true, embeddedContext: true, _meta: { 'cognition.ai/maxEmbeddedResourceBytes': 4 } },
    } });
  } else if (method === 'session/new' || method === 'session/load') {
    assert.equal(params.cwd, process.cwd());
    assert.equal(params.mcpServers[0].headers[0].value, 'fixture-only');
    const resume = scenario === 'resume';
    assert.equal(method, resume ? 'session/load' : 'session/new');
    if (resume) {
      assert.equal(params.sessionId, sessionId);
      text('old message');
    }
    const opened = { configOptions: [option('first'), mode(current)] };
    if (!resume) opened.sessionId = sessionId;
    if (resume || scenario === 'mode') {
      opened.modes = { currentModeId: resume ? current : 'bypass', availableModes: modes.map(id => ({ name: id, id })) };
    }
    if (scenario === 'missing-mode') opened.configOptions.pop();
    if (scenario === 'duplicate-mode') opened.configOptions.push(mode('ask'));
    if (scenario === 'setup-no-ask') opened.configOptions[1].options = [{ name: 'Edit', value: current }];
    if (scenario === 'setup-unconfirmed') opened.configOptions[1] = mode('bypass');
    if (resume) modeUpdate(current);
    reply(scenario === 'malformed' ? 'untrusted diagnostic' : opened);
  } else if (method === 'session/set_config_option') {
    if (current === 'accept-edits') {
      assert.deepEqual(params, { sessionId, configId: 'mode', value: 'ask' });
      if (scenario === 'setup-error') {
        write({ id, error: { code: -32602, message: 'Unsupported mode' } });
        continue;
      }
      if (scenario === 'setup-permission') {
        pending = id;
        ask('premature');
        continue;
      }
      if (scenario === 'setup-update') modeUpdate('bypass');
      if (scenario === 'setup-conflict') configUpdate([option('second'), mode('ask')]);
      if (scenario !== 'setup-wrong') current = 'ask';
      const configOptions = [option('first'), mode(current)];
      if (scenario === 'setup-partial') configOptions.shift();
      if (scenario === 'setup-changed') configOptions[0] = option('second');
      if (!scenario.startsWith('setup-')) {
        modeUpdate(current);
        configUpdate(configOptions);
      }
      if (scenario === 'setup-legacy') {
        reply({ configOptions, modes: { currentModeId: 'accept-edits', availableModes: modes.map(id => ({ name: id, id })) } });
        continue;
      }
      reply({ configOptions });
      if (scenario === 'new' || scenario === 'resume') {
        modeUpdate(current);
        configUpdate(configOptions);
      }
      continue;
    }
    assert.deepEqual(params, { sessionId, configId: 'model', value: 'second' });
    const configOptions = [option('second'), mode('ask')];
    configUpdate(configOptions);
    reply({ configOptions });
    configUpdate(configOptions.toReversed());
    modeUpdate('ask');
    if (scenario === 'late-mode') modeUpdate('accept-edits');
    if (scenario === 'late-model') configUpdate([option('first'), mode('ask')]);
  } else if (id === 'premature') {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } });
    current = 'ask';
    write({ id: pending, result: { configOptions: [option('first'), mode(current)] } });
  } else if (method === 'session/prompt') {
    assert.equal(current, 'ask');
    assert.equal(params.sessionId, sessionId);
    prompted = true;
    if (scenario === 'prompt-drift') {
      configUpdate([option('first'), mode('accept-edits')]);
      ask('after-drift');
      continue;
    }
    if (scenario === 'error') {
      write({ id, error: { code: -32603, message: 'private diagnostic' } });
      continue;
    }
    text('wrong session', 'different');
    text(JSON.stringify(params.prompt));
    if (scenario === 'ack' || scenario === 'late') {
      pending = id;
      continue;
    }
    if (scenario === 'idle' || scenario === 'silent') continue;
    if (scenario === 'permission') {
      pending = id;
      ask('approval');
      continue;
    }
    reply({ stopReason: 'end_turn' });
    if (scenario === 'final') process.stdout.end();
  } else if (id === 'approval') {
    text(JSON.stringify(result.outcome));
    write({ id: pending, result: { stopReason: 'end_turn' } });
  } else if (id === 'after-drift') {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } });
  } else if (method === 'session/cancel') {
    assert.equal(prompted, true);
    if (scenario === 'silent') continue;
    if (scenario === 'ack' || scenario === 'late') {
      write({ id: pending, result: { stopReason: scenario === 'ack' ? 'cancelled' : 'end_turn' } });
      process.exitCode = 23;
      break;
    }
    process.exit(23);
  } else {
    process.exit(42);
  }
}
