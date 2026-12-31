import assert from 'node:assert/strict';
import { send } from './submission.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function session(request, project, home, model) {
  const log = async () => (await fs.readFile(path.join(home, 'calls.txt'), 'utf8')).trim().split('\n');
  const start = (await log()).length;
  const calls = async () => (await log()).slice(start);
  const created = await request('/api/session', {
    location: { directory: project }, title: 'Managed Devin smoke', agent: 'build', model: { providerID: 'devin', id: model.id },
    permissions: [
      ...['provider.use', 'openchamber'].map(action => ({ action, resource: '*', effect: 'allow' })),
      { action: 'read', resource: '*', effect: 'ask' },
    ],
  });
  const id = created.data?.id ?? created.id;
  assert.ok(id);
  const route = `/api/session/${id}`;
  const stored = await request(route);
  const selection = (stored.data ?? stored).model;
  assert.equal(selection.providerID, 'devin');
  assert.equal(selection.id, model.id);
  assert.equal(selection.variant, 'default');
  const wait = async (description, ready, expectError = false) => {
    const limit = Date.now() + 45000;
    let state;
    do {
      const messages = (await request(`${route}/message`)).data;
      state = messages.map(item => [item.type, item.finish, item.error?.type].filter(Boolean).join(':')).join(', ');
      const error = messages[0]?.type === 'idle' && messages[0].error;
      assert.ok(!messages.some(item => item.type === 'synthetic'), `Unexpected synthetic prompt: ${description}`);
      if (error && !expectError) throw Error(`${description}: ${error.message}; fixture operations ${(await calls()).join(', ')}`);
      if (await ready(messages)) return;
      await delay(150);
    } while (Date.now() < limit);
    throw Error(`Timeout waiting for ${description} (${state}); fixture operations ${(await calls()).join(', ')}`);
  };
  return { calls, id, route, wait };
}

export async function turns(request, project, home, model, control, scenario, display) {
  await fs.writeFile(path.join(home, 'fixture-scenario'), scenario);
  const { calls, id, route, wait } = await session(request, project, home, model);
  await display.before(id, model);
  await send(request, route, 'projects');
  await wait('tool result', messages => messages.some(item => item.type === 'idle') && messages.some(item =>
    item.type === 'assistant' && item.finish === 'stop' && item.content.some(part => part.type === 'tool' && part.name === 'openchamber')
    && item.content.filter(part => part.type === 'text').map(part => part.text).join('') === `Project: ${control.id}`));
  assert.ok(control.callers.includes(id));
  const messages = (await request(`${route}/message`)).data;
  const user = messages.find(item => item.type === 'user' && item.text === 'projects');
  const assistant = messages.find(item => item.type === 'assistant');
  assert.ok(user?.id && assistant?.id);
  await display.after(id, model, user.id, assistant.id);
  await send(request, route, 'block');
  await wait('partial reply', messages => JSON.stringify(messages).includes('Waiting for interruption'));
  await request(`${route}/interrupt`, {});
  await wait('ACP cancellation', async messages => messages[0]?.type === 'idle' && (await calls()).includes('session/cancel'));
  await nextInput(request, route, wait, 'confirmed stop');
  await display.history(id, model, user.id);
  const records = await calls();
  const proof = scenario === 'literal'
    ? ['readback:mode=ask', 'readback:model=fixture-xhigh']
    : ['readback:mode=ask', 'readback:model=fixture', 'readback:thought_level=xhigh'];
  const configured = scenario === 'representative'
    ? ['session/set_config_option', 'readback:mode=ask', 'readback:model=gemini-4-neon-high', 'readback:thought_level=xhigh']
    : proof.flatMap(value => ['session/set_config_option', value]);
  assert.deepEqual(records.filter(name => /^(session\/|tool-|readback:)/.test(name)), [
    'session/new', ...configured, 'session/prompt', 'tool-offered', 'tool-complete',
    'session/load', ...configured, 'session/prompt', 'session/cancel',
    'session/load', ...configured, 'session/prompt',
  ]);
  console.log(`Managed Devin ${scenario} selector, Ask, tool and reload passed`);
  const ids = records.filter(name => name.startsWith('acp-id:'));
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1);
}

export async function refusals(request, project, home, fixture, neon) {
  for (const [scenario, failed, model] of [
    ['unsafe', 'mode=accept-edits', fixture], ['mismatch', 'thought_level=medium', fixture],
    ['label', 'label-mismatch', fixture], ['representative-mismatch', 'ignored-xhigh=high', neon],
  ]) {
    await fs.writeFile(path.join(home, 'fixture-scenario'), scenario);
    const { calls, route, wait } = await session(request, project, home, model);
    await send(request, route, 'projects');
    await wait(scenario, messages => messages[0]?.type === 'idle' && messages[0].error, true);
    const records = await calls();
    assert.ok(records.includes(`readback:${failed}`));
    assert.deepEqual(records.filter(name => ['session/new', 'session/load', 'session/prompt'].includes(name)), ['session/new']);
    console.log(`Managed Devin ${scenario} refused before prompt`);
  }
  await fs.writeFile(path.join(home, 'fixture-scenario'), 'literal');
}

