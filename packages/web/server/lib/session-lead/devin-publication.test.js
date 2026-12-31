import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { callContext } from '../agent-tool/call-context.js';
import { createLeadActions } from './actions.js';
import { matchesDevinPublication } from './devin-publication.js';
import { createLeadJournal } from './journal.js';
import { createPublications } from './publication.js';
import { createSessionLeadServer } from './server.js';

const owner = 'ses_lead';
const callId = 'devin_4b40422d-e173-4f06-98fd-5e6f6aa4a026';
const action = 'lead.publish';
const success = { schemaVersion: 1, ok: true, action };
const data = { pending: true, instruction: 'Write the final answer now, without further tools.' };
const result = { type: 'text', text: JSON.stringify({ ...success, data }) };
const state = { status: 'completed', input: { action, parameters: {} }, content: [result], metadata: { openchamber: success } };
const publish = { type: 'tool', id: callId, name: 'openchamber', state, time: { completed: 12 } };
const previous = { ...publish, id: 'another', state: { status: 'completed', input: { action: 'projects.list' } } };
const prelude = { type: 'text', text: 'Internal handoff' };
const answer = { type: 'text', text: 'Both workers finished' };
const message = {
  id: 'msg_assistant', type: 'assistant', model: { providerID: 'devin', id: `local-${'a'.repeat(64)}` },
  time: { completed: 15 }, finish: 'stop', rawFinish: 'openchamber-devin:end_turn',
  content: [previous, prelude, publish, { type: 'reasoning', text: 'private' }, answer],
};
const idle = { id: 'msg_end', type: 'idle', outcome: 'succeeded' };
const wake = { id: 'msg_batch', type: 'synthetic', metadata: { source: 'openchamber-watch' } };
const start = { ...idle, id: 'msg_start' };
const expected = { owner, mark: 1, assistantID: message.id, callId, idleID: idle.id, inputID: wake.id };
const marker = { [message.id]: { kind: 'devin', callId } };

it('requires one verified final direct host result and nonblank answer in a completed local Devin stop', () => {
  expect(matchesDevinPublication(message, callId)).toBe(true);
  expect(matchesDevinPublication(message, `${callId}a`)).toBe(false);
  for (const change of [
    { model: { ...message.model, providerID: 'fixture' } }, { model: { ...message.model, id: 'cloud' } },
    { error: {} }, { retry: {} }, { time: {} }, { finish: 'length' }, { rawFinish: 'openchamber-devin:max_tokens' },
    { content: [prelude, publish] }, { content: [publish, { type: 'text', text: '  ' }] },
    { content: [publish, previous, answer] }, { content: [publish, answer, previous] },
    { content: [{ ...publish, id: 'other' }, publish, answer] }, { content: [publish, publish, answer] },
  ]) expect(matchesDevinPublication({ ...message, ...change }, callId)).toBe(false);
  for (const change of [
    { name: 'execute' }, { executed: true }, { time: {} },
    ...[
      { status: 'running' }, { status: 'error' }, { input: { action: 'projects.list' } },
      { metadata: { openchamber: { ...success, ok: false } } }, { metadata: undefined },
      { content: [] }, { content: [result, result] }, { content: [answer] },
      { content: [{ ...result, text: JSON.stringify({ ...success, data: { pending: false } }) }] },
      { content: [{ ...result, text: JSON.stringify({ ...success, data, ok: false }) }] },
    ].map(patch => ({ state: { ...state, ...patch } })),
  ]) expect(matchesDevinPublication({ ...message, content: [{ ...publish, ...change }, answer] }, callId)).toBe(false);
});

