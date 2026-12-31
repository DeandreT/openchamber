import { beforeEach, expect, test } from 'bun:test';
import { directoryEnvironment } from '../test-support/directoryEnvironment';

const active = '/workspace/a';
const second = '/workspace/b';
const environment = directoryEnvironment({ home: '/workspace', lastDirectory: active });
const route = `local-${'a'.repeat(64)}`;
const label = 'Example High';
const choice = { modelID: route, label, family: { id: 'c'.repeat(64), label: 'Example' }, cost: { input: 2, output: 4 } };
const display = { version: 1, revision: 'b'.repeat(64), choices: [choice] };
const provider = { id: 'devin', name: 'Devin', activation: 'enabled', package: 'aisdk:openchamber-devin' };
const ordinary = { ...provider, id: 'other', name: 'Other', package: 'ordinary' };
const requests: { path: string; directory: string; body: unknown }[] = [];
let visible = [provider, ordinary];
let respond = async () => Response.json({ output: display });

environment.respond(async (url, init) => {
  const path = url.pathname;
  if (path === '/api/plugin') return Response.json({ data: [{ source: { type: 'builtin' }, features: {}, state: { status: 'active' } }] });
  if (path === '/api/location') return Response.json({ directory: active, project: { directory: active } });
  if (path === '/api/session') return Response.json({ data: [] });
  if (path === '/api/provider') return Response.json({ data: visible });
  if (path === '/api/model/default') return Response.json({ data: null });
  if (path === '/api/model') return Response.json({ data: visible.map(item => {
    const id = item.id === 'devin' ? route : 'normal';
    return { id, modelID: id, name: label, providerID: item.id, package: item.package, enabled: true, variants: [], cost: [],
      capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 1000, output: 100 } };
  }) });
  if (path.startsWith('/api/rpc/')) {
    const directory = decodeURIComponent(new Headers(init?.headers).get('x-opencode-directory') ?? '');
    requests.push({ path, directory, body: JSON.parse(String(init?.body)) });
    return respond();
  }
  return Response.json({});
});

