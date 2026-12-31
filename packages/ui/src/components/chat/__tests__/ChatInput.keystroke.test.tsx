import { startCountingRenders, stopCountingRenders } from '@/test/componentRenders';
import { afterAll, expect, spyOn, test } from 'bun:test';
import { plugin } from 'bun';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import type { RuntimeAPIs } from '@/lib/api/types';
import type { Session } from '@/lib/opencode/model';
import { AUTO_MODEL_ID, AUTO_PROVIDER_ID } from '@/lib/routing/autoModel';
import type { EditorView as CodeMirrorView } from '@codemirror/view';
import type { Root } from 'react-dom/client';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser,
  Window: browser.Window,
  document: browser.document,
  navigator: browser.navigator,
  localStorage: browser.localStorage,
  sessionStorage: browser.sessionStorage,
  Node: browser.Node,
  Text: browser.Text,
  Element: browser.Element,
  HTMLElement: browser.HTMLElement,
  HTMLInputElement: browser.HTMLInputElement,
  HTMLTextAreaElement: browser.HTMLTextAreaElement,
  HTMLFormElement: browser.HTMLFormElement,
  Range: browser.Range,
  Selection: browser.Selection,
  DocumentFragment: browser.DocumentFragment,
  Event: browser.Event,
  KeyboardEvent: browser.KeyboardEvent,
  MouseEvent: browser.MouseEvent,
  FocusEvent: browser.FocusEvent,
  InputEvent: browser.InputEvent,
  CustomEvent: browser.CustomEvent,
  MutationObserver: browser.MutationObserver,
  ResizeObserver: browser.ResizeObserver,
  IntersectionObserver: browser.IntersectionObserver,
  matchMedia: browser.matchMedia.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
  cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
  customElements: browser.customElements,
  HTMLDivElement: browser.HTMLDivElement,
  HTMLSpanElement: browser.HTMLSpanElement,
  SVGElement: browser.SVGElement,
  ShadowRoot: browser.ShadowRoot,
  CSSStyleSheet: browser.CSSStyleSheet,
  DOMParser: browser.DOMParser,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// Nothing typed here reaches a server; settings retain the admitted project. A settings save's
// answer can land mid-test, and the client applies it to the stores; a 204 applies nothing.
spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost/').pathname;
  if (path === '/api/config/settings' && init?.method === 'PUT') return new Response(null, { status: 204 });
  if (path === '/api/config/settings') return Response.json({ projects: [{ id: 'project', path: '/workspace' }] });
  if (path.endsWith('/location')) {
    return Response.json({ directory: '/workspace', project: { id: 'project', directory: '/workspace', canonical: '/workspace' } });
  }
  if (path.endsWith('/session')) return Response.json({ data: [] });
  return Response.json({});
});

// Vite-only module forms the composer's import graph reaches.
plugin({
  name: 'composer-keystroke-vite-modules',
  setup(build) {
    // A load transform, as the sibling tests do it, and never an onResolve into a namespace of
    // its own: Bun keeps transpiled files in a cache on disk that every test process shares, and
    // a rewritten import specifier cached from this file broke every later file that imports
    // the rewritten module.
    build.onLoad({ filter: /useProviderLogo\.ts$/ }, ({ path }) => {
      const directory = resolve(dirname(path), '../assets/provider-logos');
      const logos = Object.fromEntries(readdirSync(directory).filter((name) => name.endsWith('.svg')).map((name) => [
        `../assets/provider-logos/${name}`, pathToFileURL(resolve(directory, name)).href,
      ]));
      return { contents: readFileSync(path, 'utf8').replace(/import\.meta\.glob<string>\([\s\S]*?\);/, `${JSON.stringify(logos)};`), loader: 'ts' };
    });
  },
});

const { act, Profiler } = await import('react');
const { createRoot } = await import('react-dom/client');
const { EditorView } = await import('@codemirror/view');
const { setLanguageContext } = await import('../composer/editor/composerLanguage');
const { I18nProvider } = await import('@/lib/i18n');
const { ThemeSystemProvider } = await import('@/contexts/ThemeSystemContext');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { ChatInput } = await import('../ChatInput');
const { SyncProvider } = await import('@/sync/sync-context');
const { useDirectoryStore, ensureHomeDirectoryResolved } = await import('@/stores/useDirectoryStore');
const { updateDesktopSettings } = await import('@/lib/persistence');
const { getSyncChildStores } = await import('@/sync/sync-refs');
const { OpenCode } = await import('@opencode/client');

const sdk = OpenCode.make({
  baseUrl: 'https://sync.test',
  fetch: async (request) => {
    const path = new URL(request instanceof Request ? request.url : request.toString()).pathname;
    if (path.endsWith('/event')) {
      return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
    }
    const body = path.endsWith('/location')
      ? { directory: '/workspace', project: { id: 'project', directory: '/workspace', canonical: '/workspace' } }
      : path.endsWith('/session/active') ? {}
      : { data: [] };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  },
});

// SAFETY: Mounting and typing read only the runtime descriptor and the
// source-control object's identity; no runtime API method is invoked.
const runtimeAPIs = { runtime: { platform: 'web', isDesktop: false, isVSCode: false }, sourceControl: {} } as RuntimeAPIs;

const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { useProjectsStore } = await import('@/stores/useProjectsStore');
useProjectsStore.setState({ projects: [{ id: 'project', path: '/workspace' }] });
const { dispatchPromptHistorySearch } = await import('../composer/state/promptHistorySearchRoute');
const { createInputHistoryIdentity, useInputHistoryStore } = await import('@/stores/useInputHistoryStore');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useContextStore } = await import('@/stores/contextStore');
const { useSelectionStore } = await import('@/sync/selection-store');
const { useMessageQueueStore } = await import('@/stores/messageQueueStore');
const { ChatColumnActionsContext, ChatColumnSessionContext } = await import('../chatColumnSession');
const { useConnectionRecoveryStore } = await import('@/components/connection/connectionRecovery');
const { startConnectionRecoveryWatch } = await import('@/components/connection/watchConnectionRecovery');
const { useServerAvailabilityStore } = await import('@/lib/serverAvailability');
const { waitForConnectionOrThrow } = await import('@/sync/session-actions');
const { opencodeClient } = await import('@/lib/opencode/client');
const { stopCurrentOperation } = await import('@/sync/prompt-take-back');

// Stands in for the window keydown listener that useKeyboardShortcuts installs
// for search_prompt_history: the combo match is the dispatcher's job, and the
// route it hands the event to is the real one the composer registers.
window.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key === 'ArrowUp' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    dispatchPromptHistorySearch(event);
  }
});

const KEYSTROKES = 20;

type TypingCost = {
  commits: number;
  renderMs: number;
  componentRenders: number;
  languageContextUpdates: number;
  rendersByComponent: Map<string, number>;
};

type ComposerRun = {
  commits: number;
  renderMs: number;
  languageContextUpdates: number;
  rendersByComponent: Map<string, number>;
};

/** Mounts a fresh composer, counts the renders `drive` causes, and unmounts it. */
const countComposerRenders = async (
  scenario: 'session' | 'draft',
  drive: (view: InstanceType<typeof EditorView>) => Promise<void>,
  probe?: React.ReactNode,
): Promise<ComposerRun> => {
  useDirectoryStore.setState({ currentDirectory: '/workspace' });
  useSessionUIStore.setState(scenario === 'session'
    ? { currentSessionId: 'ses_typing', currentSessionDirectory: '/workspace' }
    : {
        currentSessionId: null,
        currentSessionDirectory: null,
        newSessionDraft: { ...useSessionUIStore.getState().newSessionDraft, open: true, target: 'project', directoryOverride: '/workspace' },
      });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let commits = 0;
  let renderMs = 0;
  try {
    await act(async () => {
      root.render(
        <RuntimeAPIContext.Provider value={runtimeAPIs}>
          <ThemeSystemProvider>
            <I18nProvider>
              <SyncProvider sdk={sdk} directory="/workspace">
                <Profiler id="composer" onRender={(_id, _phase, actual) => { commits += 1; renderMs += actual; }}>
                  <ChatInput />
                  {probe}
                </Profiler>
              </SyncProvider>
            </I18nProvider>
          </ThemeSystemProvider>
        </RuntimeAPIContext.Provider>,
      );
    });
    await act(async () => {
      // Home discovery queues a settings echo that can otherwise land during typing.
      await ensureHomeDirectoryResolved();
      await updateDesktopSettings({});
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    const content = container.querySelector<HTMLElement>('.cm-content');
    const view = content ? EditorView.findFromDOM(content) : null;
    if (!view) throw new Error('The composer editor did not mount');

    let languageContextUpdates = 0;
    const update = view.update.bind(view);
    view.update = (transactions) => {
      if (transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setLanguageContext)))) {
        languageContextUpdates += 1;
      }
      update(transactions);
    };

    commits = 0;
    renderMs = 0;
    startCountingRenders();
    await drive(view);
    return { commits, renderMs, languageContextUpdates, rendersByComponent: stopCountingRenders() };
  } finally {
    stopCountingRenders();
    await act(async () => root.unmount());
    container.remove();
  }
};

