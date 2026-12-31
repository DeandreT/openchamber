import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatch, phrase, resolve } from './lead.mjs';

const file = name => join(process.env.HOME, name);
export function workerSession(id, resumed) {
  assert.match(id, /^[a-f0-9-]+$/);
  const path = file(`role-${id}`);
  if (!resumed) writeFileSync(path, existsSync(file('workers-started')) ? 'child' : 'lead', { flag: 'wx' });
  return readFileSync(path, 'utf8') === 'child';
}
async function wait(name) {
  const deadline = Date.now() + 60000;
  while (!existsSync(file(name))) {
    assert.ok(Date.now() < deadline);
    await delay(50);
  }
}
export async function wakeTurn(rpc, input, record, id, resumed) {
  let seq = 0;
  const call = async (args, name = 'openchamber') => {
    const op = args.action ?? name;
    record(`wake:calling:${op}`);
    const result = await rpc('tools/call', { name, arguments: args }, ++seq);
    if (result.isError) {
      record(`wake:failed:${op}`);
      throw Error('Tool rejected');
    }
    const payload = JSON.parse(result.content[0].text);
    assert.ok(payload.ok);
    record(`wake:ok:${op}`);
    return payload.data;
  };
  if (input === 'No workers') {
    assert.ok(!resumed);
    record('wake:plan');
    await wait('dispatch');
    return 'Direct answer';
  }
  if (input === 'second-follow-up') {
    assert.ok(resumed);
    record('wake:second');
    return 'Second reply';
  }
  if (input === phrase) {
    assert.ok(!resumed);
    record(`${id}:prompt:lead`);
    const plan = await call(resolve);
    assert.equal(plan.workers.length, 2);
    record('wake:plan');
    await wait('dispatch');
    writeFileSync(file('workers-started'), '');
    for (const row of plan.workers) {
      const receipt = await call(dispatch(row));
      assert.ok(receipt.promptDispatched && receipt.assignmentId);
      assert.equal(receipt.resultDelivery.status, 'pending');
      writeFileSync(file(`assignment-${row.id}`), JSON.stringify({ id: receipt.sessionId, assignment: receipt.assignmentId, model: row.model }));
    }
    record('wake:dispatched');
    if (existsSync(file('early-workers'))) await wait('finish-lead');
    return 'Dispatched workers';
  }
  if (/^worker-(one|two)$/.test(input)) {
    record(`${id}:prompt:${input}`);
    const { projects } = await call({ action: 'projects.list', parameters: {} });
    const project = projects.find(item => item.path.replaceAll('\\', '/') === process.cwd().replaceAll('\\', '/'));
    assert.ok(project);
    await wait(input);
    const summary = `${input} checked ${project.id}`;
    await call({ parameters: { state: 'done', summary } }, 'openchamber_report');
    record(`wake:done:${input}`);
    return summary;
  }
  assert.ok(resumed);
  if (input === 'wake-follow-up') {
    record('wake:follow-up');
    return 'Queued reply';
  }
  if (input.includes('lead.publish was cancelled:')) {
    record('wake:unexpected-reminder');
    return 'Unexpected publication cancellation';
  }
  assert.ok(input.includes('worker-one checked') && input.includes('worker-two checked'));
  record('wake:batch');
  const result = await call({ action: 'lead.publish', parameters: {} });
  assert.ok(result.pending);
  record('wake:publish');
  return 'Both workers finished';
}
