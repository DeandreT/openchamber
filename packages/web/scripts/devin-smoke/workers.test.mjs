import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { startControl } from './control.mjs';
import { phrase } from './lead.mjs';
import { checkReadbacks } from './workers.mjs';

test('the loopback Lead uses the two references returned by its tool before answering and waking', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oc-worker-control-'));
  const control = await startControl(directory, directory);
  try {
    control.connect(new URL('http://127.0.0.1:1'), {});
    const messages = [{ role: 'user', content: phrase }];
    const turn = async () => {
      const reply = await fetch(`${control.baseURL}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'lead', tools: [{ function: { name: 'openchamber' } }], messages }),
      });
      expect(reply.ok).toBe(true);
      const [first, finish] = (await reply.text()).split('\n\n');
      const { delta } = JSON.parse(first.slice(6)).choices[0];
      expect(JSON.parse(finish.slice(6)).choices[0].finish_reason).toBe(delta.tool_calls ? 'tool_calls' : 'stop');
      return delta.content ?? JSON.parse(delta.tool_calls[0].function.arguments);
    };
    const request = await turn();
    expect(request.action).toBe('models.resolveWorkers');
    expect(request.parameters.workerPlan.inherited).toBe(phrase);
    const workers = [{ id: 'one', workerRef: 'first' }, { id: 'two', workerRef: 'second' }];
    messages.push({ role: 'tool', content: JSON.stringify({ data: { ok: true, workers } }) });
    for (const row of workers) {
      expect(await turn()).toMatchObject({ action: 'session.create', parameters: {
        workerRef: row.workerRef, ownWork: true, returnResult: true, prompt: `worker-${row.id}`,
      } });
    }
    expect(await turn()).toBe('Dispatched workers');
    expect(await turn()).toBe('Received result');
  } finally {
    await control.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('interleaved ACP evidence cannot borrow another worker’s confirmation or confirm after a prompt', () => {
  const events = ['readback:mode=ask', 'readback:model=gemini-4-neon-high', 'readback:thought_level=xhigh', 'prompt:worker-'];
  const lines = events.flatMap(event => ['one', 'two'].map(id => `${id}:${event}${event.endsWith('-') ? id : ''}`));
  checkReadbacks(lines);
  expect(() => checkReadbacks(lines.filter(line => !line.startsWith('one:readback:thought_level')))).toThrow();
  expect(() => checkReadbacks([...lines, lines.at(-1)])).toThrow();
  expect(() => checkReadbacks([...lines.slice(0, 4), ...lines.slice(6), ...lines.slice(4, 6)])).toThrow();
});