/** Mounts a fresh composer, types KEYSTROKES characters, and reports the per-keystroke cost. */
const measureTyping = async (scenario: 'session' | 'draft'): Promise<TypingCost> => {
  const run = await countComposerRenders(scenario, async (view) => {
    for (let index = 0; index < KEYSTROKES; index += 1) {
      await act(async () => {
        view.dispatch({ changes: { from: view.state.doc.length, insert: 'a' }, userEvent: 'input.type' });
      });
    }
    // The instrument has to have fired: every keystroke reaches the editor.
    expect(view.state.doc.length).toBe(KEYSTROKES);
  });
  const componentRenders = [...run.rendersByComponent.values()].reduce((sum, count) => sum + count, 0);
  const cost: TypingCost = {
    commits: run.commits / KEYSTROKES,
    renderMs: run.renderMs / KEYSTROKES,
    componentRenders: componentRenders / KEYSTROKES,
    languageContextUpdates: run.languageContextUpdates,
    rendersByComponent: run.rendersByComponent,
  };
  console.log(`[${scenario}] commits/keystroke=${cost.commits} renderMs/keystroke=${cost.renderMs.toFixed(2)} componentRenders/keystroke=${cost.componentRenders} languageContextUpdates=${cost.languageContextUpdates}`);
  console.log([...run.rendersByComponent.entries()].map(([name, count]) => `${name}:${count / KEYSTROKES}`).sort().join(' '));
  return cost;
};

afterAll(() => {
  browser.close();
});

/**
 * Children of the composer that do not depend on the draft text. Each may
 * render once over the run, on the first keystroke, when the composer turns
 * from empty to sendable; never on every keystroke.
 *
 * Before this guard (same scenario, 20 keystrokes): an existing session
 * rendered 23 components and re-tokenized the editor's language context on
 * every keystroke; a new-session draft rendered 52 components per keystroke.
 * Then ChatInputComponent itself still rendered on every keystroke, because
 * the draft text was its state; the text now lives in `composerText`.
 */
const TEXT_INDEPENDENT_CHILDREN = [
  'ComposerFooterView',
  'ComposerAutocompletePopupsView',
  'PermissionDockView',
  'FormDockView',
  'BtwPanelView',
  'DraftTargetSelectorsView',
  'DraftPresetChipsView',
  'ReviewFlowDialogView',
  'QueuedMessagesStrip',
  'ComposerDictation',
  'SessionGoalObjectiveCounter',
];

const expectNothingFollowsTheText = (cost: TypingCost) => {
  // Once, when the first key makes the composer sendable.
  expect(cost.rendersByComponent.get('ChatInputComponent') ?? 0).toBe(1);
  expect(cost.languageContextUpdates).toBe(0);
  for (const name of TEXT_INDEPENDENT_CHILDREN) {
    // Paired with the name so a failure says which child followed the text.
    const renders = cost.rendersByComponent.get(name) ?? 0;
    expect([name, renders]).toEqual([name, Math.min(renders, 1)]);
  }
};

test('typing in an existing session re-renders the composer only on the first key', async () => {
  expectNothingFollowsTheText(await measureTyping('session'));
});

test('typing in a new-session draft re-renders the composer only on the first key', async () => {
  expectNothingFollowsTheText(await measureTyping('draft'));
});

const STREAMED_STEPS = 10;

const streamedSession = (updated: number): Session => ({
  id: 'ses_typing',
  projectID: 'project',
  directory: '/workspace',
  title: 'Streaming',
  time: { created: 1, updated },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
});

/**
 * A streamed step replaces the directory's session list (`session.updated`
 * moves `time.updated`); nothing the composer shows changes with it.
 *
 * Before this guard (same scenario, 10 steps): ChatInputComponent and the
 * editor rendered once per step, through the session list read for the
 * file-search directory.
 */
test('a streaming session updating its record does not re-render the composer', async () => {
  const run = await countComposerRenders('session', async () => {
    // The mounted provider's store, so read only once it is mounted.
    const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    await act(async () => { store.setState({ session: [streamedSession(1)] }); });
    startCountingRenders();
    for (let step = 2; step <= STREAMED_STEPS + 1; step += 1) {
      await act(async () => { store.setState({ session: [streamedSession(step)] }); });
    }
    // The stimulus has to have landed: the store holds the last step.
    expect(store.getState().session[0]?.time.updated).toBe(STREAMED_STEPS + 1);
  });
  expect(run.rendersByComponent.get('ChatInputComponent') ?? 0).toBe(0);
  expect(run.rendersByComponent.get('ComposerEditor') ?? 0).toBe(0);
});

test('the column ignores streaming timestamps and respects a legacy move pointer', async () => {
  const { useColumnPromptReadOnly } = await import('../column/useColumnPromptReadOnly');
  let observed: ReturnType<typeof useColumnPromptReadOnly> | undefined;
  let renders = 0;
  const PromptOwnershipProbe = () => {
    renders += 1;
    observed = useColumnPromptReadOnly({
      currentSessionId: 'ses_typing',
      effectiveSessionDirectory: '/workspace',
      readOnly: false,
    });
    return null;
  };
  await countComposerRenders('session', async () => {
    const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    await act(async () => { store.setState({ session: [streamedSession(1)] }); });
    expect(observed?.promptReadOnly).toBe(false);
    renders = 0;
    for (let step = 2; step <= STREAMED_STEPS + 1; step += 1) {
      await act(async () => { store.setState({ session: [streamedSession(step)] }); });
    }
    expect(store.getState().session[0]?.time.updated).toBe(STREAMED_STEPS + 1);
    expect(renders).toBe(0);

    await act(async () => {
      store.setState({ session: [{
        ...streamedSession(STREAMED_STEPS + 1),
        metadata: { openchamber: { movedTo: {
          nodeId: 'machine', machine: 'Build machine', sessionId: 'ses_moved', directory: '/checkout',
          key: '/nodes/machine/checkout', at: 20, sourceSessionId: 'ses_typing',
        } } },
      }] });
    });
    expect(observed?.promptReadOnly).toBe(true);
    expect(renders).toBe(1);
  }, <PromptOwnershipProbe />);
});

type MountedComposer = { container: HTMLDivElement; root: Root; view: CodeMirrorView };

const SEARCH_SESSION_ID = 'ses_prompt_history_search';
const PINNED_SESSION_ID = 'ses_pinned';

/** Mounts the composer on a fixed session (and a pinned column when asked) and sets its draft text to `draftText`. */
const mountComposer = async (draftText?: string, { pinned = false } = {}): Promise<MountedComposer> => {
  useDirectoryStore.setState({ currentDirectory: '/workspace' });
  useSessionUIStore.setState({ currentSessionId: SEARCH_SESSION_ID, currentSessionDirectory: '/workspace' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <RuntimeAPIContext.Provider value={runtimeAPIs}>
        <ThemeSystemProvider>
          <I18nProvider>
            <SyncProvider sdk={sdk} directory="/workspace">
              <ChatInput />
              {pinned && (
                <ChatColumnSessionContext.Provider value={{ sessionId: PINNED_SESSION_ID, directory: '/workspace' }}>
                  <ChatColumnActionsContext.Provider value={{ pinned: true, openSession: () => {}, openTimelineDialog: () => {}, focusInput: () => {} }}>
                    <div data-chat-column="pinned"><ChatInput /></div>
                  </ChatColumnActionsContext.Provider>
                </ChatColumnSessionContext.Provider>
              )}
            </SyncProvider>
          </I18nProvider>
        </ThemeSystemProvider>
      </RuntimeAPIContext.Provider>,
    );
  });
  await flushFrames();
  const content = container.querySelector<HTMLElement>('.cm-content');
  const view = content ? EditorView.findFromDOM(content) : null;
  if (!view) throw new Error('The composer editor did not mount');
  if (draftText !== undefined) {
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draftText } });
    });
  }
  return { container, root, view };
};

const unmountComposer = async (composer: MountedComposer) => {
  await act(async () => composer.root.unmount());
  composer.container.remove();
};

/** Lets pending animation frames and their scheduled focus work run. */
const flushFrames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

const keyEvent = (key: string, init: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });

const pressKey = async (target: Element, key: string, init: KeyboardEventInit = {}) => {
  await act(async () => {
    target.dispatchEvent(keyEvent(key, init));
  });
};

