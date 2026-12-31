import { expect, test } from 'vitest';
import { claim, create } from '../../server/lib/pools/queue.ts';
import { ownerPrompt, poolCompletion, poolTurn } from './pool-provider.mjs';

function completion(messages, name) {
  const chunks = [];
  const body = { model: 'lead', tools: [{ function: { name } }], messages };
  const handled = poolCompletion(body, { type() {}, write: data => chunks.push(JSON.parse(data.slice(6))), end() {} });
  if (!handled) return null;
  const [first, last] = chunks.map(chunk => chunk.choices[0]);
  if (last.finish_reason === 'stop') return first.delta.content;
  const tool = first.delta.tool_calls[0].function;
  return { name: tool.name, args: JSON.parse(tool.arguments) };
}

const input = { goal: 'Local Squad smoke', approvedModels: ['fixture/lead'], tasks: [
  { key: 'plain', worker: 'local', brief: 'Local provider check' },
  { key: 'repeat', worker: 'local', brief: 'Local provider check' },
] };

test('the ordinary owner issues one direct or Code Mode call and accepts the result without replay', () => {
  const call = { action: 'squad.create', parameters: { squad: input } };
  const owner = { role: 'user', content: ownerPrompt(call) };
  expect(completion([owner], 'openchamber')).toEqual({ name: 'openchamber', args: call });
  expect(completion([owner], 'execute').args.code).toBe(`return await tools.openchamber(${JSON.stringify(call)})`);
  expect(completion([owner, { role: 'tool', content: 'created' }])).toBe('Squad result received');
  expect(completion([{ role: 'user', content: 'ordinary-provider-check' }])).toBeNull();
});

test('real queue prompts select the new named assignment even with earlier tool results', () => {
  const messages = [];
  for (const task of input.tasks) {
    const pool = create('owner', process.cwd(), { ...input, tasks: [task] });
    const { attempt } = claim(pool, new Map());
    messages.push({ role: 'user', content: [{ type: 'text', text: attempt.prompt }] });
    const result = completion(messages, 'openchamber_report');
    expect(result).toMatchObject({ name: 'openchamber_report', args: { parameters: {
      summary: `Checked ${task.key}`, evidence: [`Received ${task.key}`], state: 'done', outcome: 'pass',
    } } });
    messages.push({ role: 'tool', content: 'reported' });
    expect(completion(messages, 'openchamber_report')).toBe('Squad result received');
  }
});

test('the CLI distinguishes live notice, revoked delivery and initial listener without submitting a report', async () => {
  const lines = [];
  const invoke = text => poolTurn([{ text }], undefined, line => lines.push(line));
  await expect(invoke('Task live: Local provider check')).resolves.toMatch(/Awaiting/);
  await expect(invoke('Squad message #1 from owner. Reply only if needed. pool-wake')).resolves.toMatch(/Received/);
  await expect(invoke('Squad message #2 from owner. Reply only if needed. pool-revoked')).rejects.toThrow();
  expect(lines).toEqual(['pool:live', 'pool:wake']);
});
