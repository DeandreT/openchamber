import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import type { ForkSessionExecution } from './ForkSessionDialog';
import type { ProviderWithModelList } from '@/stores/config/types';
import type { SpaceEntry } from '@/lib/spaces/spaces-api';

const dom = new Window({ url: 'http://localhost' });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, SVGElement: dom.SVGElement,
  HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent, FocusEvent: dom.FocusEvent, DOMRect: dom.DOMRect, ShadowRoot: dom.ShadowRoot,
  getComputedStyle: dom.getComputedStyle.bind(dom), ResizeObserver: dom.ResizeObserver, MutationObserver: dom.MutationObserver,
  matchMedia: dom.matchMedia.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
})) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const [name, size] of [['clientHeight', 400], ['clientWidth', 380]] as const) {
  Object.defineProperty(dom.HTMLElement.prototype, name, {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('overlay-scrollbar-target') ? size : 0; },
  });
}
const offline = spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 503 }));
const { createRoot } = await import('react-dom/client');
const { ForkSessionDialog } = await import('./ForkSessionDialog');
const { RuntimeAPIProvider } = await import('@/contexts/RuntimeAPIProvider');
const { ThemeSystemProvider } = await import('@/contexts/ThemeSystemContext');
const { I18nProvider } = await import('@/lib/i18n');
const { createWebAPIs } = await import('../../../../web/src/api');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useAgentsStore } = await import('@/stores/useAgentsStore');
const { useSpacesStore } = await import('@/lib/spaces/spaces-store');
const { EXECUTION_FORK_DEFAULT_INSTRUCTIONS } = await import('@/lib/messages/executionMeta');
const apis = createWebAPIs();
const original = useConfigStore.getState();
const originalAgents = useAgentsStore.getState();
const originalSpaces = useSpacesStore.getState();
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
const directory = '/work/project';
const route = `local-${'a'.repeat(64)}`;
const provider = (id: string, modelID: string, name: string): ProviderWithModelList => ({
  id, name: id, activation: 'enabled', package: id === 'devin' ? 'aisdk:openchamber-devin' : id,
  models: [{
    id: modelID, modelID, name, providerID: id, enabled: true, status: 'active', time: { released: 0 },
    variants: [], cost: [], capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 1000, output: 100 },
    devin: id === 'devin' ? { modelID, label: name } : undefined,
  }],
});
const devin = provider('devin', route, 'Example High');
const ordinary = provider('ordinary', 'plain', 'Plain');
const confirmed: ForkSessionExecution[] = [];
const show = (projectDirectory = directory, worktree: string | null = null) => act(async () => root.render(
  <RuntimeAPIProvider apis={apis}><ThemeSystemProvider><I18nProvider>
    <ForkSessionDialog projectDirectory={projectDirectory} sourceSessionId="ses_source" worktreeProjectDirectory={worktree}
      onOpenChange={() => {}} onConfirm={execution => { confirmed.push(execution); }} />
  </I18nProvider></ThemeSystemProvider></RuntimeAPIProvider>,
));
const send = () => {
  const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Send');
  if (!button) throw new Error('Missing Send button');
  return button;
};
const clickSend = () => act(async () => { send().click(); });
const shortcut = () => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true })); });
const blocked = async () => {
  expect(send().disabled).toBe(true);
  await clickSend();
  await shortcut();
  expect(confirmed).toEqual([]);
};
const warning = 'This Devin selection is unavailable here.';
const expected = { providerID: 'devin', modelID: route, agent: 'build', variant: '', instructions: EXECUTION_FORK_DEFAULT_INSTRUCTIONS, createWorktree: false, runAsGoal: false };

