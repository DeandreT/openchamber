import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Session } from '@/lib/opencode/model';
import { opencodeClient } from '@/lib/opencode/client';
import { resolveDispatchSelection, withDevinContext } from '@/lib/opencode/prompt-resend';
import * as admission from '@/sync/devin-send';
import * as selection from '@/sync/session-selection';
import * as registration from '@/stores/useMultiRunStore';
import * as magic from '@/lib/magicPrompts';
import * as knowledge from '@/lib/sessionKnowledgeApi';
import * as style from '@/lib/responseStyle';
import * as creation from './createSession';
import * as keep from './keep';
import * as lanes from './laneData';
import { withMultiRunMembership } from './identity';
import { buildMultiRunIndex } from './runs';
import { startRunFusion } from './fusion';

const calls: string[] = [];
const directory = '/repo';
const judge = { providerID: 'devin', modelID: `local-${'a'.repeat(64)}`, agent: 'build' };
const session = (id: string): Session => ({
  id, directory, projectID: 'p', title: id, cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 },
  metadata: withMultiRunMembership({}, {
    version: 1, sessionID: id, group: { kind: 'id', id: '9f512893-6e63-4e49-a534-5de733ca103f' },
    groupSlug: 'fusion-test', role: 'run', providerID: 'test', modelID: id,
  }),
});
const sourceIds = ['a', 'b'];
const sessionById = new Map(sourceIds.map(id => [id, session(id)]));
const [run] = buildMultiRunIndex(sessionById.values(), () => directory).runs.values();
const start = (providerID = judge.providerID) => startRunFusion({ run, sourceIds, sessionById, judge: { ...judge, providerID } });
let reject: 'catalog' | 'verification' | 'ambiguous' | undefined;
let code = false;
afterEach(() => mock.restore());
beforeEach(() => {
  calls.length = 0;
  reject = undefined;
  code = false;
  spyOn(opencodeClient, 'getSession').mockImplementation(async id => session(id));
  spyOn(opencodeClient, 'deleteSession').mockImplementation(async (id, target) => { calls.push(`delete:${id}:${target}`); return true; });
  spyOn(opencodeClient, 'sendMessage').mockImplementation(async params => {
    const resolved = await resolveDispatchSelection(params);
    if (params.providerID === 'devin') {
      const text = withDevinContext(params.text, params.context ?? []);
      expect(text).toContain('reply-a');
      expect(text).toContain('reply-b');
      await params.beforeSend?.();
      expect((await resolved.verify?.())?.sessionID).toBe('new');
    } else {
      expect(params.context?.length).toBeGreaterThan(0);
      expect(params.text).toBe('session.fusion.visible');
    }
    calls.push('prompt');
    if (reject === 'ambiguous') throw new Error('connection lost');
    return 'msg';
  });
  spyOn(admission, 'requireDevinRoute').mockImplementation(async (target, model) => {
    expect(model).toEqual({ providerID: 'devin', id: judge.modelID, variant: undefined });
    calls.push(`catalog:${target}`);
    if (reject === 'catalog') throw new Error('not offered');
    return { label: 'Neon XHigh', revision: 'revision', assertCurrent: () => {} };
  });
  spyOn(selection, 'resolveCheckedSendSelection').mockImplementation(async (id, target, desired) => {
    expect(desired).toEqual(judge);
    calls.push(`resolve:${id}:${target}`);
    return { verify: async () => {
      calls.push('verify');
      if (reject === 'verification') throw admission.devinUnavailable();
      return { sessionID: id, modelID: desired.modelID, agent: judge.agent, revision: 'revision' };
    } };
  });
  spyOn(creation, 'createMultiRunSession').mockImplementation(async input => {
    calls.push(`create:${input.directory}`);
    return session('new');
  });
  spyOn(registration, 'registerMultiRunSession').mockImplementation(record => { calls.push('register'); return record; });
  spyOn(keep, 'resolveRunMemberLocation').mockImplementation(async () => code ? {
    project: { id: 'p', path: directory }, worktree: { path: '/lane', projectDirectory: directory, branch: 'lane', label: 'lane' },
  } : null);
  spyOn(lanes, 'loadLaneDiffStat').mockResolvedValue({ files: 1, insertions: 1, deletions: 0 });
  spyOn(lanes, 'loadLaneFirstPrompt').mockResolvedValue({ messageId: 'msg', text: 'task', files: [] });
  spyOn(lanes, 'loadLaneLastReply').mockImplementation(async id => `reply-${id}`);
  spyOn(magic, 'loadMagicPrompts').mockResolvedValue({ render: key => key });
  spyOn(knowledge, 'syncSessionKnowledge').mockImplementation(async () => { calls.push('knowledge'); });
  spyOn(style, 'fetchResponseStyleInstruction').mockResolvedValue(undefined);
});

test('explicit Devin judge verifies in the destination and dispatches one prompt before registration', async () => {
  await start();
  expect(calls).toEqual(['catalog:/repo', 'create:/repo', 'resolve:new:/repo', 'verify', 'prompt', 'register']);
});
test('a Devin judge cannot silently drop the original prompt files', async () => {
  spyOn(lanes, 'loadLaneFirstPrompt').mockResolvedValue({ messageId: 'msg', text: 'task', files: [{ mime: 'text/plain', url: 'file:///private/clip.mp4' }] });
  await expect(start()).rejects.toThrow('Devin');
  expect(calls).toEqual([]);
});
test('a response judge cannot reuse a source pick in another project directory', async () => {
  spyOn(keep, 'resolveRunMemberLocation').mockResolvedValue({ project: { id: 'p', path: '/other' }, worktree: null });
  await expect(start()).rejects.toThrow('worktree isolation');
  expect(calls).toEqual([]);
});

test('a missing route or a new worktree cannot create a session', async () => {
  reject = 'catalog';
  await expect(start()).rejects.toThrow('not offered');
  code = true;
  await expect(start()).rejects.toThrow();
  expect(calls).toEqual(['catalog:/repo']);
});
test('a failed check removes only the undispatched session', async () => {
  reject = 'verification';
  await expect(start()).rejects.toThrow(admission.devinUnavailable().message);
  expect(calls).toEqual(['catalog:/repo', 'create:/repo', 'resolve:new:/repo', 'verify', 'delete:new:/repo']);
});
test('ambiguous delivery keeps the session visible without replay', async () => {
  reject = 'ambiguous';
  await expect(start()).rejects.toThrow('connection lost');
  expect(calls).toEqual(['catalog:/repo', 'create:/repo', 'resolve:new:/repo', 'verify', 'prompt', 'register']);
});
test('an ordinary judge retains synthetic context and existing registration order', async () => {
  await start('ordinary');
  expect(calls).toEqual(['create:/repo', 'register', 'knowledge', 'prompt']);
});
