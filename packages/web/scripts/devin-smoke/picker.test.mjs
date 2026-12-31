import { realpathSync } from 'node:fs';
import { expect, test } from 'vitest';
import { directoryEnvironment } from '@/stores/test-support/directoryEnvironment';
import { readDevinCatalog } from '../../server/lib/devin/catalog/index.ts';
import { pickerRPC } from '../../server/lib/devin/display.ts';
import { createDevinPicker } from '../../server/lib/devin/picker.ts';
import { confirmationID, journalOwner, saveBinding } from '../../server/lib/devin/journal.ts';
import { listing } from './options.mjs';
import { verifyPicker } from './picker.mjs';

const directory = realpathSync(process.cwd());
const environment = directoryEnvironment({ home: '/workspace', lastDirectory: directory, fakeTimers: false });
const { readConfirmedDevinTurn, readDevinPicker, readSelectedDevinModel } = await import('@/lib/opencode/devin');

test('the scoped UI client reads the host display schema through the OpenCode SDK', async () => {
  const location = { directory };
  const catalog = await readDevinCatalog(directory, 'fixture', async op => op === 'models'
    ? JSON.stringify(listing) : 'Logged in\nEmail: fixture@example.invalid\nTeam ID: fixture-team');
  const provider = { id: 'devin', activation: 'enabled', package: 'aisdk:openchamber-devin' };
  const models = catalog.choices.map(({ route, label }) => ({ id: route.modelID, modelID: route.modelID,
    name: label, enabled: true, providerID: 'devin', package: provider.package, variants: [] }));
  const choice = catalog.choices.find(item => item.label === 'Gemini 4 Neon XHigh');
  const { modelID } = choice.route;
  const session = { id: 'ses_fixture', location, projectID: 'project', agent: 'build', model: { providerID: 'devin', id: modelID } };
  let saved;
  const handlers = createDevinPicker(catalog, {
    directory, projectID: session.projectID, active: () => true, check: async () => {},
    provider: async () => ({ location, data: provider }), models: async () => ({ location, data: models }),
    session: async () => session, storage: { get: async key => key === `devin-v1/${session.id}` ? saved : undefined },
  });
  const requests = [];
  const exchange = async (url, init) => {
    const request = new Request(url, init);
    const method = url.pathname.split('/').at(-1);
    requests.push([url.pathname, request.method, realpathSync(decodeURIComponent(request.headers.get('x-opencode-directory')))]);
    const spec = pickerRPC.methods[method];
    const params = spec.input.parse((await request.json()).input);
    const output = await handlers[method](params, { signal: request.signal });
    if (method === 'picker') verifyPicker(output, models);
    return Response.json({ output: spec.output.parse(output) });
  };
  environment.respond(exchange);
  const result = await readDevinPicker(directory, provider, models);
  expect(requests).toEqual([['/api/rpc/openchamber.devin/picker', 'POST', directory]]);
  expect(result.status).toBe('ready');
  expect(result.data.map(item => item.devin.modelID)).toEqual(models.map(item => item.id));
  const current = () => result.data.find(item => item.id === modelID).devin;
  const selected = { modelID, label: choice.label };
  expect(await readSelectedDevinModel(directory, session.id)).toEqual({ version: 1, revision: result.revision, selected });
  const confirmed = id => readConfirmedDevinTurn(directory, session.id, id, current);
  expect(await confirmed('msg_fixture')).toEqual({ status: 'ready', data: null });
  const { revision, scope } = catalog;
  const owner = journalOwner(directory, session.id, JSON.stringify([undefined, session.projectID, undefined]), session.agent, scope);
  saved = { ...saveBinding({ ...choice, revision, scope }), owner, confirmations: [confirmationID(owner, revision, modelID, 'msg_fixture')],
    selectors: [{ id: 'mode', category: 'mode', value: 'ask', label: 'Ask' }, { id: 'model', category: 'model', value: 'gemini-4-neon-high', label: 'Gemini 4 Neon' },
      { id: 'thought_level', category: 'thought_level', value: 'xhigh', label: 'XHigh' }],
    status: 'pending', messageID: 'msg_fixture', history: [], calls: [], acp: 'fixture', reply: null };
  expect(await confirmed('msg_fixture')).toEqual({ status: 'ready', data: selected });
  expect(await confirmed('msg_other')).toEqual({ status: 'ready', data: null });
});