const planSwitch = 'Next message goes to Plan';
const planSelectedOnAuto = 'Selected agent: Plan';

const agentNotice = (container: Element): string | undefined => Array.from(container.querySelectorAll('[role="status"]'))
  .map((row) => row.textContent)
  .find((text) => text?.startsWith('Next message goes to') || text?.startsWith('Selected agent:')) ?? undefined;

const recordedAgent = (agent: string, id = SEARCH_SESSION_ID): Session => ({ ...streamedSession(1), id, agent });

test('the composer describes a pending pick and clears the notice when it matches the record', async () => {
  const composer = await mountComposer('');
  const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
  const selections = useSelectionStore.getState();
  const config = useConfigStore.getState();
  try {
    await act(async () => {
      store.setState({ session: [recordedAgent('build')] });
      useConfigStore.setState({ agents: [...config.agents, {
        id: 'review', name: 'review', displayName: 'Code Review', mode: 'primary', hidden: false,
        request: { settings: {}, headers: {}, body: {} }, permissions: [],
      }] });
      selections.pickSessionAgent(SEARCH_SESSION_ID, 'plan');
    });
    expect(agentNotice(composer.container)).toBe(planSwitch);

    await act(async () => { selections.pickSessionAgent(SEARCH_SESSION_ID, 'review'); });
    expect(agentNotice(composer.container)).toBe('Next message goes to Code Review');

    await act(async () => { selections.pickSessionAgent(SEARCH_SESSION_ID, 'build'); });
    expect(agentNotice(composer.container)).toBeUndefined();
  } finally {
    await unmountComposer(composer);
    selections.clearSessionSelections(SEARCH_SESSION_ID);
    useConfigStore.setState({ agents: config.agents });
  }
});

const withPendingPlanPick = async (check: (composer: MountedComposer) => Promise<void>) => {
  const composer = await mountComposer('');
  const config = useConfigStore.getState();
  const selections = useSelectionStore.getState();
  const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
  const { session_status } = store.getState();
  try {
    await act(async () => {
      store.setState({ session: [recordedAgent('build')], session_status: { [SEARCH_SESSION_ID]: { type: 'idle' } } });
    });
    await act(async () => { selections.pickSessionAgent(SEARCH_SESSION_ID, 'plan'); });
    expect(agentNotice(composer.container)).toBe(planSwitch);
    await check(composer);
  } finally {
    await unmountComposer(composer);
    store.setState({ session_status });
    selections.clearSessionSelections(SEARCH_SESSION_ID);
    useConfigStore.setState({
      currentProviderId: config.currentProviderId,
      currentModelId: config.currentModelId,
      currentAgentName: config.currentAgentName,
      agents: config.agents,
    });
  }
};

test('shell mode hides a pending agent switch', async () => {
  await withPendingPlanPick(async (composer) => {
    await pressKey(composer.view.contentDOM, '!');
    expect(agentNotice(composer.container)).toBeUndefined();
    await pressKey(composer.view.contentDOM, 'Escape');
    expect(agentNotice(composer.container)).toBe(planSwitch);
  });
});

test('Auto names the selected agent without promising where the next message goes', async () => {
  await withPendingPlanPick(async (composer) => {
    await act(async () => {
      useConfigStore.setState({ currentProviderId: AUTO_PROVIDER_ID, currentModelId: AUTO_MODEL_ID });
    });
    // Routing may still send the message to a category agent other than Plan.
    expect(agentNotice(composer.container)).toBe(planSelectedOnAuto);
    expect(composer.container.textContent).not.toContain('Next message');
  });
});

const replaceComposerText = (composer: MountedComposer, text: string) => act(async () => {
  composer.view.dispatch({ changes: { from: 0, to: composer.view.state.doc.length, insert: text } });
});

test('the queue notice describes a pending pick only when the follow-up carries it', async () => {
  await withPendingPlanPick(async (composer) => {
    const { followUpBehavior } = useMessageQueueStore.getState();
    const selections = useSelectionStore.getState();
    try {
      await act(async () => {
        useMessageQueueStore.setState({ followUpBehavior: 'queue' });
        useConfigStore.setState({ currentProviderId: 'fixture', currentModelId: 'fixture-model' });
        getSyncChildStores().ensureChild('/workspace', { bootstrap: false }).setState({
          session_status: { [SEARCH_SESSION_ID]: { type: 'busy' } },
        });
        selections.pickSessionAgent(SEARCH_SESSION_ID, 'review');
      });
      await replaceComposerText(composer, 'Follow-up question');
      expect(agentNotice(composer.container)).toBe('Next message goes to Review');

      await act(async () => { selections.pickSessionAgent(SEARCH_SESSION_ID, 'plan'); });
      expect(agentNotice(composer.container)).toBe(planSwitch);

      await act(async () => { useConfigStore.setState({ currentProviderId: '', currentModelId: '' }); });
      expect(agentNotice(composer.container)).toBeUndefined();

      await act(async () => {
        useConfigStore.setState({ currentProviderId: 'fixture', currentModelId: 'fixture-model', currentAgentName: 'plan' });
        selections.settleSessionAgentPick(SEARCH_SESSION_ID, 'plan');
      });
      expect(agentNotice(composer.container)).toBeUndefined();
    } finally {
      await act(async () => { useMessageQueueStore.setState({ followUpBehavior }); });
    }
  });
});

test('a local prompt command still shows the switch but an action does not', async () => {
  await withPendingPlanPick(async (composer) => {
    const { followUpBehavior } = useMessageQueueStore.getState();
    try {
      await act(async () => {
        useMessageQueueStore.setState({ followUpBehavior: 'queue' });
        useConfigStore.setState({ currentProviderId: 'fixture', currentModelId: 'fixture-model' });
        getSyncChildStores().ensureChild('/workspace', { bootstrap: false }).setState({
          session_status: { [SEARCH_SESSION_ID]: { type: 'busy' } },
        });
      });
      await replaceComposerText(composer, 'Follow-up question');
      expect(agentNotice(composer.container)).toBe(planSwitch);
      await replaceComposerText(composer, '/summary the next steps');
      expect(agentNotice(composer.container)).toBe(planSwitch);
      await replaceComposerText(composer, '/compact');
      expect(agentNotice(composer.container)).toBeUndefined();
      await replaceComposerText(composer, '/btw');
      expect(agentNotice(composer.container)).toBeUndefined();
    } finally {
      await act(async () => { useMessageQueueStore.setState({ followUpBehavior }); });
    }
  });
});

test('an existing BTW composer on Auto shows its own agent pick', async () => {
  await withPendingPlanPick(async (composer) => {
    const forkId = 'ses_btw_agent_notice';
    const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    const selections = useSelectionStore.getState();
    try {
      await act(async () => {
        useConfigStore.setState({
          currentProviderId: AUTO_PROVIDER_ID, currentModelId: AUTO_MODEL_ID,
          agents: ['build', 'plan'].map((name) => ({
            id: name, name, displayName: '', mode: 'primary', hidden: false,
            request: { settings: {}, headers: {}, body: {} }, permissions: [],
          })),
        });
        selections.pickSessionAgent(SEARCH_SESSION_ID, 'review');
        selections.pickSessionAgent(forkId, 'plan');
        store.setState({ session: [
          { ...recordedAgent('build', forkId), metadata: { openchamber: { kind: 'btw', originalSessionID: SEARCH_SESSION_ID } } },
          { ...recordedAgent('build'), metadata: { openchamber: { btwSessionID: forkId } } },
        ] });
      });
      expect(agentNotice(composer.container)).toBe(planSelectedOnAuto);
      await act(async () => { selections.pickSessionAgent(forkId, 'build'); });
      expect(agentNotice(composer.container)).toBeUndefined();
    } finally {
      await act(async () => { store.setState({ session: [recordedAgent('build')] }); });
      selections.clearSessionSelections(forkId);
    }
  });
});

test('an agent picked in a pinned column only changes the notice in that column', async () => {
  const composer = await mountComposer('', { pinned: true });
  const selections = useSelectionStore.getState();
  try {
    await act(async () => {
      getSyncChildStores().ensureChild('/workspace', { bootstrap: false }).setState({
        session: [recordedAgent('build', PINNED_SESSION_ID), recordedAgent('build')],
      });
      selections.pickSessionAgent(PINNED_SESSION_ID, 'plan');
    });
    const pinned = composer.container.querySelector('[data-chat-column="pinned"]');
    if (!pinned) throw new Error('The pinned composer did not mount');
    expect(agentNotice(pinned)).toBe(planSwitch);
    for (const column of Array.from(composer.container.children)) {
      if (column !== pinned) expect(agentNotice(column)).toBeUndefined();
    }
  } finally {
    await unmountComposer(composer);
    selections.clearSessionSelections(PINNED_SESSION_ID);
  }
});

