import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { composerStop } from './race.mjs';
import { editedQueueText } from './options.mjs';
import { startQueue, until } from './queue-controller.mjs';
import { session } from './turns.mjs';
import { submission } from './submission.mjs';

const label = 'Gemini 4 Neon XHigh';
const log = async home => (await readFile(join(home, 'calls.txt'), 'utf8')).trim().split('\n');
const rpc = async (request, method, input) => (await request(`/api/rpc/openchamber.devin/${method}`, { input })).output;
const uiDirectory = project => project.replace(/^[A-Za-z]:[\\/]/, drive => drive.toUpperCase()).replaceAll('\\', '/');
const entry = (project, text, sendConfig) => ({ directory: uiDirectory(project), clientKey: `queued-${randomUUID()}`,
  item: { content: text, text, attachments: [], context: [], sendConfig } });
const devinConfig = ({ modelID, agent, revision }) => ({ providerID: 'devin', modelID, agent, devinRevision: revision });
export const devinEntry = (project, text, intent) => entry(project, text, devinConfig(intent));

async function busy(context, controller, model, input) {
  const { request, project, home } = context;
  const { id, route, calls, wait } = await session(request, project, home, model);
  const prompt = await submission(request, route, input);
  const { agent, revision, modelID } = prompt.metadata.openchamberDevin;
  const intent = { version: 1, sessionID: id, agent, revision, modelID };
  assert.match(modelID, /^local-[0-9a-f]{64}$/);
  assert.equal(agent, 'build');
  await request(`${route}/prompt`, prompt);
  await until('active ACP prompt', async () => (await calls()).includes(`queue:${input}`));
  const before = await calls();
  const capture = await rpc(request, 'queueIntent', intent);
  assert.equal(capture.revision, revision);
  assert.deepEqual(capture.selected, { modelID, label });
  const { data: live } = await request(route);
  assert.equal(live.location.directory, project);
  assert.equal(live.model.variant, 'default');
  if (process.platform === 'win32') assert.notEqual(live.location.directory, uiDirectory(project));
  const make = text => devinEntry(project, text, intent);
  const queue = controller.session(id);
  const release = async () => {
    assert.deepEqual(await calls(), before, 'Busy capture must not invoke the CLI');
    await writeFile(join(home, input), '');
  };
  return { id, route, queue, intent, make, release, wait, before, calls };
}

async function edits(context, controller, model) {
  const { queue, make, release, intent, id } = await busy(context, controller, model, 'queue-hold-edit');
  const cancelled = make('forbidden-text');
  await queue.cancel(cancelled.clientKey);
  assert.equal((await queue.enqueue(cancelled)).status, 'cancelled');
  const invalid = make('forbidden-text');
  await queue.enqueue({ ...invalid, item: { ...invalid.item, context: [{ text: 'forbidden-context', kind: 'instruction' }] } }, 400);
  const attachment = { filename: 'example.txt', dataUrl: 'data:text/plain;base64,dGVzdA==', mimeType: 'text/plain' };
  await queue.enqueue({ ...invalid, item: { ...invalid.item, attachments: [attachment] } }, 400);
  await queue.enqueue(make('/compact'), 400);
  const changed = devinEntry(join(context.project, 'wrong'), 'forbidden-text', intent);
  await queue.enqueue(changed, 409);
  assert.equal((await queue.receipt(changed.clientKey)).status, 'missing');
  for (const change of [{ devinRevision: '0'.repeat(64) }, { modelID: `local-${'0'.repeat(64)}` }, { agent: 'plan' }]) {
    const wrong = make('forbidden-text');
    wrong.item.sendConfig = { ...wrong.item.sendConfig, ...change };
    await queue.enqueue(wrong, 409);
  }
  assert.deepEqual(await queue.items(), []);
  const original = make('queue-original');
  const a = await queue.enqueue(original);
  assert.equal(a.status, 'queued');
  assert.equal((await queue.enqueue(original)).itemId, a.itemId);
  assert.equal(a.session.directory, original.directory);
  const row = a.session.items[0];
  assert.deepEqual(row.sendConfig, original.item.sendConfig);
  assert.equal(row.devin.label, label);
  assert.equal(row.devin.phase, 'queued');
  assert.equal(row.devin.canEdit, true);
  assert.equal(row.sendConfig.devinRevision, intent.revision);
  assert.equal(row.sendConfig.agent, intent.agent);
  assert.equal(row.sendConfig.modelID, intent.modelID);
  const removed = await queue.enqueue(make('forbidden-text'));
  await queue.takeAll();
  await queue.reorder([removed.itemId, a.itemId]);
  assert.deepEqual((await queue.items()).map(item => item.id), [removed.itemId, a.itemId]);
  await queue.remove(removed.itemId);
  const taken = await queue.take(a.itemId, original.clientKey);
  assert.equal(taken.item.text, original.item.text);
  assert.equal(taken.item.sendConfig.devinRevision, intent.revision);
  assert.equal((await queue.receipt(original.clientKey)).status, 'taken');
  const edited = make(editedQueueText);
  const { itemId } = await queue.enqueue(edited);
  assert.notEqual(itemId, a.itemId);
  await controller.reconnect();
  const afterReconnect = await queue.receipt(edited.clientKey);
  assert.equal(afterReconnect.itemId, itemId);
  assert.equal(afterReconnect.session.directory, edited.directory);
  assert.ok(controller.updates.some(update => update.session.sessionId === id && update.session.items.some(item => item.id === itemId)));
  const unblock = controller.hold(id);
  await release();
  await until('publication gate', async () => (await queue.items())[0]?.devin.holdReason === 'waiting-publication');
  assert.equal((await queue.items())[0].devin.canSend, false);
  unblock();
  await until('edited delivery receipt', async () => (await queue.receipt(edited.clientKey)).status === 'delivered');
  return { intent, itemId, clientKey: edited.clientKey, text: edited.item.text };
}

