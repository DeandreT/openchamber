import { plugin } from 'bun';
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';


// Bun does not implement Vite's worker asset-query imports.
plugin({
  name: 'mini-chat-abort-worker-url',
  setup(build) {
    build.onLoad({ filter: /\.worker\.ts\?worker&url$/ }, ({ path }) => ({
      contents: `export default ${JSON.stringify(`blob:${path}`)};`,
      loader: 'js',
    }));
  },
});

const directory = '/workspace/mini-chat-abort';
const sessionId = 'ses_mini';

async function loadMiniChatFixture() {
  const dom = new Window({ url: `http://mini-chat.test/?mode=session&sessionId=${sessionId}&directory=${encodeURIComponent(directory)}` });
  const interrupts: { path: string; directory: string | null }[] = [];
  const fetchResponse = async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const path = new URL(request ? request.url : input.toString(), 'http://mini-chat.test').pathname;
    if ((request?.method ?? init?.method) === 'POST' && path.endsWith('/interrupt')) {
      const headers = request?.headers ?? new Headers(init?.headers);
      interrupts.push({ path, directory: headers.get('x-opencode-directory') });
      return Response.json({ interrupted: true });
    }
    if (path.endsWith('/event')) return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
    return new Promise<Response>(() => undefined);
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
    sessionStorage: dom.sessionStorage, location: dom.location,
    Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement, Node: dom.Node, Event: dom.Event,
    KeyboardEvent: dom.KeyboardEvent, CustomEvent: dom.CustomEvent, MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver, customElements: dom.customElements, getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fetchResponse,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  const { ElectronMiniChatApp } = await import('./ElectronMiniChatApp');
  const { createWebAPIs } = await import('../../../web/src/api/index');
  const { I18nProvider } = await import('@/lib/i18n');
  const { ThemeSystemProvider } = await import('@/contexts/ThemeSystemContext');
  const { ThemeProvider } = await import('@/components/providers/ThemeProvider');
  const { useSessionUIStore } = await import('@/sync/session-ui-store');
  const { getSyncChildStores } = await import('@/sync/sync-refs');
  const { opencodeClient } = await import('@/lib/opencode/client');
  const { useProjectsStore } = await import('@/stores/useProjectsStore');
  const { CHAT_INPUT_EDITOR_SELECTOR } = await import('@/components/chat/composer/editor/dom');
  const { EditorView } = await import('@codemirror/view');
  opencodeClient.reconnectToRuntimeBaseUrl();
  return {
    dom, originals, interrupts, ElectronMiniChatApp, createWebAPIs, I18nProvider,
    ThemeSystemProvider, ThemeProvider, useSessionUIStore, getSyncChildStores,
    useProjectsStore, CHAT_INPUT_EDITOR_SELECTOR, EditorView,
  };
}

// Install the synthetic browser before loading the real renderer. Load its
// module graph before Bun starts timing the mount and interaction.
const {
  dom, originals, interrupts, ElectronMiniChatApp, createWebAPIs, I18nProvider,
  ThemeSystemProvider, ThemeProvider, useSessionUIStore, getSyncChildStores,
  useProjectsStore, CHAT_INPUT_EDITOR_SELECTOR, EditorView,
} = await loadMiniChatFixture();

// The shortcuts read activity from the real sync provider. From its own
// focused composer, double Escape stops Mini Chat's run and keeps the draft.
test('Mini Chat mounts its shortcuts under the sync provider, and double Escape stops its own run', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      // As renderElectronMiniChatApp mounts it (the auth gate aside).
      root.render(
        <I18nProvider>
          <ThemeSystemProvider>
            <ThemeProvider>
              <ElectronMiniChatApp apis={createWebAPIs()} />
            </ThemeProvider>
          </ThemeSystemProvider>
        </I18nProvider>,
      );
    });
    // Opening Mini Chat renders, with no "must be used within <SyncProvider>".
    expect(host.childElementCount).toBeGreaterThan(0);

    // Publish the running session to the mounted provider. Mini Chat's
    // bootstrap selects it once the owning project and session are present.
    const sessionStore = getSyncChildStores().getChild(directory);
    if (!sessionStore) throw new Error('Mini Chat did not mount its directory store');
    await act(async () => {
      useProjectsStore.setState({ projects: [{ id: 'project', path: directory }], activeProjectId: 'project' });
      sessionStore.setState({
        session: [{ id: sessionId, projectID: 'project', directory, title: 'Mini', cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } }],
        session_status: { [sessionId]: { type: 'busy' } },
        sessionStatusReady: true,
      });
    });
    expect(useSessionUIStore.getState().currentSessionId).toBe(sessionId);

    const composer = host.querySelector<HTMLElement>(CHAT_INPUT_EDITOR_SELECTOR);
    const editor = composer && EditorView.findFromDOM(composer);
    if (!composer || !editor) throw new Error('Mini Chat did not mount its composer');
    const draft = 'a draft typed during the run';
    await act(async () => {
      editor.dispatch({ changes: { from: 0, insert: draft } });
      editor.focus();
    });
    expect(document.activeElement).toBe(composer);
    const pressEscape = async () => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      await act(async () => { composer.dispatchEvent(event); });
      return event;
    };

    expect((await pressEscape()).defaultPrevented).toBe(true);
    expect(useSessionUIStore.getState().abortPromptSessionId).toBe(sessionId);
    expect(interrupts).toHaveLength(0);
    expect((await pressEscape()).defaultPrevented).toBe(true);
    expect(useSessionUIStore.getState().abortPromptSessionId).toBeNull();
    expect(interrupts).toEqual([{ path: `/api/session/${sessionId}/interrupt`, directory: encodeURIComponent(directory) }]);
    expect(editor.state.doc.toString()).toBe(draft);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await dom.happyDOM.close();
  }
});