test('a pinned composer shows that sending its saved choice will switch the agent without a pick', async () => {
  const composer = await mountComposer('', { pinned: true });
  const selections = useSelectionStore.getState();
  try {
    await act(async () => {
      getSyncChildStores().ensureChild('/workspace', { bootstrap: false }).setState({
        session: [recordedAgent('build', PINNED_SESSION_ID), recordedAgent('build')],
      });
      selections.saveSessionAgentSelection(PINNED_SESSION_ID, 'plan');
    });
    expect(selections.getSessionAgentPick(PINNED_SESSION_ID)).toBeNull();
    const pinned = composer.container.querySelector('[data-chat-column="pinned"]');
    if (!pinned) throw new Error('The pinned composer did not mount');
    expect(agentNotice(pinned)).toBe(planSwitch);
  } finally {
    await unmountComposer(composer);
    selections.clearSessionSelections(PINNED_SESSION_ID);
  }
});

test('a newly opened session hides the old global agent until its selection is reconciled', async () => {
  const composer = await mountComposer('');
  const { currentAgentName } = useConfigStore.getState();
  const { hasHydrated } = useContextStore.getState();
  const selections = useSelectionStore.getState();
  try {
    await act(async () => {
      useContextStore.setState({ hasHydrated: false });
      selections.clearSessionSelections(SEARCH_SESSION_ID);
      useConfigStore.setState({ currentAgentName: 'plan' });
      getSyncChildStores().ensureChild('/workspace', { bootstrap: false }).setState({ session: [recordedAgent('build')] });
    });
    expect(useConfigStore.getState().currentAgentName).toBe('plan');
    expect(agentNotice(composer.container)).toBeUndefined();

    await act(async () => { useContextStore.setState({ hasHydrated: true }); });
    expect(useConfigStore.getState().currentAgentName).toBe('build');
    expect(agentNotice(composer.container)).toBeUndefined();

    await act(async () => { useConfigStore.getState().setAgent('plan', { keepModel: true }); });
    expect(selections.getSessionAgentPick(SEARCH_SESSION_ID)).toBeNull();
    expect(agentNotice(composer.container)).toBe(planSwitch);
  } finally {
    await unmountComposer(composer);
    selections.clearSessionSelections(SEARCH_SESSION_ID);
    useConfigStore.setState({ currentAgentName });
    useContextStore.setState({ hasHydrated });
  }
});

const openPromptHistorySearch = (composer: MountedComposer) => pressKey(composer.view.contentDOM, 'ArrowUp', { ctrlKey: true });

const searchInput = (composer: MountedComposer) => composer.container.querySelector<HTMLInputElement>('[data-prompt-history-search-input]');

/** Seeds the global bucket the composer reads for ordinary and searched recall; the newest entry is the last one. */
const seedGlobalHistory = (text: string) => {
  const identity = createInputHistoryIdentity(getRuntimeKey(), '/workspace', SEARCH_SESSION_ID);
  if (!identity) throw new Error('No input history identity for the test runtime');
  useInputHistoryStore.getState().applyScope('global');
  useInputHistoryStore.getState().appendSubmissions(identity, [{ text, attachmentKeys: [], restorableAttachments: [] }]);
};

test('Escape closes the history search and returns focus to the composer', async () => {
  const composer = await mountComposer('draft text');
  try {
    await openPromptHistorySearch(composer);
    const input = searchInput(composer);
    if (!input) throw new Error('The history search did not open');
    expect(document.activeElement === input).toBe(true);
    await pressKey(input, 'Escape');
    await flushFrames();
    expect(searchInput(composer) === null).toBe(true);
    expect(composer.view.hasFocus).toBe(true);
    expect(composer.view.state.doc.toString()).toBe('draft text');
  } finally {
    await unmountComposer(composer);
  }
});

test('reopening the history search before the closing focus frame runs keeps the new search focused', async () => {
  const composer = await mountComposer('draft text');
  try {
    await openPromptHistorySearch(composer);
    const first = searchInput(composer);
    if (!first) throw new Error('The history search did not open');
    // Synchronous act: both commits land before any timer, so the close's
    // deferred composer focus is still pending when the search reopens.
    act(() => { first.dispatchEvent(keyEvent('Escape')); });
    act(() => { composer.view.contentDOM.dispatchEvent(keyEvent('ArrowUp', { ctrlKey: true })); });
    const reopened = searchInput(composer);
    if (!reopened) throw new Error('The history search did not reopen');
    await flushFrames();
    // Identity checks, not toBe: a failing DOM-node diff prints the whole tree.
    expect(searchInput(composer) === reopened).toBe(true);
    expect(document.activeElement === reopened).toBe(true);
    expect(composer.view.state.doc.toString()).toBe('draft text');
  } finally {
    await unmountComposer(composer);
  }
});

test('reopening the history search after picking a prompt keeps the new search focused', async () => {
  seedGlobalHistory('older prompt');
  const composer = await mountComposer('');
  try {
    await openPromptHistorySearch(composer);
    const input = searchInput(composer);
    if (!input) throw new Error('The history search did not open');
    act(() => { input.dispatchEvent(keyEvent('Enter')); });
    expect(composer.view.state.doc.toString()).toBe('older prompt');
    // Reopen in the same synchronous turn as the pick, before its focus frame.
    act(() => { composer.view.contentDOM.dispatchEvent(keyEvent('ArrowUp', { ctrlKey: true })); });
    const reopened = searchInput(composer);
    if (!reopened) throw new Error('The history search did not reopen');
    await flushFrames();
    expect(searchInput(composer) === reopened).toBe(true);
    expect(document.activeElement === reopened).toBe(true);
    expect(composer.view.state.doc.toString()).toBe('older prompt');
  } finally {
    await unmountComposer(composer);
  }
});

test('a picked prompt with CRLF line breaks leaves the caret at the end of the editor text', async () => {
  seedGlobalHistory('first\r\nsecond');
  const composer = await mountComposer('');
  try {
    await openPromptHistorySearch(composer);
    const input = searchInput(composer);
    if (!input) throw new Error('The history search did not open');
    await pressKey(input, 'Enter');
    await flushFrames();
    const end = composer.view.state.doc.length;
    expect(composer.view.state.doc.toString()).toBe('first\nsecond');
    expect(composer.view.state.selection.main.head).toBe(end);
    expect(composer.view.state.selection.main.empty).toBe(true);
    expect(composer.view.hasFocus).toBe(true);
  } finally {
    await unmountComposer(composer);
  }
});

/** Types `text` one key at a time, each key a transaction of its own, as the keyboard does. */
const typeKeys = (view: CodeMirrorView, text: string) => {
  for (const char of text) {
    const end = view.state.doc.length;
    view.dispatch({ changes: { from: end, insert: char }, selection: { anchor: end + 1 }, userEvent: 'input.type' });
  }
};

test('parallel Enter and Send keep a Devin draft in a different directory', async () => {
  const { useUIStore } = await import('@/stores/useUIStore');
  const { useMultiRunStore } = await import('@/stores/useMultiRunStore');
  const projects = useProjectsStore.getState();
  const config = useConfigStore.getState();
  const { currentSessionId, currentSessionDirectory, newSessionDraft } = useSessionUIStore.getState();
  const launch = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockResolvedValue(null);
  try {
    await countComposerRenders('draft', async view => {
      await act(async () => {
        useProjectsStore.setState({ projects: [{ id: 'project', path: '/workspace' }], activeProjectId: 'project' });
        useConfigStore.setState({ currentProviderId: 'devin', currentModelId: 'neon' });
        useUIStore.getState().requestParallelComposer('full draft');
      });
      await flushFrames();
      const more = document.querySelector<HTMLButtonElement>('[aria-label="Run neon one more time"]');
      expect(more).not.toBeNull();
      await act(async () => more?.click());
      await act(async () => {
        useProjectsStore.setState({ projects: [{ id: 'project', path: '/other' }], activeProjectId: 'project' });
        useSessionUIStore.setState({ newSessionDraft: { ...useSessionUIStore.getState().newSessionDraft, directoryOverride: '/other' } });
      });
      const send = document.querySelector<HTMLButtonElement>('[aria-label="Start parallel runs (2)"]');
      expect(send).not.toBeNull();
      await act(async () => { send?.click(); view.contentDOM.dispatchEvent(keyEvent('Enter')); });
      await flushFrames();
      expect(launch).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe('full draft');
    });
  } finally {
    launch.mockRestore();
    useSessionUIStore.setState({ currentSessionId, currentSessionDirectory, newSessionDraft });
    useConfigStore.setState(config, true);
    useProjectsStore.setState(projects, true);
  }
});

