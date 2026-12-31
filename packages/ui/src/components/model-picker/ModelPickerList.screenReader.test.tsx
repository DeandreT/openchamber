import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';

import type { ModelPickerEntry, ModelPickerProvider } from './ModelPickerList';

/**
 * Focus stays in the search field while arrows move the highlight, so a screen
 * reader learns the highlighted row only through the field's
 * aria-activedescendant. That row must be a named option inside a listbox,
 * grouped under its provider, and the field must never point at a row that is
 * not in the page.
 */

let ModelPickerList: typeof import('./ModelPickerList')['ModelPickerList'];
let I18nProvider: typeof import('@/lib/i18n')['I18nProvider'];
let dom: Window;
let root: Root;
let host: HTMLDivElement;
let restoreFetch: () => void;
const globals = new Map<string, PropertyDescriptor | undefined>();

const providers: ModelPickerProvider[] = [
  { id: 'labsmall', name: 'Lab Small', models: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }] },
  // Long enough that the section mounts only the rows near the viewport.
  { id: 'labbig', name: 'Lab Big', models: Array.from({ length: 60 }, (_, index) => ({ id: `big-${index + 1}`, name: `Big Model ${index + 1}` })) },
];
const favorite: ModelPickerEntry = { providerID: 'labsmall', modelID: 'beta', model: providers[0].models![1] };

const labels = {
  searchPlaceholder: 'Search models',
  list: 'Models',
  noResults: 'No models found',
  favorites: 'Favorites',
  recent: 'Recent',
  keyboardHint: 'navigate',
  favorite: 'Favorite',
  unfavorite: 'Unfavorite',
};

beforeEach(async () => {
  dom = new Window({ url: 'http://localhost', width: 1280, height: 800 });
  const values = {
    window: dom, document: dom.document, navigator: dom.navigator,
    localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
    Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement, HTMLButtonElement: dom.HTMLButtonElement,
    SVGElement: dom.SVGElement, Document: dom.Document, ShadowRoot: dom.ShadowRoot,
    Event: dom.Event, MouseEvent: dom.MouseEvent, PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent, CustomEvent: dom.CustomEvent,
    MutationObserver: dom.MutationObserver, ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(values)) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  // happy-dom lays nothing out; the list's scroller gets a menu's height so
  // the virtual list mounts the rows in view, as it does in a browser.
  for (const [name, size] of [['clientHeight', 400], ['clientWidth', 380]] as const) {
    Object.defineProperty(dom.HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('overlay-scrollbar-target') ? size : 0; },
    });
  }
  // The stores this list reads start background loads; keep them pending.
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => undefined));
  restoreFetch = () => fetch.mockRestore();
  ({ ModelPickerList } = await import('./ModelPickerList'));
  ({ I18nProvider } = await import('@/lib/i18n'));
  host = document.createElement('div');
  document.body.appendChild(host);
  const { createRoot } = await import('react-dom/client');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  restoreFetch();
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  globals.clear();
  await dom.happyDOM.abort();
  dom.close();
});

const renderPicker = async (favoriteModels: ModelPickerEntry[] = []) => {
  await act(async () => {
    root.render(
      <I18nProvider><ModelPickerList
        providers={providers}
        favoriteModels={favoriteModels}
        recentModels={[]}
        searchQuery=""
        onSearchQueryChange={() => {}}
        onSelect={() => {}}
        labels={labels}
        onToggleFavorite={() => {}}
        isFavorite={(entry) => entry.modelID === favorite.modelID}
        autoFocus={false}
        stickyHeaders={false}
      /></I18nProvider>,
    );
  });
};

const field = () => document.querySelector<HTMLInputElement>('input')!;