async function changed(context, controller, model) {
  const { queue, make, release, route } = await busy(context, controller, model, 'queue-hold-agent');
  const { itemId } = await queue.enqueue(make('forbidden-text'));
  await context.request(`${route}/agent`, { agent: 'plan' });
  await release();
  await until('changed agent hold', async () => (await queue.items())[0]?.devin.holdReason === 'selection-changed');
  assert.equal((await context.request(route)).data.agent, 'plan');
  await queue.remove(itemId);
}

async function stopped(context, controller, model) {
  const { queue, make, id, wait, calls, before, intent } = await busy(context, controller, model, 'queue-stop');
  const held = make('queue-resumed');
  const { itemId } = await queue.enqueue(held);
  assert.deepEqual(await calls(), before);
  await composerStop(context, id);
  await wait('interrupted ACP', async page => page[0]?.type === 'idle' && (await calls()).includes('session/cancel'), true);
  await until('durable Stop hold', async () => (await queue.items())[0]?.devin.holdReason === 'stopped');
  assert.equal((await queue.receipt(held.clientKey)).session.directory, held.directory);
  return { id, itemId, clientKey: held.clientKey, intent, text: held.item.text };
}

async function ordinary(context, controller) {
  const { project, request, control } = context;
  const { data } = await request('/api/session', { location: { directory: project }, title: 'Ordinary queued control', agent: 'build',
    model: { providerID: 'fixture', id: 'lead' }, permissions: ['provider.use', 'openchamber'].map(action => ({ action, resource: '*', effect: 'allow' })) });
  const queue = controller.session(data.id);
  await queue.enqueue(entry(project, 'ordinary-provider-check', { providerID: 'fixture', modelID: 'lead', agent: 'build' }));
  await until('ordinary queued reply', async () => {
    const page = (await request(`/api/session/${data.id}/message`)).data;
    return page[0]?.type === 'idle' && page.some(row => row.type === 'assistant' && row.content.some(part => part.text === 'Ordinary reply'));
  });
  assert.deepEqual(await queue.items(), []);
  assert.equal(control.fixtureCalls(), 1);
}

export async function checkDelivery({ request }, attempts, { intent, text, itemId, clientKey }) {
  const matches = attempts.filter(row => row.body.text === text);
  assert.equal(matches.length, 1);
  const [{ path, body, accepted }] = matches;
  assert.equal(accepted, body.id);
  assert.equal(path, `/api/session/${intent.sessionID}/prompt`);
  assert.equal(body.delivery, 'queue');
  assert.match(body.id, /^msg_/);
  assert.equal(new Set([body.id, itemId, clientKey]).size, 3);
  const input = { ...intent, messageID: body.id };
  assert.deepEqual(body, { id: body.id, delivery: 'queue', text, metadata: { openchamberDevin: input, openchamberDevinQueue: true } });
  const page = (await request(`/api/session/${intent.sessionID}/message`)).data;
  const users = page.filter(row => row.type === 'user' && row.text === text);
  assert.equal(users.length, 1);
  assert.equal(users[0].id, body.id);
  assert.equal(users[0].metadata.openchamberDevinQueue, true);
  assert.deepEqual(users[0].metadata.openchamberDevin, { ...input, assignmentID: null });
  assert.deepEqual(await rpc(request, 'queueOutcome', input), { version: 1, messageID: body.id, status: 'complete' });
  const confirmed = await rpc(request, 'confirmed', { version: 1, sessionID: intent.sessionID, messageID: body.id });
  assert.deepEqual(confirmed, { version: 1, confirmed: { modelID: intent.modelID, label } });
  assert.ok(page.some(row => row.type === 'assistant' && row.content.some(part => part.text === `Received ${text}`)));
}

