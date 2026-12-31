import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { phrase } from './lead.mjs';
import { checkReadbacks } from './workers.mjs';

const text = row => row.content.filter(p => p.type === 'text').map(p => p.text).join('');
const tools = rows => rows.filter(row => row.type === 'assistant').flatMap(row => row.content.filter(p => p.type === 'tool'));
const source = name => row => row.type === 'synthetic' && row.metadata?.source === name;
const confirmed = async (request, sessionID, messageID) => (await request('/api/rpc/openchamber.devin/confirmed', { input: { version: 1, sessionID, messageID } })).output.confirmed;

export async function inspect(request, state) {
  const { home, lead, route, watch, receipt, calls, prompt, itemId, entry, neon } = state;
  const current = (await request(route)).data;
  assert.deepEqual(current.model, lead.model);
  assert.equal(current.agent, lead.agent);
  const rows = (await request(`${route}/message`)).data.reverse();
  const wire = (await readFile(join(home, 'wire.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(wire.every(row => !row.leak && row.owner === lead.id));
  const executed = tools(rows).filter(p => p.executed);
  assert.equal(executed.length, Number(state.native));
  if (state.native) {
    const [read] = executed;
    assert.equal((await calls()).filter(line => line === 'wake:native-read').length, 1);
    assert.deepEqual(Object.keys(read).sort(), ['executed', 'id', 'name', 'native', 'state', 'time', 'type']);
    assert.deepEqual(Object.keys(read.time).sort(), ['completed', 'created', 'ran']);
    assert.deepEqual(Object.keys(read.state).sort(), ['content', 'input', 'status']);
    assert.equal(read.name, 'devin_read');
    assert.match(read.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(read.executed, true);
    assert.equal(read.native.$opencodeJsonResult, true);
    assert.deepEqual(read.state.input, {});
    assert.equal(read.state.status, 'completed');
    assert.deepEqual(read.state.content, [{ type: 'text', text: JSON.stringify('completed') }]);
    assert.ok(read.time.completed > 0);
    assert.ok(!JSON.stringify([rows, wire, current]).includes('Private fixture read'));
  }
  if (state.empty) {
    assert.deepEqual(tools(rows), executed);
    if (state.native) assert.deepEqual(rows[1].content, [...executed, { type: 'text', text: 'Direct answer' }]);
    assert.equal(rows.filter(row => row.type === 'synthetic').length, 0);
    assert.equal(text(rows[1]), 'Direct answer');
    assert.deepEqual(current.metadata.openchamber.leadPublished ?? {}, {});
    return checkQueue(request, state, rows, wire, rows[1].id);
  }
  const { events } = await request(watch);
  const queue = await request(receipt);
  const published = Object.keys(current.metadata.openchamber.leadPublished ?? {});
  const journal = JSON.parse(await readFile(join(home, 'oc', 'dispatch-results.json'), 'utf8'));
  if (!state.traced) console.log('Checkpoint', JSON.stringify({ published, queue: queue.status, hold: queue.session?.items?.[0]?.devin?.holdReason,
    followers: journal.entries.map(e => [e.sessionId, e.follow, e.afterIdleId]),
    events: events.map(e => [e.id, e.sessionId, e.state, e.batchId]),
    history: rows.map(row => [row.id, row.type, row.outcome ?? row.metadata?.source ?? row.finish,
      row.type === 'assistant' ? row.content.map(p => p.type === 'tool' ? [p.id, p.name, p.state?.input?.action, p.state?.status] : p.type) : undefined]) }));
  assert.equal(queue.itemId, itemId);
  if (queue.status === 'queued') assert.deepEqual(queue.session.items[0].sendConfig, entry.item.sendConfig);
  state.traced = true;
  assert.equal(events.length, 2);
  assert.ok(events.every(event => event.state === 'done'));
  const host = tools(rows).filter(p => !p.executed);
  assert.deepEqual(host.map(p => p.state.input.action), ['models.resolveWorkers', 'session.create', 'session.create', 'lead.publish']);
  assert.ok(tools(rows).every(p => p.state.status === 'completed'));
  assert.equal(new Set(tools(rows).map(p => p.id)).size, 4 + executed.length);
  assert.equal(new Set(events.map(e => e.id)).size, 2);
  const lines = await calls();
  checkReadbacks(lines);
  for (const name of ['one', 'two']) {
    const { id, assignment, model } = JSON.parse(await readFile(join(home, `assignment-${name}`), 'utf8'));
    assert.equal(model, `devin/${neon.id}`);
    const child = (await request(`/api/session/${id}`)).data;
    const meta = child.metadata.openchamber;
    assert.equal(meta.parentID, lead.id);
    assert.equal(meta.kind, 'operator-child');
    assert.equal(meta.report.state, 'done');
    const page = (await request(`/api/session/${id}/message`)).data.reverse();
    assert.equal(page.at(-1).outcome, 'succeeded');
    assert.equal(journal.entries.length, 2);
    assert.ok(journal.entries.some(e => e.sessionId === id && e.parentSessionId === lead.id && e.follow === true
      && e.afterIdleId === page.at(-1).id && e.devinAssignmentID === assignment && !e.remoteOwner));
    assert.deepEqual(page.filter(row => row.type === 'user').map(row => [row.id, row.text]), [[assignment, `worker-${name}`]]);
    assert.deepEqual(tools(page).map(p => p.name), ['openchamber', 'openchamber_report']);
    assert.equal(tools(page)[0].state.input.action, 'projects.list');
    assert.ok(tools(page).every(p => p.state.status === 'completed'));
    assert.equal(lines.filter(line => line === `wake:done:worker-${name}`).length, 1);
    assert.deepEqual(await confirmed(request, id, assignment), { modelID: neon.id, label: neon.name });
    assert.equal(events.filter(e => e.sessionId === id && e.text.includes(meta.report.summary)).length, 1);
    console.log('Confirmed', id, assignment, neon.name);
  }
  const batches = rows.filter(source('openchamber-watch'));
  assert.equal(batches.length, 1);
  const [batch] = batches;
  assert.equal(batch.id, batch.metadata.batchId);
  assert.equal(batch.metadata.count, 2);
  assert.ok(events.every(e => e.batchId === batch.id));
  const answer = rows.filter(row => row.type === 'assistant' && text(row).endsWith('Both workers finished'));
  assert.deepEqual(events, state.events);
  assert.equal(answer.length, 1);
  assert.ok(rows.indexOf(batch) < rows.indexOf(answer[0]));
  const publish = tools(rows).filter(p => p.state.input.action === 'lead.publish');
  assert.equal(publish.length, 1);
  const [tool] = publish;
  assert.equal(tool.state.status, 'completed');
  assert.equal(tool.executed, false);
  assert.match(tool.id, /^devin_[0-9a-f-]+$/);
  assert.equal(tool.state.metadata.openchamber.ok, true);
  assert.deepEqual(JSON.parse(tool.state.content[0].text), { schemaVersion: 1, ok: true, action: 'lead.publish',
    data: { pending: true, instruction: 'Write the final answer now, without further tools.' } });
  assert.deepEqual(answer[0].content, [{ type: 'text', text: 'Private worker notes.\n' }, ...executed, tool, { type: 'text', text: 'Both workers finished' }]);
  assert.equal(answer[0].rawFinish, 'openchamber-devin:end_turn');
  assert.equal(answer[0].model.id, lead.model.id);
  assert.equal(rows[rows.indexOf(answer[0]) + 1].outcome, 'succeeded');
  const markers = current.metadata.openchamber.leadPublished;
  assert.deepEqual(markers, { [answer[0].id]: { kind: 'devin', callId: tool.id } }, 'Missing or incorrect Chat publication');
  assert.equal(rows.filter(source('openchamber-publish-reminder')).length, 0);
  const [wake, ...later] = wire;
  assert.match(batch.id, /_ocw1$/);
  assert.ok(wake?.action === 'synthetic' && wake.id === batch.id && wake.phase === 'claimed' && wake.valid);
  const publication = { owner: lead.id, mark: lead.metadata.openchamber.lead.at, inputID: batch.id,
    assistantID: answer[0].id, callId: tool.id, idleID: rows[rows.indexOf(answer[0]) + 1].id };
  for (const post of later) {
    assert.equal(post.phase, 'published');
    assert.equal(post.confirmed, true, 'Missing receipt or marker before POST');
    assert.deepEqual(post.publication, publication);
  }
  if (queue.status === 'queued') {
    assert.equal(queue.session.items[0].devin.holdReason, 'waiting-publication');
    assert.equal(rows.filter(row => row.type === 'user').length, 1);
  }
  console.log('Verified Chat marker', JSON.stringify(markers), 'queue', queue.status);
  const user = rows.filter(row => row.type === 'user');
  assert.equal(user[0].id, prompt.id);
  assert.equal(user[0].text, phrase);
  assert.equal(lines.filter(line => line === 'wake:batch').length, 1);
  assert.equal(lines.filter(line => line === 'wake:publish').length, 1);
  assert.equal(lines.filter(line => line === 'session/new').length, 3);
  assert.equal(lines.filter(line => line === 'wake:follow-up').length, queue.status === 'delivered' ? 1 : 0);
  return checkQueue(request, state, rows, later, answer[0].id);
}

async function checkQueue(request, state, rows, posts, answer) {
  const { lead, prompt, queued, calls, empty } = state;
  const user = rows.filter(row => row.type === 'user');
  assert.equal(user[0].id, prompt.id);
  const statuses = [];
  for (const [index, item] of queued.entries()) {
    const result = await request(item.receipt);
    assert.equal(result.itemId, item.itemId);
    statuses.push(result.status);
    if (result.status !== 'delivered') {
      console.log('Queue hold', result.session?.items[0]?.devin?.holdReason);
      continue;
    }
    const follow = user[index + 1];
    assert.equal(posts[index].action, 'prompt');
    assert.equal(posts[index].id, item.messageID);
    assert.equal(follow.id, item.messageID);
    assert.equal(follow.text, item.entry.item.text);
    assert.equal(follow.metadata.openchamberDevinQueue, true);
    const input = { ...prompt.metadata.openchamberDevin, messageID: follow.id };
    assert.deepEqual(follow.metadata.openchamberDevin, { ...input, assignmentID: null });
    assert.ok(rows.findIndex(row => row.id === answer) < rows.indexOf(follow));
    const outcome = await request('/api/rpc/openchamber.devin/queueOutcome', { input });
    assert.deepEqual(outcome.output, { version: 1, messageID: follow.id, status: 'complete' });
    assert.equal((await confirmed(request, lead.id, follow.id)).modelID, lead.model.id);
    assert.equal(text(rows[rows.indexOf(follow) + 1]), index ? 'Second reply' : 'Queued reply');
    assert.equal(rows[rows.indexOf(follow) + 2].outcome, 'succeeded');
  }
  assert.equal(new Set(user.map(row => row.id)).size, user.length);
  assert.equal(posts.length, user.length - 1);
  assert.equal((await calls()).filter(line => line === 'session/prompt').length, (empty ? 1 : 4) + posts.length);
  return { statuses, rows, posts };
}

export function requirePublished(snapshot, state) {
  assert.deepEqual(snapshot.statuses, state.queued.map(() => 'delivered'));
  assert.equal(snapshot.posts.length, state.queued.length);
}