const { useConfigStore, selectIsModelMissingFromCatalog } = await import('../useConfigStore');
const { useEnterprisePolicyStore } = await import('../useEnterprisePolicyStore');
const { switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
const { opencodeClient } = await import('@/lib/opencode/client');
const { getConfirmedDevinTurn } = useConfigStore.getState();
const { resolveDefaultAgentModelSelection } = await import('./selectionResolution');
const { markConfigCatalogStale } = await import('./catalogLifecycle');
const state = useConfigStore.getState;
const load = (directory = active) => state().loadProviders({ directory });
const current = () => state().providers.find(item => item.id === 'devin')?.models[0];

beforeEach(() => {
  useEnterprisePolicyStore.setState({ enterpriseMode: false });
  useConfigStore.setState({ activeDirectoryKey: active, directoryScoped: {}, providers: [], isConnected: false,
    currentProviderId: '', currentModelId: '', currentVariant: undefined, selectionSource: 'auto', settingsDefaultsLoaded: true });
  visible = [provider, ordinary];
  requests.length = 0;
  respond = async () => Response.json({ output: display });
});

test('the active location makes one scoped picker request, joins by exact route and keeps unknown limits absent', async () => {
  await Promise.all([load(), load(), load(second)]);
  expect(requests).toEqual([{ path: '/api/rpc/openchamber.devin/picker', directory: active, body: { input: { version: 1 } } }]);
  expect(current()?.devin).toEqual(choice);
  expect(state().getModelMetadata('devin', route)?.limit?.context).toBeUndefined();
  expect(state().directoryScoped[second]?.providers.map(item => item.id)).toEqual(['other']);
  expect(state().currentProviderId).toBe('other');
  await state().activateDirectory(second);
  expect(state().directoryScoped[active]?.providers.map(item => item.id)).toEqual(['other']);
  await load(second);
  expect(requests.at(-1)?.directory).toBe(second);
});

test('ordinary, disabled, external and enterprise catalogs do not make picker calls', async () => {
  for (visible of [[ordinary], [{ ...provider, activation: 'disabled' }, ordinary], [{ ...provider, package: 'external' }, ordinary]]) {
    await load();
    expect(state().providers.map(item => item.id)).toEqual(['other']);
  }
  visible = [provider, ordinary];
  useEnterprisePolicyStore.setState({ enterpriseMode: true });
  await load();
  expect(requests).toEqual([]);
  expect(current()).toBeUndefined();
});

test('no implicit selection when Devin is the only provider, even on an explicit provider switch', async () => {
  visible = [provider];
  await load();
  expect(state().currentModelId).toBe('');
  state().setProvider('devin');
  expect(state().currentModelId).toBe('');
  state().setModel(route);
  state().setCurrentVariant('unsupported');
  await load();
  expect(state()).toMatchObject({ currentModelId: route, currentVariant: 'unsupported' });
  visible = [];
  await load();
  expect(selectIsModelMissingFromCatalog(state(), active, 'devin', route)).toBe(true);
  expect(state()).toMatchObject({ currentModelId: route, currentVariant: 'unsupported' });
});

test('unavailable or mismatched metadata preserves explicit selection and unrelated models', async () => {
  await load();
  useConfigStore.setState({ currentProviderId: 'devin', currentModelId: route, currentVariant: 'unsupported' });
  for (const output of [null, { ...display, version: 2 }, { ...display, choices: [choice, choice] },
    { ...display, choices: [{ ...choice, label: 'Mismatch' }] }, { ...display, choices: [{ ...choice, cost: { input: -1, output: 0 } }] }]) {
    respond = async () => output ? Response.json({ output }) : new Response(null, { status: 403 });
    await load();
    expect(state().providers.map(item => item.id)).toEqual(['other']);
    expect(selectIsModelMissingFromCatalog(state(), active, 'devin', route)).toBe(true);
    expect(state()).toMatchObject({ currentProviderId: 'devin', currentModelId: route, currentVariant: 'unsupported' });
  }
  expect(resolveDefaultAgentModelSelection({ agents: [], providers: state().providers, catalogLoaded: true,
    projectDefaultModel: `devin/${route}`, projectDefaultVariant: 'unsupported', settingsDefaultModel: 'other/normal',
    fallbackPrefs: { hiddenModels: [], lastSelectedModel: undefined, lastPickedHere: false, settingsDefaultsLoaded: true },
  })).toMatchObject({ providerId: 'devin', modelId: route, variant: 'unsupported' });
});

for (const change of ['credential', 'project', 'roundTrip', 'invalidate', 'enterprise', 'endpoint'] as const) test(`late picker reply after ${change} change is retired`, async () => {
  let notify = () => {};
  let release = () => {};
  const started = new Promise<void>(resolve => { notify = resolve; });
  const reply = new Promise<void>(resolve => { release = resolve; });
  respond = async () => { notify(); await reply; return Response.json({ output: display }); };
  const pending = load();
  await started;
  if (change === 'credential') markConfigCatalogStale('credential', active);
  if (change === 'project' || change === 'roundTrip') await state().activateDirectory(second);
  if (change === 'roundTrip') await state().activateDirectory(active);
  if (change === 'invalidate') state().invalidateProviderCache(active);
  if (change === 'enterprise') useEnterprisePolicyStore.setState({ enterpriseMode: true });
  if (change === 'endpoint') {
    switchRuntimeEndpoint({ apiBaseUrl: 'https://second.test', runtimeKey: 'second' });
    opencodeClient.reconnectToRuntimeBaseUrl();
  }
  release();
  await pending;
  expect(current()).toBeUndefined();
  expect(state().directoryScoped[active]?.providers.some(item => item.id === 'devin')).not.toBe(true);
});

test('confirmation uses the submitted user message and distinguishes absence from failure', async () => {
  await load();
  const confirmed = { modelID: route, label };
  for (const value of [confirmed, null]) {
    respond = async () => Response.json({ output: { version: 1, confirmed: value } });
    expect(await getConfirmedDevinTurn(active, 'ses_1', 'msg_1', route)).toEqual({ status: 'ready', data: value });
    expect(requests.at(-1)).toEqual({ path: '/api/rpc/openchamber.devin/confirmed', directory: active,
      body: { input: { version: 1, sessionID: 'ses_1', messageID: 'msg_1' } } });
  }
  const unavailable = { status: 'unavailable' };
  respond = async () => Response.json({ output: display });
  expect(await getConfirmedDevinTurn(active, 'ses_1', 'msg_1', route)).toEqual(unavailable);
  respond = async () => Response.json({ output: { version: 1, confirmed: { ...confirmed, label: 'Different' } } });
  expect(await getConfirmedDevinTurn(active, 'ses_1', 'msg_1', route)).toEqual(unavailable);
  const before = requests.length;
  expect(await getConfirmedDevinTurn(second, 'ses_1', 'msg_1', route)).toEqual(unavailable);
  markConfigCatalogStale('credential', active);
  expect(await getConfirmedDevinTurn(active, 'ses_1', 'msg_1', route)).toEqual(unavailable);
  expect(requests.length).toBe(before);
});
