import assert from 'node:assert/strict';
import { poolCompletion } from './pool-provider.mjs';

export const phrase = 'use gemini neon xhigh subagents';
export const workerPlan = { inherited: phrase, workers: ['one', 'two'].map(id => ({ id, agent: 'build', role: 'execute' })) };
export const resolve = { action: 'models.resolveWorkers', parameters: { workerPlan } };
export function dispatch({ workerRef, id }) {
  assert.ok(workerRef);
  return { action: 'session.create', parameters: { workerRef, ownWork: true, title: `Fixture ${id}`, prompt: `worker-${id}`, returnResult: true } };
}

export function fixtureLead(app, json) {
  let step = 0;
  let plan;
  app.post('/fixture/v1/chat/completions', json({ limit: '4mb' }), (req, res) => {
    assert.doesNotMatch(JSON.stringify(req.body.messages), /forbidden-(text|context)/);
    if (poolCompletion(req.body, res)) return;
    const { model, tools } = req.body;
    const direct = tools?.some(tool => tool.function.name === 'openchamber');
    if (model !== 'lead' || (!direct && !tools?.some(tool => tool.function.name === 'execute'))) return res.sendStatus(400);
    if (step === 1) {
      const result = req.body.messages.findLast(item => item.role === 'tool');
      const content = Array.isArray(result?.content) ? result.content[0]?.text : result?.content;
      plan = JSON.parse(content).data;
      assert.ok(plan.ok && plan.workers.length === 2);
    }
    const ordinary = req.body.messages.some(item => item.role === 'user' && item.content === 'ordinary-provider-check');
    const call = ordinary ? null : step === 0 ? resolve : step <= 2 ? dispatch(plan.workers[step - 1]) : null;
    const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: `call_${step}`, function: {
      name: direct ? 'openchamber' : 'execute', arguments: JSON.stringify(direct ? call : { code: `return await tools.openchamber(${JSON.stringify(call)})` }),
    } }] } : { content: ordinary ? 'Ordinary reply' : step === 3 ? 'Dispatched workers' : 'Received result' };
    step++;
    res.type('text/event-stream');
    for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
      res.write(`data: ${JSON.stringify({ id: `fixture-${step}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, ...choice }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  return () => step;
}