const press = async (key: 'ArrowDown' | 'ArrowUp') => {
  await act(async () => {
    field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
};

/** The row the field points at, or null when it points at nothing. */
const activeRow = () => {
  const id = field().getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
};

/** The name a screen reader reads for a row, from its aria-labelledby. */
const rowName = (row: Element) => (row.getAttribute('aria-labelledby') ?? '')
  .split(' ')
  .map((id) => document.getElementById(id)?.textContent)
  .filter(Boolean)
  .join(' ');

const highlightedRow = () => document.querySelector('[role="option"][data-highlighted]');

test('the search field is a combobox that points at the highlighted row as arrows move', async () => {
  await renderPicker();
  const listbox = document.querySelector('[role="listbox"]');
  expect(field().getAttribute('role')).toBe('combobox');
  expect(field().getAttribute('aria-controls')).toBe(listbox?.id ?? null);
  expect(listbox?.getAttribute('aria-label')).toBe('Models');

  expect(activeRow()).toBe(highlightedRow());
  expect(rowName(activeRow()!)).toBe('Alpha');

  await press('ArrowDown');
  const row = activeRow()!;
  expect(row).toBe(highlightedRow());
  expect(row.getAttribute('role')).toBe('option');
  // The star button inside the row is left out of its name.
  expect(rowName(row)).toBe('Beta');
  expect(row.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Lab Small');
  expect(row.closest('[role="listbox"]')).toBe(listbox);
});

test('a favorite row, which shows its provider only as a logo, names the provider', async () => {
  await renderPicker([favorite]);
  const row = activeRow()!;
  expect(row.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Favorites');
  expect(rowName(row)).toBe('Beta Lab Small');
});

const route = (id: string, name: string, family = 'Gemini 4 Neon') => ({
  id, name, devin: { modelID: id, label: name, family: { id: family, label: family } },
});
const choices = [route('a', 'Gemini 4 Neon Low'), route('b', 'Gemini 4 Neon XHigh'), route('c', 'Gemini 4 Neon XHigh Fast')];
const showChoices = async (picked: string[], props: Partial<React.ComponentProps<typeof ModelPickerList>> = {}) => {
  await act(async () => root.render(<I18nProvider><ModelPickerList
    providers={[{ id: 'devin', models: choices }]}
    favoriteModels={[]} recentModels={[]} labels={labels} searchQuery="" onSearchQueryChange={() => {}}
    onSelect={(entry) => picked.push(entry.modelID)} tooltipsEnabled={false} {...props}
  /></I18nProvider>));
};
const keyDown = async (key: string, ctrlKey = false) => {
  await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true })); });
};
const click = async (label: string) => {
  const button = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === label || button.getAttribute('aria-label') === label);
  expect(button).toBeDefined();
  await act(async () => button?.click());
};

test('the Settings selector uses the exact scoped route and never shows a missing ID', async () => {
  const { ModelSelector } = await import('../sections/agents/ModelSelector');
  const { useConfigStore } = await import('@/stores/useConfigStore');
  const before = useConfigStore.getState();
  const picked: string[] = [];
  const models = choices.map((row) => ({
    ...row, modelID: row.id, providerID: 'devin', capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [],
    time: { released: 0 }, status: 'active' as const, enabled: true, cost: [], limit: { context: 0, output: 0 },
  }));
  useConfigStore.setState({ providers: [{ id: 'devin', name: 'Devin', activation: 'enabled', package: 'aisdk:openchamber-devin', models }] });
  const render = async (id: string) => {
    await act(async () => root.render(<I18nProvider><ModelSelector providerId="devin" modelId={id}
      onChange={(provider, model) => picked.push(`${provider}/${model}`)} /></I18nProvider>));
  };
  try {
    await render('local-stale');
    expect(host.textContent).toContain('Unavailable');
    expect(host.textContent).not.toContain('local-stale');
    await render('a');
    expect(host.textContent).toContain('Gemini 4 Neon Low');
    await act(async () => host.querySelector('button')?.click());
    const row = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => rowName(el) === 'Gemini 4 Neon XHigh');
    expect(row).toBeDefined();
    await act(async () => row?.click());
    expect(picked).toEqual(['devin/b']);
  } finally {
    await act(async () => { root.render(null); useConfigStore.setState(before); });
  }
});

test('a family expands without picking a default and keyboard selection returns the exact effort', async () => {
  const picked: string[] = [];
  await showChoices(picked);
  expect(field().placeholder).toBe('Search all models');
  expect(activeRow()?.getAttribute('aria-expanded')).toBe('false');
  await keyDown('Enter');
  expect(picked).toEqual([]);
  await keyDown('n', true);
  await press('ArrowDown');
  expect(rowName(activeRow()!)).toBe('Gemini 4 Neon XHigh');
  await keyDown('Enter');
  expect(picked).toEqual(['b']);
});

