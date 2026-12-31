import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OpenCode } from '@opencode/client';
import { fusionLabel } from './options.mjs';

const digest = /^[0-9a-f]{64}$/;
const lead = { input: 3, cachedInput: 0.15, output: 15 };
const metadata = new Map([
  ['Fixture XHigh', { family: 'Fixture', context: 100000, output: 8000, cost: lead }],
  ['Gemini 4 Neon High', { family: 'Gemini 4 Neon' }],
  ['Gemini 4 Neon XHigh', { family: 'Gemini 4 Neon', cost: lead }],
  [fusionLabel, { family: 'Fusion', cost: { ...lead, sidekick: { input: 0.5, cachedInput: 0.05, output: 2.5 } } }],
]);
const display = model => ({ modelID: model.id, label: model.name });

export function verifyPicker(output, models) {
  assert.match(output.revision, digest);
  assert.deepEqual(Object.keys(output).sort(), ['choices', 'revision', 'version']);
  assert.equal(output.version, 1);
  assert.equal(output.choices.length, metadata.size);
  assert.equal(new Set(models.map(model => model.id)).size, metadata.size);
  const families = new Map();
  for (const [name, { family, ...details }] of metadata) {
    const model = models.find(row => row.name === name);
    assert.ok(model?.enabled && model.providerID === 'devin' && model.type !== 'image');
    assert.equal(model.package, 'aisdk:openchamber-devin');
    assert.deepEqual(model.variants, []);
    assert.match(model.id, /^local-[0-9a-f]{64}$/);
    assert.equal(model.id, model.modelID);
    const row = output.choices.find(item => item.modelID === model.id);
    assert.match(row.family.id, digest);
    if (!families.has(family)) families.set(family, row.family.id);
    assert.deepEqual(row, { ...display(model), ...details, family: { id: families.get(family), label: family } });
  }
  assert.equal(new Set(families.values()).size, families.size);
}

export function displayChecks(origin, headers, project, home) {
  const client = OpenCode.make({ baseUrl: origin.origin, headers, fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) });
  const options = () => ({ signal: AbortSignal.timeout(5000) });
  const read = async (method, input = {}) => (await client.rpc.call({
    rpcID: 'openchamber.devin', method, input: { version: 1, ...input },
  }, options())).output;
  const state = async () => {
    const sessions = await client.session.list({ limit: 100 }, options());
    const calls = await readFile(join(home, 'calls.txt'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    return { sessions: sessions.data.map(item => item.id).sort(), calls };
  };
  const readonly = async check => {
    const before = await state();
    await check();
    assert.deepEqual(await state(), before, 'Display RPC started CLI work or changed sessions');
  };
  let revision;
  let previous;
  const confirm = async (sessionID, messageID, confirmed) => {
    assert.deepEqual(await read('confirmed', { sessionID, messageID }), { version: 1, confirmed });
  };
  return {
    catalog: models => readonly(async () => {
      const provider = await client.provider.get({ providerID: 'devin' }, options());
      assert.equal(provider.location.directory, project);
      assert.equal(provider.data.id, 'devin');
      assert.equal(provider.data.package, 'aisdk:openchamber-devin');
      assert.equal(provider.data.activation, 'enabled');
      const output = await read('picker');
      verifyPicker(output, models);
      assert.deepEqual(await read('picker'), output);
      revision = output.revision;
    }),
    before: (sessionID, model) => readonly(async () => {
      assert.deepEqual(await read('selected', { sessionID }), { version: 1, revision, selected: display(model) });
      await confirm(sessionID, previous?.messageID ?? 'msg_missing', null);
    }),
    after: (sessionID, model, messageID, assistantID) => readonly(async () => {
      await confirm(sessionID, messageID, display(model));
      await confirm(sessionID, assistantID, null);
      if (previous) await confirm(previous.sessionID, messageID, null);
      previous = { sessionID, messageID };
    }),
    history: (sessionID, model, messageID) => readonly(() => confirm(sessionID, messageID, display(model))),
    sessionDenied: sessionID => readonly(async () => {
      const denied = error => error.type === 'rpc.internal';
      await assert.rejects(read('selected', { sessionID }), denied);
      await assert.rejects(read('confirmed', { sessionID, messageID: previous.messageID }), denied);
    }),
    denied: (registered = false) => readonly(async () => {
      const { sessionID, messageID } = previous ?? { sessionID: 'ses_missing', messageID: 'msg_missing' };
      const denied = error => registered ? error.type === 'rpc.internal' : ['rpc.unavailable', 'rpc.method_not_found'].includes(error.type);
      await assert.rejects(read('picker'), denied);
      await assert.rejects(read('selected', { sessionID }), denied);
      await assert.rejects(read('confirmed', { sessionID, messageID }), denied);
    }),
  };
}