async function nextInput(request, route, wait, text) {
  await send(request, route, text === 'text-refusal' ? 'next-after-refusal' : 'next');
  await wait(`next after ${text}`, messages => messages[0]?.type === 'idle' && messages.some(item =>
    item.type === 'assistant' && item.finish === 'stop' && item.content.some(part => part.text === 'Fresh input only')));
}

async function stopBeforeDispatch(request, project, home, model) {
  await fs.writeFile(path.join(home, 'fixture-scenario'), 'hold-model');
  const { calls, route, wait } = await session(request, project, home, model);
  await send(request, route, 'stopped-before-dispatch');
  await wait('model setter', async () => (await calls()).includes('holding-model'));
  await request(`${route}/interrupt`, {});
  await wait('pre-dispatch stop', messages => messages[0]?.type === 'idle');
  assert.ok(!(await calls()).includes('session/prompt'));
  await fs.writeFile(path.join(home, 'fixture-scenario'), 'literal');
  await nextInput(request, route, wait, 'pre-dispatch stop');
  const records = await calls();
  assert.deepEqual(records.filter(name => ['session/new', 'session/load', 'session/prompt'].includes(name)),
    ['session/new', 'session/load', 'session/prompt']);
  assert.equal(new Set(records.filter(name => name.startsWith('acp-id:'))).size, 1);
}

export async function regressions(request, project, home, model, control) {
  await fs.writeFile(path.join(project, 'approval.txt'), 'Fixture');
  for (const text of ['truncated', 'truncated-empty', 'thought', 'empty', 'refusal', 'text-refusal']) {
    const { calls, route, wait } = await session(request, project, home, model);
    await send(request, route, text);
    const refusal = text.endsWith('refusal');
    const finish = text.startsWith('truncated') ? 'length' : refusal ? 'content-filter' : 'stop';
    await wait(text, messages => messages[0]?.type === 'idle' && messages.some(item => item.type === 'assistant' && item.finish === finish), refusal);
    await nextInput(request, route, wait, text);
    const records = await calls();
    if (text === 'text-refusal') {
      assert.deepEqual(records.filter(name => ['refusal-text-sent', 'fresh-only'].includes(name)), ['refusal-text-sent', 'fresh-only']);
      assert.equal(records.filter(name => name.startsWith('acp-id:')).length, 2);
    }
    assert.deepEqual(records.filter(name => ['session/new', 'session/load', 'session/prompt'].includes(name)),
      ['session/new', 'session/prompt', 'session/load', 'session/prompt']);
    assert.equal(new Set(records.filter(name => name.startsWith('acp-id:'))).size, 1);
    console.log(`Managed Devin ${text} followed by fresh input passed`);
  }
  await stopBeforeDispatch(request, project, home, model);
  for (const text of ['mcp-decline', 'decline', 'interrupt', 'feedback', 'approve']) {
    const { calls, id, route, wait } = await session(request, project, home, model);
    await send(request, route, text);
    const pending = async () => (await request('/api/permission/request')).data.find(item => item.sessionID === id);
    await wait(`${text} approval`, pending);
    const approval = await pending();
    if (text === 'interrupt') {
      await request(`${route}/interrupt`, {});
    } else {
      const reply = { decision: text === 'approve' ? 'once' : 'reject' };
      if (text === 'feedback') reply.message = 'Use ./docs instead.';
      await request(`${route}/permission/${approval.id}/reply`, reply);
    }
    const settled = { approve: 'grant-confirmed', feedback: 'correction-received', interrupt: 'session/cancel', decline: 'post-denial-blocked', 'mcp-decline': 'post-denial-blocked' };
    const completed = text === 'feedback' || text === 'approve';
    await wait(`${text} settlement`, async messages => messages[0]?.type === 'idle' && !await pending()
      && (await calls()).includes(settled[text]), !completed);
    const records = await calls();
    if (completed) {
      assert.ok(records.includes(settled[text]));
      assert.ok(!records.includes('session/cancel'));
    } else {
      assert.ok(records.includes('session/cancel'));
      if (text !== 'interrupt') {
        assert.ok(records.includes('post-denial-blocked'));
        assert.ok(!control.callers.includes(id));
      }
    }
    assert.deepEqual(records.filter(name => ['session/new', 'session/load', 'session/prompt'].includes(name)), ['session/new', 'session/prompt']);
    console.log(`Managed Devin ${text} passed`);
  }
  const log = (await fs.readFile(path.join(home, 'calls.txt'), 'utf8')).split('\n');
  const ids = log.filter(name => name.startsWith('acp-id:'));
  assert.equal(new Set(ids).size, log.filter(name => name === 'session/new').length);
}