test('details change a pending route, preserve the search and commit only on Use model', async () => {
  const picked: string[] = [];
  await showChoices(picked, { searchQuery: 'neon low' });
  field().setSelectionRange(2, 4);
  await click('Model options for Gemini 4 Neon Low');
  expect(host.textContent).not.toContain('Fast Mode');
  await click('XHigh');
  await click('Fast Mode');
  expect(host.querySelector('bdi')?.textContent).toBe('Gemini 4 Neon XHigh Fast');
  await click('Back');
  expect(field().value).toBe('neon low');
  expect([field().selectionStart, field().selectionEnd]).toEqual([2, 4]);
  expect(document.activeElement).toBe(field());
  await click('Model options for Gemini 4 Neon Low');
  await click('XHigh');
  await click('Fast Mode');
  expect(picked).toEqual([]);
  await click('Use model');
  expect(picked).toEqual(['c']);
});

test('only allowed exact routes can be picked from search, favorites, recents and details', async () => {
  const picked: string[] = [];
  const stale = { model: choices[0], modelID: 'stale', providerID: 'devin' };
  await showChoices(picked, {
    selectedModel: { providerID: 'devin', modelID: 'b' }, favoriteModels: [stale], recentModels: [stale],
    hiddenModels: [{ providerID: 'devin', modelID: 'a' }], isModelAllowed: (_, id) => id !== 'c',
  });
  expect(host.querySelectorAll('[role="option"]')).toHaveLength(1);
  expect(activeRow()?.getAttribute('aria-selected')).toBe('true');
  await click('Model options for Gemini 4 Neon XHigh');
  expect(host.textContent).not.toContain('Fast Mode');
  expect(host.textContent).not.toContain('Low');
  await showChoices(picked, { allowedProviderIds: [] });
  expect(host.textContent).toContain('Unavailable');
  expect(host.textContent).not.toContain('Use model');
  expect(picked).toEqual([]);
});

test('narrow Fusion results wrap both full labels and select distinct Sidekick routes', async () => {
  const picked: string[] = [];
  const models = ['Medium', 'Low'].map((level) => route(level, `Fusion (Gemini 4 Neon XHigh + SWE-2.1 ${level})`, 'Fusion'));
  host.style.width = '390px';
  await showChoices(picked, { providers: [{ id: 'devin', models }], searchQuery: 'Gemini 4 Neon XHigh' });
  const options = Array.from(host.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(options.map(rowName)).toEqual(models.map((model) => model.name));
  for (const option of options) {
    const name = option.querySelector<HTMLElement>('[id$="-name"]');
    expect(name?.classList.contains('truncate')).toBe(false);
    expect(name?.classList.contains('whitespace-normal')).toBe(true);
    expect(option.closest('[data-index]')).not.toBeNull();
    await act(async () => option.click());
  }
  expect(picked).toEqual(['Medium', 'Low']);
});

test('Fusion details keep lead and Sidekick prices separate and hide unknown rates', async () => {
  const picked: string[] = [];
  const pair = route('pair', 'Fusion (Neon Low + Helper High)', 'Fusion');
  const cost = { input: 3, cachedInput: 0.15, output: 15, sidekick: { input: 0.5, cachedInput: 0.05, output: 2.5 } };
  const models = [{ ...pair, devin: { ...pair.devin, cost } }, route('two', 'Fusion (Neon Low + Other High)', 'Fusion'),
    route('three', 'Fusion (Other Low + Helper High)', 'Fusion'), route('adaptive', 'Adaptive', 'Adaptive')];
  await showChoices(picked, { providers: [{ id: 'devin', models }], searchQuery: 'neon helper' });
  await click(`Model options for ${pair.name}`);
  expect(host.querySelector('[aria-label="Fusion lead"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Sidekick"]')).not.toBeNull();
  expect(Array.from(host.querySelectorAll('bdi')).map((el) => el.textContent).slice(-6)).toEqual(['$3', '$0.15', '$15', '$0.5', '$0.05', '$2.5']);
  const lead = host.querySelector<HTMLButtonElement>('[aria-label="Fusion lead"]');
  await act(async () => lead?.click());
  const target = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')).find((el) => el.textContent === 'Other');
  expect(target).toBeDefined();
  await act(async () => target?.click());
  expect(host.textContent).toContain('Fusion (Other Low + Helper High)');
  expect(host.textContent).not.toContain('$');
  await click('Use model');
  expect(picked.pop()).toBe('three');
  await showChoices(picked, { providers: [{ id: 'devin', models }], searchQuery: 'Adaptive' });
  await click('Model options for Adaptive');
  expect(host.textContent).not.toContain('$');
  await click('Use model');
  expect(picked).toEqual(['adaptive']);
});