test('pinned Send uses only its own row, blocks duplicate text and preserves edits during take-back', async () => {
  const { getMessageQueueKey, createMessageQueueTarget } = await import('@/stores/messageQueueStore');
  const { getRuntimeKey } = await import('@/lib/runtime-switch');
  const modelID = `local-${'b'.repeat(64)}`;
  const config = useConfigStore.getState();
  const queue = useMessageQueueStore.getState();
  const { newSessionDraft, sendMessage } = useSessionUIStore.getState();
  const sent: string[] = [];
  useSessionUIStore.setState({ newSessionDraft: { ...newSessionDraft, open: false }, sendMessage: async text => { sent.push(text); } });
  const composer = await mountComposer('');
  const target = createMessageQueueTarget(SEARCH_SESSION_ID, '/workspace', getRuntimeKey());
  if (!target) throw new Error('Expected a session queue');
  const key = getMessageQueueKey(target);
  const pin = { phase: 'queued' as const, label: 'Gemini Neon · XHigh', holdReason: 'stopped' as const, canEdit: true, canRemove: true, canSend: true, canReorder: true };
  const row = { id: 'pin', createdAt: 1, text: 'already queued', content: 'already queued', devin: pin, sendConfig: { providerID: 'devin', modelID, agent: 'build' } };
  const actions: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(done => { release = done; });
  const button = (name: string) => [...composer.container.querySelectorAll('button')].find(item => item.textContent === name);
  try {
    await act(async () => {
      useConfigStore.setState({ currentProviderId: 'devin', currentModelId: modelID, currentAgentName: 'build', currentVariant: undefined });
      useMessageQueueStore.setState({ queuedMessages: { [key]: [row] },
        sendDevinQueued: async (_, id) => { actions.push(`deliver:${id}`); },
        takeForSend: async () => { actions.push('bulk'); return []; },
        popToInput: async (_, id, signal) => {
          actions.push(`edit:${id}`);
          await barrier;
          if (signal?.aborted) { actions.push('aborted'); return null; }
          return row;
        },
      });
    });
    await flushFrames();
    expect(composer.container.textContent).toContain(pin.label);
    await act(async () => { button('send')?.click(); button('send')?.click(); });
    expect(actions).toEqual(['deliver:pin']);
    await act(async () => { button('edit')?.click(); });
    await act(async () => { typeKeys(composer.view, 'already queued '); });
    await act(async () => { release(); });
    await flushFrames();
    expect(actions).toEqual(['deliver:pin', 'edit:pin', 'aborted']);
    const send = () => composer.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
    const warning = () => composer.container.querySelector('[role="alert"]')?.textContent;
    expect(send()?.disabled).toBe(false);
    expect(warning()).toBeFalsy();
    const pending = { ...row, id: 'second', clientKey: 'second', devin: { ...pin, phase: 'pending' as const, holdReason: 'checking-admission' as const,
      canSend: false, canEdit: false, canReorder: false } };
    await act(async () => useMessageQueueStore.setState({ queuedMessages: { [key]: [row, pending] } }));
    expect(warning()).toContain('Checking delivery');
    await act(async () => {
      useConfigStore.setState({ currentProviderId: 'ordinary', currentModelId: 'ordinary-model' });
      useMessageQueueStore.setState({ queuedMessages: { [key]: [row, { ...pending, devin: { ...pending.devin, phase: 'unknown', holdReason: 'outcome-unknown' } }] } });
    });
    expect(warning()).toContain('Delivery unconfirmed');
    expect(send()?.disabled).toBe(true);
    await act(async () => { composer.view.contentDOM.dispatchEvent(keyEvent('Enter')); });
    expect(composer.view.state.doc.toString()).toBe('already queued ');
    expect(actions).toHaveLength(3);
    await act(async () => useMessageQueueStore.setState({ queuedMessages: { [key]: [row] } }));
    expect(warning()).toBeFalsy();
    expect(send()?.disabled).toBe(false);
    expect(sent).toEqual([]);
    await act(async () => { composer.view.contentDOM.dispatchEvent(keyEvent('Enter')); });
    await flushFrames();
    expect(sent.map(text => text.trim())).toEqual(['already queued']);
    expect(actions).toHaveLength(3);
  } finally {
    release();
    await unmountComposer(composer);
    useSessionUIStore.setState({ newSessionDraft, sendMessage });
    useConfigStore.setState(config, true);
    useMessageQueueStore.setState(queue, true);
  }
});

for (const outcome of ['preflight', 'refused', 'unknown', 'accepted', 'quota', 'edit-here', 'draft-quota', 'send-shown', 'send-away', 'send-edited']) {
  test(`busy Devin preserves a fast conflicting draft through ${outcome} and reopen`, async () => {
    const { readChatDraft, writeChatDraft } = await import('@/lib/chatDraftPersistence');
    const { getMessageQueueKey } = await import('@/stores/messageQueueStore');
    const { DevinQueuePreflightError } = await import('@/stores/messageQueueDevin');
    const { flushDeferredStorage } = await import('@/stores/utils/safeStorage');
    const { toast } = await import('@/components/ui');
    const modelID = `local-${'a'.repeat(64)}`;
    const config = useConfigStore.getState();
    const queue = useMessageQueueStore.getState();
    const { newSessionDraft, sendMessage } = useSessionUIStore.getState();
    const origin = { directory: '/workspace', runtimeKey: getRuntimeKey(), sessionId: SEARCH_SESSION_ID };
    const key = getMessageQueueKey(origin);
    const feedback = spyOn(toast, 'error');
    const writes: string[] = [];
    let sends = 0;
    let fail!: () => void;
    const response = new Promise<void>((_, reject) => { fail = () => reject(new Error('send refused')); });
    useSessionUIStore.setState({ newSessionDraft: { ...newSessionDraft, open: false }, sendMessage: async () => { sends++; await response; } });
    writeChatDraft(origin, 'initial', []);
    let composer = await mountComposer();
    const directory = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    const { session, session_status } = directory.getState();
    const storage = window.localStorage;
    const disk = storage.setItem;
    try {
      await act(async () => {
        directory.setState({ session: [{ ...recordedAgent('build'), model: { providerID: 'devin', id: modelID } }],
          session_status: { [SEARCH_SESSION_ID]: { type: 'busy' } } });
        useConfigStore.setState({ currentProviderId: 'devin', currentModelId: modelID, currentAgentName: 'build', currentVariant: undefined });
        useMessageQueueStore.setState({ followUpBehavior: 'queue', addToQueue: async (_, input) => {
          if (outcome === 'preflight') throw new DevinQueuePreflightError(new Error('scope changed'));
          writes.push(input.content);
          if (outcome === 'refused' || outcome === 'edit-here' || outcome.startsWith('send-')) throw Object.assign(new Error('refused'), { status: 409 });
          if (outcome === 'unknown') throw new Error('lost receipt');
        } });
      });
      await flushFrames();
      expect(composer.view.state.doc.toString()).toBe('initial');
      if (outcome !== 'draft-quota') writeChatDraft(origin, 'peer work', []);
      flushDeferredStorage();
      const blockedKey = outcome === 'draft-quota' ? 'openchamber.chatDrafts.v2' : 'message-queue-store';
      if (outcome.endsWith('quota')) Object.defineProperty(storage, 'setItem', { configurable: true, value: (name: string, value: string) => {
        if (name === blockedKey) throw new Error('quota');
        disk.call(storage, name, value);
      } });
      await act(async () => {
        composer.view.dispatch({ changes: { from: 0, to: 7, insert: 'my quick edit' } });
        composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
      });
      const expected = outcome === 'preflight' || outcome.endsWith('quota') ? [] : ['my quick edit'];
      expect(writes).toEqual(expected);
      expect(composer.view.state.doc.toString()).toBe(outcome === 'accepted' ? 'peer work' : 'my quick edit');
      if (outcome !== 'accepted') expect(feedback.mock.calls.at(-1)?.[0]).toContain(outcome === 'unknown' ? 'Delivery unconfirmed' : 'Not queued');
      const direct = outcome.startsWith('send-');
      const recoveredText = outcome === 'send-edited' ? 'later work\n\nmy quick edit' : 'my quick edit';
      if (direct) {
        await act(async () => {
          directory.setState({ session_status: { [SEARCH_SESSION_ID]: { type: 'idle' } } });
        });
        await flushFrames();
        await act(async () => { composer.view.contentDOM.dispatchEvent(keyEvent('Enter')); });
        await flushFrames();
        expect(sends).toBe(1);
        expect(writes).toEqual(expected);
        expect(composer.view.state.doc.toString()).toBe('');
        if (outcome === 'send-edited') await act(async () => { typeKeys(composer.view, 'later work'); });
        if (outcome === 'send-away') {
          await act(async () => useSessionUIStore.setState({ currentSessionId: 'other-chat', currentSessionDirectory: '/workspace' }));
          await flushFrames();
        }
        window.dispatchEvent(new Event('pagehide'));
        await act(async () => { fail(); });
        await flushFrames();
        expect(composer.view.state.doc.toString()).toBe(outcome === 'send-away' ? '' : recoveredText);
      }
      if (outcome === 'edit-here') {
        const edit = [...composer.container.querySelectorAll('button')].find(button => button.textContent === 'edit');
        await act(async () => { edit?.click(); });
        await flushFrames();
        expect(composer.view.state.doc.toString()).toBe('peer work\n\nmy quick edit');
      }
      if (outcome === 'draft-quota') {
        expect(readChatDraft(origin).text).toBe('initial');
        Object.defineProperty(storage, 'setItem', { configurable: true, writable: true, value: disk });
      }
      window.dispatchEvent(new Event('pagehide'));
      const persisted = outcome === 'edit-here' ? 'peer work\n\nmy quick edit' : outcome === 'draft-quota' ? 'my quick edit' : 'peer work';
      expect(readChatDraft(origin).text).toBe(persisted);
      Object.defineProperty(storage, 'setItem', { configurable: true, writable: true, value: disk });
      await unmountComposer(composer);
      flushDeferredStorage();
      await useMessageQueueStore.persist.rehydrate();
      composer = await mountComposer();
      expect(composer.view.state.doc.toString()).toBe(persisted);
      const rows = useMessageQueueStore.getState().quarantinedLegacyMessages[key] ?? [];
      const recovered = outcome === 'accepted' || outcome === 'edit-here' || outcome === 'draft-quota';
      expect(rows.map(row => row.content)).toEqual(recovered ? [] : [recoveredText]);
      expect(useMessageQueueStore.getState().getSendableQueue(origin)).toEqual([]);
      if (!recovered && outcome !== 'unknown') {
        const edit = [...composer.container.querySelectorAll('button')].find(button => button.textContent === 'edit');
        expect(edit).toBeDefined();
        await act(async () => { edit?.click(); });
        await flushFrames();
        expect(composer.view.state.doc.toString()).toBe(`peer work\n\n${recoveredText}`);
      }
      expect(writes).toEqual(expected);
      expect(sends).toBe(direct ? 1 : 0);
    } finally {
      Object.defineProperty(storage, 'setItem', { configurable: true, writable: true, value: disk });
      feedback.mockRestore();
      await unmountComposer(composer);
      writeChatDraft(origin, '', []);
      directory.setState({ session, session_status });
      useSessionUIStore.setState({ newSessionDraft, sendMessage });
      useConfigStore.setState(config, true);
      useMessageQueueStore.setState(queue, true);
      flushDeferredStorage();
    }
  });
}

