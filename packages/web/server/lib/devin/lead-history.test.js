import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionMessage } from '@opencode/schema/session-message';
import { Effect, Schema } from 'effect';
import { expect, it } from 'vitest';
import { publishInstruction } from '../session-lead/devin-publication.js';
import { verifyPublication } from '../message-queue/wake-publication.js';
import { confirmationID } from './journal.js';
import { proveLeadHistory } from './lead-history.js';
import { devinInputs, projectUpdates } from './model.js';

const server = realpathSync(new URL('../../../node_modules/@opencode/server', import.meta.url));
const chunk = name => pathToFileURL(join(server, '../core/dist/chunks', `identity-${name}.js`));
const ai = join(realpathSync(chunk('v5s56yhv')), '../../../../ai/dist/effect.js');
const { StreamEvent, ToolResultValue } = await import(pathToFileURL(ai).href);
const { createStreamEventPublisher2 } = await import(chunk('t6svx604').href);
const { update3 } = await import(chunk('92ax2c2q').href);
const { toLLMMessages2 } = await import(chunk('9fag4js6').href);
const { toHook2 } = await import(chunk('8kmaz1w4').href);
const modelID = `local-${'a'.repeat(64)}`;
const model = { id: modelID, providerID: 'devin' };
const agent = 'build', sessionID = 'ses_lead', revision = 'b'.repeat(64);
const session = { id: sessionID, agent, model, projectID: 'global', location: { directory: '/fixture' }, metadata: { openchamber: { lead: { at: 1 } } } };
const text = value => ({ type: 'text', text: value });
const host = () => ({ type: 'tool', id: `devin_${randomUUID()}`, name: 'read', executed: false, time: { completed: 5 },
  state: { status: 'completed', input: {}, content: [text('ok')] } });

async function nativeRead(status = 'completed') {
  const parts = [];
  const projection = projectUpdates(part => parts.push(part));
  projection.update({ sessionUpdate: 'tool_call', toolCallId: 'acp', title: 'Read', kind: 'read', status: 'pending' });
  projection.update({ sessionUpdate: 'tool_call_update', toolCallId: 'acp', status });
  const [call, result] = parts;
  let tool;
  const store = {
    appendAssistantPart: (_, value) => Effect.sync(() => { tool = { ...value, time: { ...value.time } }; }),
    updateAssistantPart: (_, key, apply) => Effect.sync(() => { expect(key.callID).toBe(tool.id); apply(tool); }),
  };
  const publisher = createStreamEventPublisher2({
    publish: ({ type }, data) => type.startsWith('session.tool.') ? update3(store, { type, data, created: 4 }) : Effect.void,
  }, { sessionID, assistantMessageID: 'msg_answer', agent, model });
  const toolEvent = { id: call.toolCallId, name: call.toolName, providerExecuted: call.providerExecuted };
  await Effect.runPromise(publisher.publish(StreamEvent.toolCallText({ ...toolEvent, input: call.input })));
  if (result) await Effect.runPromise(publisher.publish(StreamEvent.toolResult({ ...toolEvent,
    result: ToolResultValue.make(result.result, result.isError ? 'error' : 'json') })));
  return Schema.encodeSync(SessionMessage.AssistantTool)(tool);
}

function fixture(content, earlier = []) {
  const confirm = id => confirmationID(sessionID, revision, modelID, id);
  const binding = { agent, modelID, revision, assignmentID: null };
  const messages = [earlier, content].flatMap((tools, index) => [
    { type: 'user', id: `msg_${index}`, text: 'Ask', metadata: { openchamberDevinQueue: true,
      openchamberDevin: { version: 1, sessionID, ...binding, messageID: `msg_${index}` } } },
    { type: 'assistant', id: `msg_answer_${index}`, model, agent, finish: 'stop', rawFinish: 'openchamber-devin:end_turn',
      time: { completed: 6 }, content: [...tools, text('Done')] },
    { type: 'idle', id: `msg_idle_${index}`, outcome: 'succeeded' },
  ]);
  const context = toLLMMessages2(messages, model).map(toHook2);
  const ids = ['msg_0', 'msg_1'];
  const checkpoint = { owner: sessionID, messageID: 'msg_1', acp: 'fixture', status: 'complete', calls: content.filter(t => !t.executed).map(t => t.id),
    config: { modelID, effortID: null, options: {} }, selectors: ['ask', 'model'].map(id => ({ id, category: null, label: id, value: id })),
    route: { providerID: 'devin', modelID }, revision, confirmations: ids.map(confirm),
    history: devinInputs(toLLMMessages2(messages.slice(0, 4), model).map(toHook2)).history, reply: createHash('sha256').update('Done').digest('hex') };
  const source = { checkpoint, messages: messages.reverse(), context, outcomes: ids.map(key => ({ key, value: { confirmation: confirm(key), status: 'complete' } })),
    batch: { ...binding, users: ['msg_1'], queued: true, leadMark: 1, successful: true } };
  return { source, prove: () => proveLeadHistory(session, revision, checkpoint, source) };
}

