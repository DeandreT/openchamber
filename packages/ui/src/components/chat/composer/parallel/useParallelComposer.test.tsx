import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installHookTestDom } from '@/components/session/sidebar/test-utils/testDom';
import { I18nProvider } from '@/lib/i18n';
import { useConfigStore } from '@/stores/useConfigStore';
import { useMultiRunStore } from '@/stores/useMultiRunStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { createComposerText } from '../state/composerText';
import { useParallelComposer } from './useParallelComposer';

const text = createComposerText('');
let composer: ReturnType<typeof useParallelComposer>;
let root: Root;
let dom: ReturnType<typeof installHookTestDom>;
const original = { config: useConfigStore.getState(), projects: useProjectsStore.getState(), input: useInputStore.getState(), session: useSessionUIStore.getState() };
const devin = { providerID: 'devin', modelID: 'packed' };
const success = { groupKey: 'run', groupSlug: 'test', sessionIds: ['a', 'b'], firstSessionId: 'a', failedCount: 0 };
const partial = { ...success, failedCount: 1, failures: [{ group: 0, model: devin, uncertain: false }] };

function Probe() {
  composer = useParallelComposer({ enabled: true, draftOpen: true, draftProjectId: 'project', text, setMessage: text.set });
  return null;
}

beforeEach(() => {
  dom = installHookTestDom();
  root = createRoot(dom.container);
  useProjectsStore.setState({ activeProjectId: 'project', projects: [{ id: 'project', path: '/repo' }] });
  useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: { ...original.session.newSessionDraft, open: true, directoryOverride: '/repo' } });
  useInputStore.setState({ attachedFiles: [], attachmentDraftKey: 'draft' });
  act(() => root.render(<I18nProvider><Probe /></I18nProvider>));
});

afterEach(() => {
  act(() => root.unmount());
  useProjectsStore.setState(original.projects, true);
  useConfigStore.setState(original.config, true);
  useInputStore.setState(original.input, true);
  useSessionUIStore.setState(original.session, true);
  dom.restore();
});

async function launchWhile(edit: () => void, result: typeof success | typeof partial, ordinary = false) {
  let resolve!: (value: typeof result) => void;
  const gate = new Promise<typeof result>(done => { resolve = done; });
  const create = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockReturnValue(gate);
  const overview = spyOn(useUIStore.getState(), 'setRunOverviewKey').mockImplementation(() => {});
  try {
    useConfigStore.setState({ currentProviderId: ordinary ? 'provider' : 'devin', currentModelId: 'packed', currentVariant: undefined });
    act(() => composer.enter('A original'));
    act(() => composer.addVariant());
    text.set('B original');
    act(() => composer.switchVariant(0));
    let submitted: Promise<void> | undefined;
    await act(async () => { submitted = composer.launch(); });
    expect(create.mock.calls[0]?.[0].groups.map(group => group.prompt)).toEqual(['A original', 'B original']);
    expect(composer.isLaunching).toBe(true);
    edit();
    await act(async () => { resolve(result); await submitted; });
    expect(composer.isLaunching).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    return overview.mock.calls.length;
  } finally {
    resolve(result);
    create.mockRestore();
    overview.mockRestore();
  }
}

for (const result of [partial, success]) {
  test(`switching back to A keeps unsent edits to B after ${result.failedCount} failures`, async () => {
    const opened = await launchWhile(() => {
      act(() => composer.switchVariant(1));
      text.set('B edited');
      act(() => composer.switchVariant(0));
    }, result);
    expect(opened).toBe(0);
    expect(text.get()).toBe('B edited');
    expect(composer.state?.variants.map(v => v.text)).toEqual(result.failedCount ? ['B edited', 'A original'] : ['B edited']);
    expect(composer.runCount).toBe(result.failedCount);
    expect(composer.state?.variants[0].models).toEqual([]);
  });

  test(`selecting B alone never recovers its admitted prompt after ${result.failedCount} failures`, async () => {
    const opened = await launchWhile(() => { act(() => composer.switchVariant(1)); }, result);
    expect(opened).toBe(result.failedCount ? 0 : 1);
    expect(text.get()).toBe(result.failedCount ? 'A original' : '');
    expect(composer.runCount).toBe(result.failedCount);
    expect(composer.state?.variants.map(v => v.text) ?? []).toEqual(result.failedCount ? ['A original'] : []);
  });
}

test('both live edits survive separately from a failed original, with only failed models selected', async () => {
  await launchWhile(() => {
    text.set('A edited');
    act(() => composer.switchVariant(1));
    text.set('B edited');
    act(() => { composer.removeVariant(0); composer.addVariant(); composer.incrementModel(0); composer.exit(); });
    expect(composer.state?.variants).toHaveLength(2);
    expect(composer.runCount).toBe(2);
  }, partial);
  expect(text.get()).toBe('B edited');
  expect(composer.state?.variants.map(v => v.text)).toEqual(['A edited', 'B edited', 'A original']);
  expect(composer.runCount).toBe(1);
  act(() => composer.switchVariant(2));
  expect(text.get()).toBe('A original');
  expect(composer.state?.variants[2].models[0].modelID).toBe('packed');
});

test('a successful ordinary launch clears only its own unchanged draft', async () => {
  expect(await launchWhile(() => { act(() => composer.switchVariant(1)); }, success, true)).toBe(1);
  expect(text.get()).toBe('');
  expect(composer.state).toBeNull();
});

test('a late completion cannot clear another draft', async () => {
  expect(await launchWhile(() => {
    useInputStore.setState({ attachmentDraftKey: 'other' });
    text.set('Another draft');
  }, partial)).toBe(0);
  expect(text.get()).toBe('Another draft');
});

test('a file added after submission stays in the composer', async () => {
  expect(await launchWhile(() => {
    useInputStore.getState().addRestoredAttachment({ filename: 'new.png', mimeType: 'image/png', url: 'data:image/png;base64,eA==' });
  }, success)).toBe(0);
  expect(useInputStore.getState().attachedFiles.map(file => file.filename)).toEqual(['new.png']);
  expect(text.get()).toBe('');
});