test('flushing an untouched peer editor does not supersede the submitted draft revision', async () => {
  const { captureChatDraftClear, readChatDraft, writeChatDraft } = await import('@/lib/chatDraftPersistence');
  const { newSessionDraft } = useSessionUIStore.getState();
  const origin = { directory: '/workspace', runtimeKey: getRuntimeKey(), sessionId: SEARCH_SESSION_ID };
  useSessionUIStore.setState({ newSessionDraft: { ...newSessionDraft, open: false } });
  writeChatDraft(origin, 'follow up', []);
  const peer = await mountComposer();
  try {
    expect(peer.view.state.doc.toString()).toBe('follow up');
    const confirm = captureChatDraftClear(origin, 'follow up', new Set());
    window.dispatchEvent(new Event('pagehide'));
    expect(confirm().text).toBe('');
    expect(peer.view.state.doc.toString()).toBe('follow up');
    window.dispatchEvent(new Event('pagehide'));
    expect(readChatDraft(origin).text).toBe('');
  } finally {
    await unmountComposer(peer);
    writeChatDraft(origin, '', []);
    useSessionUIStore.setState({ newSessionDraft });
  }
});

for (const scenario of [
  'away', 'returned', 'retyped', 'edited', 'unknown', 'attached',
  'peer-away', 'peer-shown', 'peer-returned', 'peer-mentions', 'peer-identical', 'after-confirmation',
]) {
  test(`busy Devin receipt clears only the original draft: ${scenario}`, async () => {
    const { readChatDraft, writeChatDraft } = await import('@/lib/chatDraftPersistence');
    const { useInputStore } = await import('@/sync/input-store');
    const modelID = `local-${'a'.repeat(64)}`;
    const config = useConfigStore.getState();
    const queue = useMessageQueueStore.getState();
    const { newSessionDraft } = useSessionUIStore.getState();
    const origin = { directory: '/workspace', runtimeKey: getRuntimeKey(), sessionId: SEARCH_SESSION_ID };
    const away = { ...origin, sessionId: 'ses_away' };
    writeChatDraft(away, 'other draft', []);
    useSessionUIStore.setState({ newSessionDraft: { ...newSessionDraft, open: false } });
    const composer = await mountComposer('');
    const directory = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    const { session, session_status } = directory.getState();
    let mounted = true;
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    const signals: Array<AbortSignal | undefined> = [];
    const value = () => composer.view.state.doc.toString();
    const open = async (sessionId: string) => {
      await act(async () => useSessionUIStore.setState({ currentSessionId: sessionId, currentSessionDirectory: '/workspace' }));
      await flushFrames();
    };
    try {
      await act(async () => {
        directory.setState({ session: [{ ...recordedAgent('build'), model: { providerID: 'devin', id: modelID } }, recordedAgent('build', away.sessionId)],
          session_status: { [SEARCH_SESSION_ID]: { type: 'busy' } } });
        useConfigStore.setState({ currentProviderId: 'devin', currentModelId: modelID, currentAgentName: 'build', currentVariant: undefined });
        useMessageQueueStore.setState({ followUpBehavior: 'queue', addToQueue: async (_, _input, signal) => {
          signals.push(signal);
          await response;
          if (scenario === 'unknown') throw new Error('missing receipt');
        } });
        typeKeys(composer.view, scenario === 'peer-mentions' ? 'follow @topic please' : 'follow up');
      });
      await flushFrames();
      await act(async () => { composer.view.contentDOM.dispatchEvent(keyEvent('Enter')); });
      expect(signals).toHaveLength(1);
      const stayed = scenario === 'peer-shown' || scenario === 'peer-mentions';
      const waitingAway = scenario === 'away' || scenario === 'unknown' || scenario === 'peer-away';
      if (!stayed) {
        await open(away.sessionId);
        expect(signals[0]?.aborted).toBe(true);
        expect(value()).toBe('other draft');
        expect(readChatDraft(origin).text).toBe('follow up');
      }
      const peer = scenario.startsWith('peer-');
      const saved = scenario === 'peer-mentions' ? 'follow @topic please'
        : scenario === 'peer-identical' ? 'follow up' : 'newer work from another window';
      if (peer) {
        writeChatDraft(origin, saved, scenario === 'peer-mentions' ? ['topic'] : []);
        window.dispatchEvent(new Event('pagehide'));
      }
      if (!waitingAway && !stayed) {
        await open(origin.sessionId);
        if (!peer) expect(value()).toBe('follow up');
        if (scenario === 'edited' || scenario === 'retyped') {
          await act(async () => {
            composer.view.dispatch({ changes: { from: 0, to: composer.view.state.doc.length, insert: '' } });
            typeKeys(composer.view, scenario === 'edited' ? 'new work' : 'follow up');
          });
        }
      }
      const attached = scenario === 'attached' || scenario === 'edited';
      if (attached) {
        await act(async () => {
          useInputStore.getState().addRestoredAttachment({ filename: 'notes.txt', mimeType: 'text/plain', url: 'data:text/plain;base64,eA==' });
        });
      }
      await act(async () => { release(); });
      await flushFrames();
      if (waitingAway) {
        expect(value()).toBe('other draft');
        await open(origin.sessionId);
      }
      const changed = scenario === 'edited' || scenario === 'retyped' || scenario === 'attached';
      const expected = scenario === 'edited' ? 'new work' : changed || scenario === 'unknown' ? 'follow up' : '';
      expect(value()).toBe(peer ? saved : expected);
      if (peer) {
        await open(away.sessionId);
        await open(origin.sessionId);
        expect(value()).toBe(saved);
        expect(readChatDraft(origin).text).toBe(saved);
        if (scenario === 'peer-mentions') expect(readChatDraft(origin).confirmedMentions).toEqual(new Set(['topic']));
      }
      if (attached) expect(useInputStore.getState().getAttachedFiles(origin)[0]?.filename).toBe('notes.txt');
      expect(readChatDraft(away).text).toBe('other draft');
      expect(signals).toHaveLength(1);
      if (scenario === 'after-confirmation') writeChatDraft(origin, saved, []);
      await unmountComposer(composer);
      mounted = false;
      const persisted = peer || scenario === 'after-confirmation' ? saved : expected;
      expect(readChatDraft(origin).text).toBe(persisted);
      if (peer || scenario === 'after-confirmation' || scenario === 'away') {
        const reopened = await mountComposer();
        try {
          expect(reopened.view.state.doc.toString()).toBe(persisted);
        } finally {
          await unmountComposer(reopened);
        }
      }
    } finally {
      release();
      if (mounted) await unmountComposer(composer);
      useInputStore.getState().clearAttachedFiles(origin);
      writeChatDraft(origin, '', []);
      writeChatDraft(away, '', []);
      directory.setState({ session, session_status });
      useSessionUIStore.setState({ newSessionDraft });
      useConfigStore.setState(config, true);
      useMessageQueueStore.setState(queue, true);
    }
  });
}