describe('direct Devin Lead publication recovery', () => {
  let directory;
  let journal;
  let metadata;
  let pages;
  let runtime;
  let write;
  let read;
  let listed;
  let confirm;
  let remind;
  const open = () => {
    journal = createLeadJournal(directory, text => new Error(text));
    listed = vi.fn();
    const list = async ({ sessionID, cursor }) => {
      listed();
      expect(sessionID).toBe(owner);
      const index = Number(cursor ?? 0);
      return { data: pages[index], cursor: { next: pages[index + 1] ? String(index + 1) : undefined } };
    };
    runtime = createPublications(journal, () => ({ message: { list }, session: { get: read } }), async () => directory,
      async (_, decide) => { const patch = decide(metadata); if (patch) await write(patch); return { changed: !!patch }; },
      remind, { isManagedOpenCode: () => true, confirmPublication: confirm });
  };
  const close = () => { runtime.stop(); journal.close(); };
  const stage = async (id = callId, managed = true) => {
    const actions = createLeadActions({ journal, isManagedOpenCode: () => managed, createError: text => new Error(text),
      getSession: async () => ({ id: owner, metadata, directory }) });
    const service = createOpenChamberControlService({ leadActions: actions });
    const options = callContext(action, { messageID: message.id, callID: id }, owner, {});
    expect(await service.execute(action, {}, directory, options)).toEqual(data);
  };
  const drained = () => vi.waitFor(() => expect(journal.publications.has(owner)).toBe(false), { interval: 2 });
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'lead-devin-'));
    metadata = { openchamber: { lead: { at: 1 } } };
    pages = [[idle, message], [wake, start]];
    write = vi.fn(async patch => { metadata = mergeMetadataPatch(metadata, patch); });
    read = vi.fn(async () => ({ id: owner, metadata }));
    confirm = vi.fn(async () => {});
    remind = vi.fn(async () => {});
    open();
  });
  afterEach(async () => {
    close();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('recovers the staged call across pages after a later human turn, without publishing the later answer', async () => {
    await stage();
    close();
    open();
    pages.unshift([{ ...idle, id: 'later' }, { ...message, id: 'reply', content: [answer] }, { type: 'user', id: 'follow' }]);
    runtime.recover();
    runtime.idle(owner);
    await drained();
    close();
    open();
    runtime.recover();
    expect(metadata.openchamber.leadPublished).toEqual(marker);
    expect(write).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
    expect(remind).not.toHaveBeenCalled();
  });

  it.each(['write', 'readback', 'confirmation'])('keeps the stage on failed %s and replays the exact confirmation', async failure => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await stage();
    if (failure === 'write') write.mockRejectedValueOnce(new Error('offline'));
    if (failure === 'readback') read.mockResolvedValueOnce({ id: owner, metadata });
    if (failure === 'confirmation') confirm.mockRejectedValueOnce(new Error('lost acknowledgement'));
    expect(runtime.readyForQueue(owner)).toBe(false);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { interval: 2 });
    expect(journal.publications.has(owner)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(failure === 'confirmation' ? 1 : 0);
    close();
    open();
    runtime.recover();
    await drained();
    expect(confirm.mock.calls).toEqual(failure === 'confirmation' ? [[expected], [expected]] : [[expected]]);
    expect(metadata.openchamber.leadPublished).toEqual(marker);
    expect(write).toHaveBeenCalledTimes(failure === 'write' ? 2 : 1);
    expect(remind).not.toHaveBeenCalled();
  });

  it('keeps the staged request until the terminal idle and ignores an unrequested successful call', async () => {
    runtime.idle(owner);
    expect(listed).not.toHaveBeenCalled();
    await stage();
    pages = [[message, wake, start]];
    runtime.idle(owner);
    await vi.waitFor(() => expect(listed).toHaveBeenCalled(), { interval: 2 });
    expect(journal.publications.has(owner)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(remind).not.toHaveBeenCalled();
    close();
    open();
    pages = [[idle, message, wake, start]];
    runtime.recover();
    await drained();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it('holds pending decisions for their owner and fails closed on unreadable state or teardown', () => {
    const card = { id: 'q', title: 'Layout', question: 'Which?', at: 1, options: [{ label: 'List' }] };
    const reply = { answers: [{ id: 'q', at: 1, question: 'Layout', answer: 'List' }], suggestions: [] };
    journal.stage(owner, { digest: { questions: [card] } }, 'choice', reply, 1);
    close();
    open();
    expect(runtime.readyForQueue(owner)).toBe(false);
    expect(runtime.readyForQueue('ses_other')).toBe(true);
    journal.confirm(owner, 'choice');
    expect(runtime.readyForQueue(owner)).toBe(true);
    vi.spyOn(journal, 'pending').mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(runtime.readyForQueue(owner)).toBe(false);
    const database = vi.spyOn(journal, 'database').mockImplementationOnce(() => { throw new Error('unreadable'); });
    expect(runtime.readyForQueue(owner)).toBe(false);
    runtime.stop();
    database.mockClear();
    expect(runtime.readyForQueue(owner)).toBe(false);
    runtime.recover();
    expect(database).not.toHaveBeenCalled();
  });

  it('holds a restored stage before connect and retries a lost confirmation without another write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gate = Promise.withResolvers();
    confirm.mockRejectedValueOnce(new Error('lost')).mockImplementationOnce(() => gate.promise);
    await stage();
    close();
    open();
    expect(journal.publications.has(owner)).toBe(false);
    expect(runtime.readyForQueue(owner)).toBe(false);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { interval: 2 });
    expect(metadata.openchamber.leadPublished).toEqual(marker);
    expect(runtime.readyForQueue(owner)).toBe(false);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2), { interval: 2 });
    expect(runtime.readyForQueue(owner)).toBe(false);
    expect(runtime.readyForQueue('ses_other')).toBe(true);
    gate.resolve();
    await drained();
    expect(runtime.readyForQueue(owner)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls).toEqual([[expected], [expected]]);
  });

  it('leaves a marker written during shutdown staged and needs no handler for an ordinary input', async () => {
    await stage();
    write.mockImplementationOnce(async patch => {
      metadata = mergeMetadataPatch(metadata, patch);
      runtime.stop();
    });
    expect(runtime.readyForQueue(owner)).toBe(false);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1), { interval: 2 });
    expect(runtime.readyForQueue(owner)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    close();
    confirm = undefined;
    open();
    expect(runtime.readyForQueue(owner)).toBe(false);
    await drained();
    expect(runtime.readyForQueue(owner)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps a reserved Watch stage without a handler and confirms it through the server on reconnect', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const batch = { ...wake, id: `${wake.id}_ocw1` };
    await stage();
    close();
    const server = confirmPublication => createSessionLeadServer({
      dataDir: directory, isManagedOpenCode: () => true, confirmPublication, createError: text => new Error(text),
      buildOpenCodeUrl: route => `http://localhost${route}`, getOpenCodeAuthHeaders: () => ({}),
      complete: () => false, listLeads: async () => [], resolveSessionDirectory: async () => directory,
      readOverviewLocale: async () => 'en', updateMetadata: async (_, decide) => {
        const patch = decide(metadata);
        if (patch) await write(patch);
        return { changed: !!patch };
      },
    });
    vi.stubGlobal('fetch', async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith('/message')) return Response.json({ data: [idle, message, batch, start] });
      if (url.pathname.endsWith(`/${owner}`)) return Response.json({ data: { id: owner, metadata } });
      return Response.json({ data: {} });
    });
    let lead = server();
    try {
      expect(lead.readyForQueue(owner)).toBe(false);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[session-lead] Could not reconcile a pending publication'));
      expect(metadata.openchamber.leadPublished).toEqual(marker);
      lead.stop();
      expect(lead.readyForQueue(owner)).toBe(false);
      confirm.mockRejectedValueOnce(new Error('coordinator unavailable'));
      lead = server(proof => confirm(proof));
      lead.onStreamStatus({ type: 'connect' });
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      lead.onStreamStatus({ type: 'disconnect' });
      lead.onStreamStatus({ type: 'connect' });
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
      expect(lead.readyForQueue(owner)).toBe(true);
      const receipt = { ...expected, inputID: batch.id };
      expect(confirm.mock.calls).toEqual([[receipt], [receipt]]);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      lead.stop();
      vi.unstubAllGlobals();
    }
  });

  it('does not certify a single synthetic input when the turn also consumed a user message', async () => {
    await stage();
    pages[1].splice(1, 0, { type: 'user', id: 'coalesced' });
    runtime.idle(owner);
    await drained();
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ ...expected, inputID: null });
  });

  it('never promotes an ordinary, stale, ambiguous or interrupted request to a mixed publication', async () => {
    for (const history of [
      [{ ...idle, outcome: 'interrupted' }, message], [idle, wake, message], [idle, { id: 'new', type: 'user' }, message],
      [idle, { ...message, id: 'more', content: [answer] }, message], [idle, { ...message, content: [previous, answer] }],
    ]) {
      await stage();
      pages = [history, [wake, start]];
      runtime.idle(owner);
      await drained();
    }
    pages = [[idle, message, wake, start]];
    for (const args of [['nested'], [callId, false], [`${callId}a`]]) {
      await stage(...args);
      runtime.idle(owner);
      await drained();
    }
    await stage();
    await stage(`${callId}a`);
    runtime.idle(owner);
    await drained();
    await stage();
    metadata.openchamber.lead.at = 2;
    runtime.idle(owner);
    await drained();
    expect(write).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});