it('replays earlier and latest native reads inline and checks host results separately', async () => {
  const read = await nativeRead();
  expect(read).toMatchObject({ executed: true, name: 'devin_read', native: { $opencodeJsonResult: true },
    state: { status: 'completed', input: {}, content: [text('"completed"')] } });
  const { prove, source } = fixture([host(), read, host()], [await nativeRead()]);
  expect(source.context.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool', 'tool']);
  expect(prove().publication).toBeNull();
  source.checkpoint.calls.reverse();
  expect(prove).toThrow();
  source.checkpoint.calls.reverse();
  source.checkpoint.calls.pop();
  expect(prove).toThrow();
  const direct = fixture([read]);
  delete direct.source.messages[2].metadata.openchamberDevinQueue;
  delete direct.source.batch.queued;
  direct.source.outcomes.pop();
  expect(direct.prove().publication).toBeNull();
  direct.source.checkpoint.calls.push(read.id);
  expect(direct.prove).toThrow();
});

it('requires the complete native result on every direct turn and before publication', async () => {
  const read = await nativeRead();
  const latest = fixture([read]);
  const prior = fixture([], [read]);
  const publication = grouped([read]);
  for (const bad of [await nativeRead('failed'), await nativeRead('in_progress'),
    { ...read, name: 'task' }, { ...read, name: 'devin_task' }, { ...read, name: 'openchamber' },
    { ...read, id: host().id }, { ...read, executed: false }, { ...read, native: {} },
    { ...read, time: { created: 4, ran: 4 } }, { ...read, state: { ...read.state, input: { action: 'session.create' } } },
    { ...read, state: { ...read.state, content: [text('"failed"')] } }, { ...host(), name: 'devin_read' },
    { ...host(), id: read.id }, { ...host(), executed: true }]) {
    latest.source.messages[1].content[0] = bad;
    prior.source.messages[4].content[0] = bad;
    publication.content[0] = bad;
    expect(latest.prove).toThrow();
    expect(prior.prove).toThrow();
    expect(publication.prove).toThrow();
  }
  expect(fixture([read, read]).prove).toThrow();
  const lost = fixture([read]);
  lost.source.outcomes.shift();
  expect(lost.prove).toThrow();
  const unmarked = fixture([read]);
  delete unmarked.source.batch.leadMark;
  delete unmarked.source.batch.successful;
  unmarked.source.messages[2].time = { created: 2 };
  expect(unmarked.prove).toThrow();
});

function grouped(tools) {
  const success = { action: 'lead.publish', schemaVersion: 1, ok: true };
  const publish = { ...host(), name: 'openchamber', state: { status: 'completed', input: { action: success.action }, metadata: { openchamber: success },
    content: [text(JSON.stringify({ ...success, data: { pending: true, instruction: publishInstruction } }))] } };
  const { prove, source } = fixture([...tools, publish]);
  const batch = 'msg_batch_ocw1';
  source.messages[2] = { type: 'synthetic', id: batch, description: 'Watch: batch', text: 'Report', metadata: {
    source: 'openchamber-watch', watchId: 'lead-default', count: 2, batchId: batch, kind: 'batch',
    openchamberDevinWake: { sessionID, messageID: batch, agent, modelID } } };
  source.checkpoint.messageID = batch;
  return { prove, publish, content: source.messages[1].content, batch };
}

it('matches a grouped publication only to the ordered host receipt, not the inline read', async () => {
  const read = await nativeRead();
  const first = host(), second = host();
  const { prove, publish, batch, content } = grouped([first, read, second]);
  const checked = prove();
  const { calls, bodyDigest, replyDigest, assistantID, idleID } = checked.publication;
  expect(calls).toEqual([first.id, second.id, publish.id]);
  const receipt = { version: 1, batch, status: 'complete', calls, bodyDigest, replyDigest };
  const turn = { pin: checked.pin, state: { batch, claim: { bodyDigest } }, members: [{}, {}] };
  const proof = { owner: sessionID, mark: 1, inputID: batch, callId: publish.id, assistantID, idleID };
  const verify = output => verifyPublication({ rpc: { call: async () => ({ output }) } }, turn, proof, checked);
  expect(await verify(receipt)).toBe(true);
  for (const wrong of [[second.id, publish.id], [second.id, first.id, publish.id]]) expect(await verify({ ...receipt, calls: wrong })).toBe(false);
  await expect(verify(undefined)).rejects.toThrow();
  content.push(await nativeRead());
  expect(prove).toThrow();
  content.pop();
  publish.executed = true;
  expect(prove).toThrow();
});
