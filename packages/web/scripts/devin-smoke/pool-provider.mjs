import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const prefix = 'Local Squad fixture: ';
export const ownerPrompt = call => prefix + JSON.stringify(call);
const report = key => ({ state: 'done', outcome: 'pass', summary: `Checked ${key}`, evidence: [`Received ${key}`] });

function text(message) {
  return Array.isArray(message.content) ? message.content.map(part => part.text).join('\n') : message.content;
}

function toolFor(body, input) {
  const has = name => body.tools?.some(tool => tool.function.name === name);
  if (input.startsWith(prefix)) {
    const call = JSON.parse(input.slice(prefix.length));
    assert.ok(['squad.create', 'squad.configure', 'squad.enqueue', 'squad.answer', 'squad.message', 'squad.stop'].includes(call.action));
    if (has('openchamber')) return { name: 'openchamber', args: call };
    assert.ok(has('execute'));
    return { name: 'execute', args: { code: `return await tools.openchamber(${JSON.stringify(call)})` } };
  }
  const key = input.match(/^Task (plain|repeat|next|gate): Local provider check$/m)?.[1];
  if (!key) return null;
  assert.ok(has('openchamber_report'));
  return { name: 'openchamber_report', args: { parameters: report(key) } };
}

export function poolCompletion(body, res) {
  if (body.model !== 'lead' || !Array.isArray(body.messages)) return false;
  const users = body.messages.filter(message => message.role === 'user').map(text);
  if (!users.some(input => input?.startsWith(prefix) || input?.includes('Goal: Local Squad smoke'))) return false;
  const last = body.messages.at(-1);
  const tool = last.role === 'user' && toolFor(body, text(last));
  const id = randomUUID();
  const delta = tool ? { tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: {
    name: tool.name, arguments: JSON.stringify(tool.args),
  } }] } : { content: 'Squad result received' };
  res.type('text/event-stream');
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }]) {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, ...choice }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
  return true;
}

export async function poolTurn(prompt, server, record) {
  const input = prompt.map(part => part.text).join('\n');
  assert.doesNotMatch(input, /pool-revoked/);
  if (/Squad message #\d+ from owner\..*pool-wake/.test(input)) {
    record('pool:wake');
    return 'Received live notice';
  }
  const key = input.match(/^Task (first|second|live|message\.\d+\.\d+): /m)?.[1];
  assert.ok(key, 'Expected a Squad assignment or live notice');
  record(`pool:${key}`);
  if (key === 'live') return 'Awaiting a Squad message';
  if (key.startsWith('message.')) {
    assert.match(input, /This is a read-only reply/);
    assert.match(input, /pool-question/);
  }
  assert.equal(new URL(server.url).hostname, '127.0.0.1');
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const response = await fetch(server.url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'openchamber_report', arguments: { parameters: report(key) },
    } }), signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.ok(!result.isError);
  const payload = JSON.parse(result.content[0].text);
  assert.ok(payload.ok && payload.data.accepted);
  return `Submitted ${key}`;
}
