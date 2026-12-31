import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as git from '@/lib/gitApi';
import * as worktrees from '@/lib/worktrees/worktreeCreate';
import * as admission from '@/sync/devin-send';
import * as messages from '@/sync/session-ui-store';
import * as metadata from '@/sync/session-archive-batch';
import * as knowledge from '@/lib/sessionKnowledgeApi';
import { useMultiRunStore } from '@/stores/useMultiRunStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import type { Session } from '@/lib/opencode/model';
import * as creation from './createSession';
import * as keep from './keep';
import * as lanes from './laneData';
import { askOtherModels } from './runActions';

const project = { id: 'p', path: '/repo' };
const session = (id: string): Session => ({
  id, directory: project.path, projectID: 'p', title: id, cost: 0, model: { providerID: 'p', id: 'model' },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 },
});
const model = { providerID: 'devin', modelID: 'packed', variant: 'default' };
const ordinary = { providerID: 'provider', modelID: 'other' };
const launch = useMultiRunStore.getState().createMultiRun;
const projects = useProjectsStore.getState();
const global = useGlobalSessionsStore.getState();
const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  useProjectsStore.setState({ activeProjectId: project.id, projects: [project] });
  spyOn(git, 'checkIsGitRepository').mockResolvedValue(true);
  spyOn(worktrees, 'createWorktreeWithDefaults').mockImplementation(async () => { calls.push('worktree'); throw new Error('unexpected worktree'); });
  spyOn(creation, 'createMultiRunSession').mockImplementation(async input => {
    calls.push(`create:${input.directory}:${input.selection?.model?.id}`);
    return session(`s${calls.length}`);
  });
  spyOn(admission, 'requireDevinRoute').mockImplementation(async (directory, pick) => {
    calls.push(`check:${directory}:${pick.id}:${pick.variant}`);
    return { label: 'Neon', revision: 'r', assertCurrent: () => {} };
  });
  spyOn(knowledge, 'syncSessionKnowledge').mockImplementation(async () => { calls.push('knowledge'); });
  spyOn(messages, 'routeMessage').mockImplementation(async input => {
    calls.push(`send:${input.content}:${input.modelID}:${input.variant}`);
    if (input.content === 'refused') throw admission.devinUnavailable();
    if (input.content === 'uncertain') { await input.beforeSend?.(); throw new Error('reply lost'); }
    return 'prompt';
  });
});
afterEach(() => {
  mock.restore();
  useProjectsStore.setState(projects, true);
  useGlobalSessionsStore.setState(global, true);
  useMultiRunStore.getState().resetForRuntimeSwitch();
});

test('mixed isolation, cross-folder picks and a worktree judge never create any lane', async () => {
  const groups = [{ prompt: 'task', models: [ordinary, model] }];
  expect(await launch({ name: 'test', groups, isolateRuns: true })).toBeNull();
  expect(await launch({ name: 'test', groups, isolateRuns: false, sourceDirectory: '/other' })).toBeNull();
  expect(await launch({ name: 'test', groups: [{ prompt: 'task', models: [ordinary] }], autoFusion: model })).toBeNull();
  expect(calls).toEqual([]);
});

test('Ask other models checks all destinations before changing membership', async () => {
  spyOn(lanes, 'loadLaneFirstPrompt').mockResolvedValue({ messageId: 'msg', text: 'task', files: [] });
  spyOn(keep, 'resolveRunMemberLocation').mockResolvedValue({ project, worktree: null });
  const update = spyOn(metadata, 'requestSessionMetadataUpdate').mockRejectedValue(new Error('unexpected write'));
  await expect(askOtherModels({ session: session('origin'), models: [ordinary, model], turnUserMessageId: 'msg' })).rejects.toThrow('worktree isolation');
  expect(update).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

test('same-directory dispatch waits for all variants and distinguishes unknown admission', async () => {
  const groups = ['accepted', 'refused', 'uncertain'].map(prompt => ({ prompt, models: [model] }));
  const result = await launch({ name: 'test', groups, isolateRuns: false, agent: 'build' });
  expect(result?.failedCount).toBe(2);
  expect(result?.failures?.slice().sort((a, b) => a.group - b.group)).toEqual([
    { group: 1, model, uncertain: false },
    { group: 2, model, uncertain: true },
  ]);
  expect(calls[0]).toBe('check:/repo:packed:default');
  expect(calls.filter(call => call.startsWith('create:'))).toEqual(Array(3).fill('create:/repo:packed'));
  expect(calls.filter(call => call.startsWith('send:')).sort()).toEqual(['send:accepted:packed:default', 'send:refused:packed:default', 'send:uncertain:packed:default']);
  expect(calls).not.toContain('knowledge');
});

test('ordinary shared runs retain knowledge and do not request Devin verification', async () => {
  const result = await launch({ name: 'test', groups: [{ prompt: 'task', models: [ordinary] }], isolateRuns: false });
  expect(result?.failedCount).toBe(0);
  expect(calls).toContain('knowledge');
  expect(calls.some(call => call.startsWith('check:'))).toBe(false);
});