beforeEach(() => {
  confirmed.length = 0;
  useAgentsStore.setState({ loadAgents: async () => true });
  useConfigStore.setState({
    activeDirectoryKey: directory, providers: [devin, ordinary], providersLoaded: true, agentsLoaded: true,
    directoryScoped: {}, currentProviderId: 'devin', currentModelId: route, currentVariant: undefined, currentAgentName: 'build',
    loadProviders: async () => {}, loadAgents: async () => true,
  });
});
afterEach(async () => {
  await act(async () => root.render(null));
  useConfigStore.setState(original, true);
  useSpacesStore.setState(originalSpaces, true);
  useAgentsStore.setState(originalAgents, true);
});
afterAll(async () => {
  await act(async () => root.unmount());
  offline.mockRestore();
  await dom.happyDOM.abort();
  dom.close();
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test('Devin blocks a new worktree or goal before either submit path and allows an ordinary same-folder send', async () => {
  const { useGitStore } = await import('@/stores/useGitStore');
  const before = useGitStore.getState();
  try {
    before.setActiveDirectory(directory);
    const state = useGitStore.getState().directories.get(directory);
    if (!state) throw new Error('Missing project');
    useGitStore.setState({ directories: new Map([[directory, { ...state, isGitRepo: true }]]), ensureStatus: async () => {} });
    await show(directory, directory);
    const options = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(options).toHaveLength(2);
    for (const option of options) {
      await act(async () => option.click());
      expect(document.body.textContent).toContain('stay in this directory');
      await blocked();
      await act(async () => option.click());
    }
    await clickSend();
    expect(confirmed).toEqual([expected]);
  } finally { await act(async () => useGitStore.setState(before, true)); }
});

test('loading, a missing route and another directory cannot replace the selection or send', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  useConfigStore.setState({ loadProviders: () => pending, currentVariant: 'default' });
  await show();
  await blocked();
  await act(async () => {
    useConfigStore.setState({ providers: [provider('devin', `local-${'b'.repeat(64)}`, 'Example High'), ordinary] });
    finish();
  });
  await blocked();
  expect(document.body.textContent).toContain(warning);
  await act(async () => useConfigStore.setState({ providers: [devin, ordinary] }));
  await show('/work/other');
  await blocked();
  await show();
  await shortcut();
  expect(confirmed).toEqual([{ ...expected, variant: 'default' }]);
});

test('an exact dialog choice still goes through the store check if the provider disappears before creation', async () => {
  const { useSessionUIStore } = await import('@/sync/session-ui-store');
  const { opencodeClient } = await import('@/lib/opencode/client');
  await show();
  await clickSend();
  expect(confirmed).toEqual([expected]);
  const read = spyOn(opencodeClient, 'getProvidersForConfig').mockResolvedValue({ providers: [], models: [] });
  const create = spyOn(useSessionUIStore.getState(), 'createSession').mockResolvedValue(null);
  const sendMessage = spyOn(useSessionUIStore.getState(), 'sendMessage').mockResolvedValue(undefined);
  try {
    const source = { directory, sessionId: 'ses_source', text: 'Plan' };
    await expect(useSessionUIStore.getState().createSessionFromAssistantMessage(source, confirmed[0])).rejects.toThrow(warning);
    expect(read.mock.calls).toEqual([[directory, { fresh: true }]]);
    expect(create).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  } finally {
    sendMessage.mockRestore();
    create.mockRestore();
    read.mockRestore();
  }
});

test('an incomplete Devin choice never takes the first model', async () => {
  useConfigStore.setState({ currentModelId: '' });
  await show();
  await blocked();
});

test('an empty choice skips Devin and still permits the ordinary fallback', async () => {
  useConfigStore.setState({ currentProviderId: '', currentModelId: '', providers: [devin] });
  await show();
  await blocked();
  await act(async () => useConfigStore.setState({ providers: [devin, ordinary] }));
  await clickSend();
  expect(confirmed).toEqual([{ ...expected, providerID: 'ordinary', modelID: 'plain' }]);
});

test('a lost space grant blocks both submit paths until the same choice is available again', async () => {
  const id = 'a1b2c3d4e5f6';
  const target = `/spaces/${id}/app`;
  const entry: SpaceEntry = {
    id, directory: target, state: 'running', name: 'Test', projectDirectory: directory, projectFolder: { path: directory, found: true },
    placeId: 'docker', machine: null, stoppedIdle: false, step: null, failure: null, network: { mode: 'allowlist', domains: [] },
    grants: ['ordinary', 'devin'].map(provider => ({ kind: 'model', id: provider, provider, upstream: 'https://example.test/', source: { kind: 'env', name: 'KEY' }, url: 'http://gatekeeper:8080/model' })),
    access: 'granted', needsAccess: [], accessFailures: [], damage: null, setup: null,
  };
  useConfigStore.setState({ activeDirectoryKey: target });
  const setAccess = (needsAccess: string[]) => act(async () => { useSpacesStore.setState({ journey: new Map([[id, { ...entry, needsAccess }]]) }); });
  await setAccess([]);
  await show(target);
  expect(send().disabled).toBe(false);
  await setAccess(['devin']);
  await blocked();
  expect(document.body.textContent).toContain(warning);
  await setAccess([]);
  await clickSend();
  expect(confirmed).toEqual([expected]);
});

const pick = async (label: string) => {
  const trigger = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-trigger"]');
  if (!trigger) throw new Error('Missing model trigger');
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 }));
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0 }));
    trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    trigger.click();
  });
  const row = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.includes(label));
  if (!row) throw new Error(`Missing model ${label}`);
  await act(async () => row.click());
};

test('unsupported effort stays blocked until the user explicitly reselects the model', async () => {
  useConfigStore.setState({ currentVariant: 'extra' });
  await show();
  await blocked();
  expect(document.body.textContent).toContain('extra');
  expect(document.body.textContent).toContain(warning);
  await pick('Example High');
  await clickSend();
  expect(confirmed).toEqual([expected]);
});

test('provider loss waits for a deliberate replacement before Ctrl+Enter can submit', async () => {
  await show();
  await act(async () => useConfigStore.setState({ providers: [ordinary] }));
  await blocked();
  expect(document.body.textContent).toContain(warning);
  await pick('Plain');
  await shortcut();
  expect(confirmed).toEqual([{ ...expected, providerID: 'ordinary', modelID: 'plain' }]);
});
