import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { inheritedDenies } from '../../server/lib/openchamber-sessions/owned-workers.ts';
import { session } from './turns.mjs';
import { submission, send } from './submission.mjs';

const forbidden = 'forbidden-context\nforbidden-text';
const ordinary = { providerID: 'fixture', id: 'lead' };
const clientFor = ({ origin, headers }) => OpenCode.make({ baseUrl: origin.origin, headers });

async function catalog(request) {
  const deadline = Date.now() + 45000;
  do {
    const models = (await request('/api/model')).data;
    if (models.some(row => row.providerID === 'devin')) return models;
    await delay(150);
  } while (Date.now() < deadline);
  throw Error('Missing managed catalog');
}

export async function operator(context) {
  const { request, project } = context;
  await catalog(request);
  const client = clientFor(context);
  const owner = await client.session.create({ location: { directory: project }, title: 'Operator policy', agent: 'plan', model: ordinary });
  assert.equal(owner.agent, 'plan');
  const rules = await inheritedDenies(client, owner.id, project);
  assert.ok(rules.some(rule => rule.action === 'openchamber_report' && rule.effect === 'deny' && rule.resource === '*'));
}

export async function pins(context) {
  const { request, project, home } = context;
  const models = await catalog(request);
  const low = models.find(row => row.name === 'Gemini 4 Neon Low');
  const high = models.find(row => row.name === 'Gemini 4 Neon High');
  const { route, wait, calls } = await session(request, project, home, low);
  const pin = await submission(request, route, forbidden);
  const stamp = pin.metadata.openchamberDevin;
  const post = body => request(`${route}/prompt`, body);
  const changed = fields => ({ ...pin, metadata: { openchamberDevin: { ...stamp, ...fields } } });
  for (const body of [{ text: forbidden }, changed({ messageID: 'msg_wrong' }), changed({ agent: 'plan' }),
    changed({ revision: '0'.repeat(64) }), { ...pin, files: [{ uri: 'data:text/plain;base64,dGVzdA==', name: 'input.txt' }] }]) {
    await assert.rejects(post(body), /prompt: [45]\d\d/);
  }
  await assert.rejects(request(`${route}/synthetic`, { text: forbidden, resume: false }), /synthetic: [45]\d\d/);
  assert.deepEqual(await clientFor(context).session.inbox.list({ sessionID: stamp.sessionID }), []);
  assert.deepEqual((await request(`${route}/message`)).data, []);
  const fresh = async count => {
    await send(request, route, 'next');
    await wait('clean Low', rows => rows[0]?.type === 'idle' && rows.filter(row => row.type === 'assistant' && row.content.some(part => part.text === 'Fresh input only')).length === count);
  };
  await (await import('./race.mjs')).interruptBeforeInbox(context, clientFor(context), route, calls);
  await fresh(1);
  const switchTo = model => request(`${route}/model`, { model: { providerID: 'devin', id: model.id } });
  await switchTo(high);
  await assert.rejects(submission(request, route, forbidden), /selected: [45]\d\d/);
  await assert.rejects(post(changed({ modelID: high.id })), /prompt: [45]\d\d/);
  await switchTo(low);
  await fresh(2);
  assert.equal((await calls()).filter(row => row === 'readback:thought_level=low').length, 2);
  assert.deepEqual((await calls()).filter(row => row.startsWith('low:')), ['low:next', 'low:next']);
  assert.doesNotMatch(JSON.stringify((await request(`${route}/message`)).data), /forbidden/);
  console.log('Managed missing, stale, wrong agent, file and incompatible High refused; clean Low resumed');
  await promotion(context, models.find(row => row.name === 'Fixture XHigh'));
}

async function promotion(context, fixture) {
  const { request, project, home, control } = context;
  const client = clientFor(context);
  for (const change of ['stop', 'agent', 'model']) {
    await writeFile(join(home, 'fixture-scenario'), 'hold-model');
    const { route, id, wait, calls } = await session(request, project, home, fixture);
    await send(request, route, 'stopped-before-dispatch');
    await wait('pause before dispatch', async () => (await calls()).includes('holding-model'));
    const queued = await submission(request, route, forbidden);
    await request(`${route}/prompt`, { ...queued, delivery: change === 'stop' ? 'steer' : 'queue' });
    const inbox = () => client.session.inbox.list({ sessionID: id });
    assert.ok((await inbox()).some(row => row.id === queued.id));
    if (change === 'agent') await request(`${route}/agent`, { agent: 'plan' });
    if (change === 'model') await request(`${route}/model`, { model: ordinary });
    await request(`${route}/interrupt`, {});
    await wait('settled interruption', rows => rows[0]?.type === 'idle', true);
    await writeFile(join(home, 'fixture-scenario'), 'literal');
    if (change !== 'stop') {
      assert.ok((await inbox()).some(row => row.id === queued.id));
      await client.session.inbox.update({ sessionID: id, inboxID: queued.id, delivery: 'steer' });
      await wait('refused promotion', rows => rows[0]?.type === 'idle' && rows[0].error && rows.some(row => row.id === queued.id), true);
    }
    assert.equal((await inbox()).length, 0);
    assert.equal(control.fixtureCalls(), 0);
    assert.ok(!(await calls()).includes('session/prompt'));
    if (change === 'agent') await request(`${route}/agent`, { agent: 'build' });
    const plain = change === 'model';
    const reply = plain ? 'Ordinary reply' : 'Fresh input only';
    const sent = plain ? await request(`${route}/prompt`, { text: 'ordinary-provider-check' }) : await send(request, route, 'next');
    const freshID = sent.data?.id ?? sent.id;
    assert.ok(freshID);
    await wait(`clean ${change} reply`, rows => {
      const index = rows.findIndex(row => row.id === freshID);
      if (index < 1 || rows[0].type !== 'idle') return false;
      assert.ok(!rows[0].error, rows[0].error?.message);
      assert.ok(rows.slice(0, index).some(row => row.content?.some(part => part.text === reply)));
      return true;
    }, true);
    if (plain) await (await import('./race.mjs')).heldRewind(client, id, freshID, context);
    console.log(`Managed ${change} promotion guard and clean follow-up passed`);
  }
}