test('busy Devin queues literal text once by keyboard or click and never converts Steer', async () => {
  const modelID = `local-${'a'.repeat(64)}`;
  const config = useConfigStore.getState();
  const queue = useMessageQueueStore.getState();
  const { sendMessage } = useSessionUIStore.getState();
  const composer = await mountComposer('');
  const directory = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
  const { session, session_status } = directory.getState();
  const writes: unknown[] = [];
  let sends = 0;
  const { DevinQueuePreflightError } = await import('@/stores/messageQueueDevin');
  const { toast } = await import('@/components/ui');
  const feedback = spyOn(toast, 'error');
  let preflight = true;
  let refuse = true;
  const enter = (ctrlKey = false) => composer.view.contentDOM.dispatchEvent(keyEvent('Enter', { ctrlKey }));
  const value = () => composer.view.state.doc.toString();
  const button = () => composer.container.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]');
  try {
    await act(async () => {
      directory.setState({ session: [{ ...recordedAgent('build'), model: { providerID: 'devin', id: modelID } }],
        session_status: { [SEARCH_SESSION_ID]: { type: 'busy' } } });
      useSessionUIStore.setState({ sendMessage: async () => { sends++; } });
      useConfigStore.setState({ currentProviderId: 'devin', currentModelId: modelID, currentAgentName: 'build', currentVariant: undefined });
      useMessageQueueStore.setState({ followUpBehavior: 'queue', addToQueue: async (target, input) => {
        if (preflight) throw new DevinQueuePreflightError(new Error('scope changed'));
        writes.push({ target: target.sessionId, input });
        if (refuse) throw new Error('unconfirmed');
      } });
      typeKeys(composer.view, 'first');
    });
    await flushFrames();
    expect(button()?.disabled).toBe(false);
    await act(async () => { enter(true); });
    expect(writes).toHaveLength(0);
    expect(value()).toBe('first');
    await act(async () => { enter(); });
    expect(writes).toHaveLength(0);
    expect(feedback.mock.calls.at(-1)?.[0]).toContain('Not queued. Your draft is still here.');
    expect(button()?.disabled).toBe(false);
    expect(value()).toBe('first');
    preflight = false;
    await act(async () => { enter(); enter(); });
    expect(feedback.mock.calls.at(-1)?.[0]).toContain('Delivery unconfirmed');
    expect(writes).toEqual([{ target: SEARCH_SESSION_ID, input: { content: 'first', text: 'first', sendConfig: { providerID: 'devin', modelID, agent: 'build', variant: undefined } } }]);
    expect(value()).toBe('first');
    refuse = false;
    await act(async () => { button()?.click(); });
    await flushFrames();
    expect(value()).toBe('');
    expect(writes).toHaveLength(2);
    {
      const warnings = feedback.mock.calls.length;
      await act(async () => { enter(); });
      expect(feedback.mock.calls).toHaveLength(warnings);
    }
    expect(writes).toHaveLength(2);
    expect(value()).toBe('');
    await act(async () => { useMessageQueueStore.setState({ followUpBehavior: 'steer' }); typeKeys(composer.view, 'second'); });
    await flushFrames();
    expect(composer.container.querySelector('[role="alert"]')?.textContent).toContain('mid-turn');
    await act(async () => { enter(); });
    expect(feedback.mock.calls.at(-1)?.[0]).toContain('mid-turn');
    expect(value()).toBe('second');
    expect(writes).toHaveLength(2);
    await act(async () => { enter(true); });
    await flushFrames();
    expect(value()).toBe('');
    expect(writes).toHaveLength(3);
    await act(async () => { typeKeys(composer.view, 'third'); });
    await flushFrames();
    const queueButton = [...composer.container.querySelectorAll('button')].find(item => item.textContent === 'Queue message');
    await act(async () => { queueButton?.click(); });
    await flushFrames();
    expect(writes).toHaveLength(4);
    expect(value()).toBe('');
    expect(useMessageQueueStore.getState().followUpBehavior).toBe('steer');
    const { getMessageQueueKey, createMessageQueueTarget } = await import('@/stores/messageQueueStore');
    const target = createMessageQueueTarget(SEARCH_SESSION_ID, '/workspace');
    if (!target) throw new Error('Expected a session queue');
    await act(async () => {
      useMessageQueueStore.setState({ followUpBehavior: 'queue', queuedMessages: { [getMessageQueueKey(target)]: [{
        id: 'first-id', clientKey: 'confirmed', createdAt: 1, content: 'first', text: 'first', sendConfig: { providerID: 'devin', modelID, agent: 'build' },
        devin: { phase: 'queued', label: 'Neon · High', canSend: true, canEdit: true, canRemove: true, canReorder: true },
      }] } });
      typeKeys(composer.view, 'first');
    });
    await flushFrames();
    expect(button()?.disabled).toBe(false);
    expect(composer.container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { enter(); button()?.click(); });
    await flushFrames();
    expect(writes).toHaveLength(5);
    expect(writes[4]).toEqual(writes[1]);
    expect(value()).toBe('');
    {
      const warnings = feedback.mock.calls.length;
      await act(async () => { enter(); });
      expect(feedback.mock.calls).toHaveLength(warnings);
    }
    expect(writes).toHaveLength(5);
    expect(sends).toBe(0);
  } finally {
    feedback.mockRestore();
    await unmountComposer(composer);
    directory.setState({ session, session_status });
    useSessionUIStore.setState({ sendMessage });
    useConfigStore.setState(config, true);
    useMessageQueueStore.setState(queue, true);
  }
});

test('Devin keeps a file and draft through Enter and click until the user switches model', async () => {
  const { useInputStore } = await import('@/sync/input-store');
  const sent: string[] = [];
  const { sendMessage } = useSessionUIStore.getState();
  const { currentProviderId, currentModelId } = useConfigStore.getState();
  useSessionUIStore.setState({ sendMessage: async text => { sent.push(text); } });
  const composer = await mountComposer('');
  try {
    await act(async () => {
      useConfigStore.setState({ currentProviderId: 'devin', currentModelId: 'packed' });
      useInputStore.getState().addRestoredAttachment({ filename: 'photo.png', mimeType: 'image/png', url: 'data:image/png;base64,eA==' });
      typeKeys(composer.view, 'see [photo.png]');
    });
    await flushFrames();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Remove photo.png');
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    expect(button?.disabled).toBe(true);
    await act(async () => {
      button?.click();
      composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
    });
    await flushFrames();
    expect(sent).toEqual([]);
    expect(composer.view.state.doc.toString()).toBe('see [photo.png]');
    expect(useInputStore.getState().attachedFiles[0]?.filename).toBe('photo.png');
    const directory = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    const { session_status } = directory.getState();
    const { followUpBehavior, addToQueue } = useMessageQueueStore.getState();
    let queued = 0;
    try {
      await act(async () => {
        useMessageQueueStore.setState({ followUpBehavior: 'queue', addToQueue: async () => { queued++; } });
        directory.setState({ session_status: { ...session_status, [SEARCH_SESSION_ID]: { type: 'busy' } } });
      });
      const queue = composer.container.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]');
      expect(queue?.disabled).toBe(true);
      await act(async () => {
        queue?.click();
        composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
      });
      await flushFrames();
      expect(queued).toBe(0);
      expect(sent).toEqual([]);
      expect(composer.view.state.doc.toString()).toBe('see [photo.png]');
    } finally {
      await act(async () => {
        useMessageQueueStore.setState({ followUpBehavior, addToQueue });
        directory.setState({ session_status });
      });
    }
    await act(async () => useConfigStore.setState({ currentProviderId: 'provider', currentModelId: 'model' }));
    expect(document.body.textContent).not.toContain('Remove photo.png');
    expect(button?.disabled).toBe(false);
  } finally {
    await unmountComposer(composer);
    useSessionUIStore.setState({ sendMessage });
    useConfigStore.setState({ currentProviderId, currentModelId });
  }
});

