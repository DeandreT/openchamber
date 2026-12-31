import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { submission, send } from './submission.mjs';

export async function barrier(home) {
  const dir = join(home, 'barrier');
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-barrier', version: '0.0.0', type: 'module', exports: { '.': './index.js' } }));
  await writeFile(join(dir, 'index.js'), `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
export default { id: 'fixture-barrier', setup: async ctx => {
  await ctx.session.hook('prompt', async event => {
    if (!existsSync(new URL('./' + event.messageID, import.meta.url))) return;
    writeFileSync(new URL('./held', import.meta.url), event.messageID);
    const until = Date.now() + 15000;
    while (!existsSync(new URL('./released-' + event.messageID, import.meta.url))) {
      if (Date.now() > until) throw Error('Barrier timed out');
      await delay(20);
    }
  });
} };`);
  return dir;
}

export async function composerStop({ origin, headers }, sessionID, transport = fetch) {
  const client = OpenCode.make({ baseUrl: origin.origin, headers, fetch: async (input, init) => {
    const wire = new Request(input, init);
    assert.equal(wire.method, 'POST');
    assert.equal(wire.url, `${origin.origin}/api/session/${sessionID}/interrupt?resume=true`);
    assert.equal(await wire.clone().text(), '');
    return transport(wire);
  } });
  return client.session.interrupt({ sessionID, resume: true });
}

export async function interruptBeforeInbox(context, client, route, calls) {
  const pins = [];
  for (const resume of [false, true]) pins.push(await stalledPrompt(context, client, route, calls, resume));
  await writeFile(join(context.home, 'retry.json'), JSON.stringify(pins));
}

async function stalledPrompt(context, client, route, calls, resume) {
  const { request, home } = context;
  const pin = await submission(request, route, 'forbidden-before-inbox');
  const dir = join(home, 'barrier');
  await writeFile(join(dir, pin.id), '');
  const rejected = assert.rejects(request(`${route}/prompt`, pin), /prompt: [45]\d\d/);
  const until = Date.now() + 10000;
  while (await readFile(join(dir, 'held'), 'utf8').catch(() => '') !== pin.id) {
    assert.ok(Date.now() < until, 'Prompt never entered the barrier');
    await delay(30);
  }
  const inbox = () => client.session.inbox.list({ sessionID: pin.metadata.openchamberDevin.sessionID });
  assert.deepEqual(await inbox(), []);
  try {
    if (resume) await composerStop(context, pin.metadata.openchamberDevin.sessionID);
    else await request(`${route}/interrupt`, {});
  } finally {
    await writeFile(join(dir, 'released-' + pin.id), '');
    await rejected;
  }
  await assert.rejects(request(`${route}/prompt`, pin), /prompt: [45]\d\d/);
  assert.deepEqual(await inbox(), []);
  assert.deepEqual((await request(`${route}/message`)).data, []);
  assert.ok(!(await calls()).includes('session/prompt'));
  return pin;
}

async function compactRefused(client, sessionID, state, staged) {
  await assert.rejects(client.session.compact({ sessionID }));
  assert.deepEqual(await state(), staged);
  await assert.rejects(client.session.command({ sessionID, name: 'compact', text: '' }));
  assert.deepEqual(await state(), staged);
}

export async function heldRewind(client, sessionID, messageID, { request, control }) {
  await client.session.revert.stage({ sessionID, messageID, files: false });
  const state = async () => ({ revert: (await client.session.get({ sessionID })).revert,
    history: (await request(`/api/session/${sessionID}/message`)).data,
    inbox: await client.session.inbox.list({ sessionID }), prompts: control.fixtureCalls() });
  const staged = await state();
  assert.equal(staged.revert.messageID, messageID);
  assert.equal((await client.session.get({ sessionID })).model.providerID, 'fixture');
  await compactRefused(client, sessionID, state, staged);
  console.log('Ordinary provider with held input preserved rewind');
}

export async function restart({ request, home, origin, headers }) {
  const client = OpenCode.make({ baseUrl: origin.origin, headers });
  const pins = JSON.parse(await readFile(join(home, 'retry.json'), 'utf8'));
  assert.equal(pins.length, 2);
  const { sessionID } = pins[0].metadata.openchamberDevin;
  const route = `/api/session/${sessionID}`;
  await writeFile(join(home, 'fixture-scenario'), 'representative-low');
  const until = Date.now() + 30000;
  while (!(await request('/api/model')).data.some(model => model.providerID === 'devin')) {
    assert.ok(Date.now() < until);
    await delay(100);
  }
  const users = async () => (await request(`${route}/message`)).data.filter(row => row.type === 'user');
  const before = await users();
  assert.equal(before.length, 2);
  for (const pin of pins) await assert.rejects(request(`${route}/prompt`, pin), /prompt: [45]\d\d/);
  assert.deepEqual(await users(), before);
  await send(request, route, 'next');
  while ((await request(`${route}/message`)).data[0]?.type !== 'idle' || (await users()).length !== 3) {
    assert.ok(Date.now() < until);
    await delay(100);
  }
  const messageID = (await users())[0].id;
  await client.session.revert.stage({ sessionID, messageID, files: false });
  const state = async () => ({ revert: (await client.session.get({ sessionID })).revert,
    history: (await request(`${route}/message`)).data, inbox: await client.session.inbox.list({ sessionID }),
    prompts: (await readFile(join(home, 'calls.txt'), 'utf8')).split('\n').filter(line => line === 'session/prompt').length });
  const staged = await state();
  assert.equal(staged.revert.messageID, messageID);
  assert.equal(staged.history[0].type, 'idle');
  assert.ok(!staged.history[0].error);
  assert.equal(staged.history.filter(row => row.type === 'assistant' && row.content.some(part => part.text === 'Fresh input only')).length, 3);
  await compactRefused(client, sessionID, state, staged);
  console.log('Composer and default Stop before inbox survived managed restart, fresh ID succeeded, both compact paths preserved rewind');
}