async function prepare(context, controller, model, attempts) {
  await ordinary(context, controller);
  const edited = await edits(context, controller, model);
  await checkDelivery(context, attempts, edited);
  await changed(context, controller, model);
  const held = await stopped(context, controller, model);
  const { queue, make, release, intent, wait } = await busy(context, controller, model, 'queue-hold-lost');
  const lost = make('queue-lost');
  const other = controller.session(held.id);
  const [{ itemId }] = await Promise.all([queue.enqueue(lost), other.cancel(lost.clientKey)]);
  assert.equal((await other.receipt(lost.clientKey)).status, 'cancelled');
  assert.equal((await queue.receipt(lost.clientKey)).itemId, itemId);
  controller.admission.loseReceipt(lost.item.text);
  await release();
  await until('managed acceptance before disconnect', controller.admission.lost);
  await wait('lost receipt completed upstream', page => page[0]?.type === 'idle' && page.some(row => row.type === 'assistant' && row.content.some(part => part.text === 'Received queue-lost')));
  const [claimed] = await queue.items();
  assert.equal(claimed.id, itemId);
  assert.equal(claimed.devin.phase, 'claimed');
  assert.equal(claimed.devin.canEdit, false);
  await queue.take(itemId, lost.clientKey, 409);
  await writeFile(join(context.home, 'queue-proof.json'), JSON.stringify({ attempts, held, edited,
    lost: { intent, text: lost.item.text, clientKey: lost.clientKey, itemId } }));
}

async function recover(context, controller, state) {
  const { held, edited, lost, attempts } = state;
  const recovered = controller.session(lost.intent.sessionID);
  await until('reconciled lost receipt', async () => (await recovered.receipt(lost.clientKey)).status === 'delivered');
  await controller.reconnect();
  assert.deepEqual(await recovered.items(), []);
  const replay = devinEntry(context.project, lost.text, lost.intent);
  await recovered.enqueue({ ...replay, directory: `${replay.directory}/wrong`, clientKey: lost.clientKey }, 409);
  const duplicate = await recovered.enqueue({ ...replay, clientKey: lost.clientKey });
  assert.equal(duplicate.status, 'delivered');
  assert.equal(duplicate.itemId, lost.itemId);
  assert.deepEqual(await recovered.items(), []);
  await checkDelivery(context, attempts, lost);
  assert.equal((await controller.session(edited.intent.sessionID).receipt(edited.clientKey)).status, 'delivered');
  const queue = controller.session(held.id);
  const receipt = await queue.receipt(held.clientKey);
  assert.equal(receipt.itemId, held.itemId);
  const live = (await context.request(`/api/session/${held.id}`)).data;
  assert.equal(live.location.directory, context.project);
  assert.equal(receipt.session.directory, uiDirectory(context.project));
  assert.deepEqual(receipt.session.items[0].sendConfig, devinConfig(held.intent));
  assert.equal(receipt.session.items[0].devin.holdReason, 'stopped');
  assert.equal(receipt.session.items[0].devin.canSend, true);
  await queue.send(held.itemId, held.clientKey, receipt.revision);
  await until('deliberate release after Stop', async () => (await queue.receipt(held.clientKey)).status === 'delivered');
  const { agent, modelID, devinRevision: revision } = receipt.session.items[0].sendConfig;
  assert.deepEqual({ version: 1, sessionID: held.id, agent, modelID, revision }, held.intent);
  await checkDelivery(context, attempts, held);
  assert.equal(context.control.fixtureCalls(), 1, 'Only the ordinary control may use the alternate provider');
  assert.equal((await queue.receipt(lost.clientKey)).status, 'cancelled');
  assert.deepEqual(attempts.map(row => row.body.text), ['ordinary-provider-check', editedQueueText, 'queue-lost', 'queue-resumed']);
  assert.equal(new Set(attempts.slice(1).map(row => row.body.id)).size, 3);
  assert.deepEqual(context.control.actions, [], 'Plain-text queue turns must not invoke host tools');
  const lines = await log(context.home);
  await checkDelivery(context, attempts, held);
  assert.deepEqual(await log(context.home), lines, 'History and confirmation reads must not invoke the CLI');
  const expected = ['queue-hold-edit', 'queue-edited', 'queue-hold-agent', 'queue-stop', 'queue-hold-lost', 'queue-lost', 'queue-resumed'];
  assert.deepEqual(lines.filter(line => line.startsWith('queue:')), expected.map(text => `queue:${text}`));
  for (const event of ['session/prompt', 'readback:mode=ask', 'readback:thought_level=xhigh']) {
    assert.equal(lines.filter(line => line === event).length, expected.length);
  }
  console.log('Three unique queued ACP deliveries, including lost receipt recovery without repost and explicit release after Stop');
}

export async function queue(context, restart) {
  const model = await until('queue catalog', async () => (await context.request('/api/model')).data.find(row => row.providerID === 'devin' && row.name === label));
  const state = restart ? JSON.parse(await readFile(join(context.home, 'queue-proof.json'), 'utf8')) : { attempts: [] };
  const controller = await startQueue(context, state.attempts);
  try {
    if (restart) await recover(context, controller, state);
    else await prepare(context, controller, model, state.attempts);
  } finally {
    await controller.stop();
  }
}