test('Enter pressed right after the last key sends the whole text', async () => {
  const sent: string[] = [];
  const sendMessage = useSessionUIStore.getState().sendMessage;
  const config = useConfigStore.getState();
  useSessionUIStore.setState({ sendMessage: async (content: string) => { sent.push(content); } });
  useConfigStore.setState({ currentProviderId: 'provider', currentModelId: 'model' });
  const composer = await mountComposer('');
  try {
    // One synchronous turn: the keys and Enter all land before React renders.
    await act(async () => {
      typeKeys(composer.view, 'hello');
      composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
    });
    await flushFrames();
    expect(sent).toEqual(['hello']);
    expect(composer.view.state.doc.toString()).toBe('');
  } finally {
    await unmountComposer(composer);
    useSessionUIStore.setState({ sendMessage });
    useConfigStore.setState({ currentProviderId: config.currentProviderId, currentModelId: config.currentModelId });
  }
});

test('a stream blip without a health verdict still probes and sends the draft', async () => {
  const sent: string[] = [];
  const sendMessage = useSessionUIStore.getState().sendMessage;
  const config = useConfigStore.getState();
  let probes = 0;
  useSessionUIStore.setState({ sendMessage: async (content: string) => {
    await waitForConnectionOrThrow();
    sent.push(content);
  } });
  useConfigStore.setState({ currentProviderId: 'provider', currentModelId: 'model', isConnected: true, hasEverConnected: true, probeConnection: async () => { probes += 1; return true; } });
  const composer = await mountComposer('');
  const stopWatch = startConnectionRecoveryWatch();
  try {
    await act(async () => {
      useConfigStore.setState({ isConnected: false, connectionPhase: 'reconnecting' });
      typeKeys(composer.view, 'stream blip');
      composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
    });
    await flushFrames();
    expect(useServerAvailabilityStore.getState().unavailable).toBeNull();
    expect({ sent, probes }).toEqual({ sent: ['stream blip'], probes: 1 });
  } finally {
    stopWatch();
    await unmountComposer(composer);
    useSessionUIStore.setState({ sendMessage });
    useConfigStore.setState({ isConnected: config.isConnected, connectionPhase: config.connectionPhase, hasEverConnected: config.hasEverConnected, currentProviderId: config.currentProviderId, currentModelId: config.currentModelId, probeConnection: config.probeConnection });
  }
});

test('an outage blocks Enter and preserves the draft but the shared Stop path still aborts', async () => {
  const sent: string[] = [];
  const sendMessage = useSessionUIStore.getState().sendMessage;
  const config = useConfigStore.getState();
  const { followUpBehavior } = useMessageQueueStore.getState();
  const abort = spyOn(opencodeClient, 'abortSession').mockResolvedValue(true);
  useSessionUIStore.setState({ sendMessage: async (content: string) => { sent.push(content); } });
  useConfigStore.setState({ currentProviderId: 'provider', currentModelId: 'model' });
  const composer = await mountComposer('');
  const directory = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
  const { session_status } = directory.getState();
  try {
    await act(async () => {
      useMessageQueueStore.setState({ followUpBehavior: 'queue' });
      directory.setState({ session_status: { ...session_status, [SEARCH_SESSION_ID]: { type: 'busy' } } });
      typeKeys(composer.view, 'still here');
    });
    const action = (label: string) => composer.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(action('Queue message')?.querySelector('use')?.getAttribute('href')).toBe('#oc-time');
    await act(async () => {
      useConfigStore.setState({ isConnected: false, connectionPhase: 'reconnecting' });
      useConnectionRecoveryStore.setState({ actionsUnavailable: true });
      composer.view.contentDOM.dispatchEvent(keyEvent('Enter'));
      await stopCurrentOperation(SEARCH_SESSION_ID);
    });
    await flushFrames();
    expect({ sent, aborts: abort.mock.calls.length }).toEqual({ sent: [], aborts: 1 });
    expect(composer.view.state.doc.toString()).toBe('still here');
    const reconnect = action('Reconnect to send');
    expect(reconnect?.disabled).toBe(true);
    expect(reconnect?.querySelector('use')?.getAttribute('href')).toBe('#oc-arrow-up');
    await act(async () => {
      useConfigStore.setState({ isConnected: true, connectionPhase: 'connected' });
      useConnectionRecoveryStore.setState({ actionsUnavailable: false });
      directory.setState({ session_status });
    });
    await flushFrames();
    expect(sent).toEqual([]);
    await act(async () => { composer.view.contentDOM.dispatchEvent(keyEvent('Enter')); });
    await flushFrames();
    expect(sent).toEqual(['still here']);
  } finally {
    await unmountComposer(composer);
    directory.setState({ session_status });
    abort.mockRestore();
    useMessageQueueStore.setState({ followUpBehavior });
    useConnectionRecoveryStore.setState({ actionsUnavailable: false });
    useSessionUIStore.setState({ sendMessage });
    useConfigStore.setState({ isConnected: config.isConnected, connectionPhase: config.connectionPhase, currentProviderId: config.currentProviderId, currentModelId: config.currentModelId });
  }
});

test('a /btw question and a pinned comment recognize the snippets of the directory they send from', async () => {
  const { useSnippetsStore } = await import('@/stores/useSnippetsStore');
  const { CommentTextEditor } = await import('@/components/comments/CommentTextEditor');
  const { useCommentImagePaste } = await import('@/components/comments/useCommentImagePaste');
  const { useInputStore } = await import('@/sync/input-store');
  const snippetsOf = (name: string) => [{ name, content: 'body', aliases: [], description: '', filePath: '', source: 'project' as const }];
  const lists = { '/workspace': snippetsOf('mainonly'), '/side': snippetsOf('sideonly') };
  const previous = useSnippetsStore.getState();
  useSnippetsStore.setState({
    loadSnippets: async () => true,
    snippets: lists['/workspace'],
    snippetsByDirectory: Object.fromEntries(Object.entries(lists).map(([directory, list]) => [`${getRuntimeKey()}\0${directory}`, list])),
  });
  const text = '#mainonly #sideonly';
  const CommentProbe = () => (
    <CommentTextEditor value={text} onChange={() => undefined} onSubmit={() => undefined} onCancel={() => undefined}
      imagePaste={useCommentImagePaste()} placeholder="Comment" />
  );
  const highlighted = (scope: ParentNode) => [...new Set(Array.from(scope.querySelectorAll('.cm-line span'), (mark) => mark.textContent))];

  const composer = await mountComposer(text);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const commentRoot = createRoot(host);
  try {
    expect(highlighted(composer.container)).toEqual(['mainonly']);
    const store = getSyncChildStores().ensureChild('/workspace', { bootstrap: false });
    await act(async () => {
      store.setState({ session: [
        { ...streamedSession(1), id: SEARCH_SESSION_ID, metadata: { openchamber: { btwSessionID: 'ses_side' } } },
        { ...streamedSession(1), id: 'ses_side', directory: '/side' },
      ] });
    });
    await replaceComposerText(composer, text);
    expect(highlighted(composer.container)).toEqual(['sideonly']);
    expect(useInputStore.getState().composerAddress?.snippetDirectory).toBe('/side');

    await act(async () => { store.setState({ session: [recordedAgent('build')] }); });
    expect(useInputStore.getState().composerAddress?.snippetDirectory).toBe('/workspace');
    await act(async () => {
      commentRoot.render(
        <I18nProvider>
          <div id="main-comment"><CommentProbe /></div>
          <ChatColumnSessionContext.Provider value={{ sessionId: PINNED_SESSION_ID, directory: '/side' }}>
            <ChatColumnActionsContext.Provider value={{ pinned: true, openSession: () => {}, openTimelineDialog: () => {}, focusInput: () => {} }}>
              <div id="pinned-comment"><CommentProbe /></div>
            </ChatColumnActionsContext.Provider>
          </ChatColumnSessionContext.Provider>
        </I18nProvider>,
      );
    });
    expect(highlighted(host.querySelector('#main-comment')!)).toEqual(['mainonly']);
    expect(highlighted(host.querySelector('#pinned-comment')!)).toEqual(['sideonly']);
  } finally {
    await act(async () => commentRoot.unmount());
    host.remove();
    await unmountComposer(composer);
    useSnippetsStore.setState({ loadSnippets: previous.loadSnippets, snippets: previous.snippets, snippetsByDirectory: previous.snippetsByDirectory });
  }
});
