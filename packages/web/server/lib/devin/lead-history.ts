import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { matchesDevinPublication } from '../session-lead/devin-publication.js';
import { devinBodyDigest, type LeadPin } from '../watch/devin-turn.js';
import { queueReceipt } from './admission.js';
import { devinInputs } from './context.js';
import { devinIdentifier as id, pickerRPC } from './display.js';
import { checkpoint, confirmationID } from './journal.js';
import type { DevinHost } from './picker.js';
import { leadFor, wakeDenied } from './watch.js';

const row = z.looseObject({ id, type: z.string() });
const idle = row.extend({ type: z.literal('idle'), outcome: z.literal('succeeded'), error: z.undefined() });
const synthetic = row.extend({ type: z.literal('synthetic'), text: z.string(), description: z.string(), metadata: z.record(z.string(), z.unknown()) });
const nativeName = z.enum(['devin_read', 'devin_edit', 'devin_delete', 'devin_move', 'devin_search', 'devin_execute',
  'devin_think', 'devin_fetch', 'devin_switch_mode', 'devin_other', 'devin_tool']);
const nativeTool = z.strictObject({
  type: z.literal('tool'), id: z.uuidv4(), executed: z.literal(true), name: nativeName,
  native: z.strictObject({ $opencodeJsonResult: z.literal(true) }),
  time: z.strictObject({ created: z.number().positive(), ran: z.number().positive(), completed: z.number().positive() }),
  state: z.strictObject({ status: z.literal('completed'), input: z.strictObject({}),
    content: z.tuple([z.strictObject({ type: z.literal('text'), text: z.literal('"completed"') })]) }),
});
const hostTool = z.object({ type: z.literal('tool'), id: id.regex(/^devin_[0-9a-f-]+$/u),
  name: z.string().min(1).refine(name => !nativeName.safeParse(name).success), executed: z.literal(false).optional(),
  time: z.object({ completed: z.number().positive() }),
  state: z.object({ status: z.literal('completed'), input: z.object({ action: z.string().optional() }) }) });
const answer = row.extend({ type: z.literal('assistant'), agent: z.string(),
  model: z.object({ id: z.string(), providerID: z.literal('devin'), variant: z.literal('default').optional() }),
  finish: z.literal('stop'), rawFinish: z.literal('openchamber-devin:end_turn'), error: z.undefined(), retry: z.undefined(),
  time: z.object({ completed: z.number().positive() }),
  content: z.array(z.union([
    z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('reasoning') }),
    nativeTool, hostTool,
  ])).refine(parts => {
    const ids = parts.flatMap(part => part.type === 'tool' ? [part.id] : []);
    return new Set(ids).size === ids.length;
  }),
});
const user = row.extend({ type: z.literal('user'), text: z.string().min(1), metadata: z.object({
  openchamberDevin: pickerRPC.methods.queueOutcome.input.extend({ assignmentID: z.null() }),
  openchamberDevinQueue: z.literal(true).optional(), openchamberDevinWake: z.never().optional(),
}) });
const snapshot = z.object({ messages: row.array().min(1), context: z.array(z.unknown()), checkpoint, batch: z.unknown(),
  outcomes: z.array(z.object({ key: id, value: queueReceipt })), worker: z.undefined(), squad: z.undefined(),
  stopped: id.array().default([]), cancelled: id.array().default([]), held: id.array().default([]) });
const delegation = new Set(['session.create', 'session.send', 'session.fork', 'squad.create', 'squad.enqueue', 'lead.publish']);
type Row = z.output<typeof row>;
type Snapshot = z.output<typeof snapshot>;
type Session = Awaited<ReturnType<DevinHost['session']>>;

function hostCalls(reply: z.output<typeof answer>) {
  return reply.content.flatMap(part => part.type === 'tool' && !part.executed ? [part.id] : []);
}

function publicationAt(rows: Row[], offset: number, pin: LeadPin) {
  const { owner: sessionID, agent, modelID } = pin;
  const idleID = idle.parse(rows[offset]).id;
  const raw = rows[offset + 1];
  const reply = answer.parse(raw);
  const input = synthetic.parse(rows[offset + 2]);
  idle.parse(rows[offset + 3]);
  let index = offset + 4;
  while (rows[index]?.type === 'assistant') index++;
  const origin = rows[index];
  const { openchamberDevinWake, ...metadata } = input.metadata;
  const calls = hostCalls(reply);
  const call = calls.at(-1);
  if (origin?.type !== 'user' || reply.agent !== agent || reply.model.id !== modelID || !call
    || !matchesDevinPublication(raw, call)
    || !same(openchamberDevinWake, { sessionID, messageID: input.id, agent, modelID })) wakeDenied();
  const text = reply.content.map(part => part.type === 'text' ? part.text : '').join('');
  const bodyDigest = devinBodyDigest({ id: input.id, text: input.text, description: input.description, metadata, sessionID, delivery: 'steer', resume: true });
  return { idleID, inputID: input.id, assistantID: reply.id, origin: origin.id, count: metadata.count, calls, bodyDigest,
    replyDigest: createHash('sha256').update(text).digest('hex') };
}

function checkLatest(data: Snapshot, pin: LeadPin, input: z.output<typeof user>, reply: z.output<typeof answer>) {
  const { checkpoint: prior, batch } = data;
  const { agent, modelID, revision, mark } = pin;
  const queued = input.metadata.openchamberDevinQueue;
  const direct = { users: [input.id], agent, modelID, revision, assignmentID: null };
  const binding = queued ? { ...direct, queued } : direct;
  const calls = hostCalls(reply);
  if (!same(batch, { ...binding, leadMark: mark, successful: true })) {
    const time = z.object({ created: z.number().positive() }).parse(input.time);
    if (!same(batch, binding) || reply.content.some(part => part.type === 'tool') || time.created < mark) wakeDenied();
  }
  const replay = devinInputs(data.context);
  if (prior.messageID !== input.id || prior.status !== 'complete' || !prior.selectors || !prior.reply
    || !same(calls, prior.calls) || replay.messageID !== input.id || replay.users.at(-1)?.index !== prior.history.length - 1
    || replay.replies.get(prior.history.length) !== prior.reply || prior.history.some((hash, i) => replay.history[i] !== hash)) wakeDenied();
}

export type LeadHistorySource = z.input<typeof snapshot>;
type Stored = Awaited<ReturnType<DevinHost['storage']['get']>>;

export function proveLeadHistory(session: Session, revision: string, saved: Stored, source: LeadHistorySource, publicationIdleID?: string) {
  const data = snapshot.parse(source);
  const prior = data.checkpoint;
  if (!same(prior, saved)) wakeDenied();
  const rows = data.messages.filter(item => item.type !== 'system' && item.type !== 'skill');
  const start = publicationIdleID ? rows.findIndex(item => item.id === publicationIdleID) : 0;
  const idleID = idle.parse(rows[start]).id;
  const pin = leadFor(session, prior.messageID, revision);
  const confirmations = new Set(prior.confirmations);
  const stopped = new Set([...data.stopped, ...data.cancelled, ...data.held]);
  const receipts = new Map(data.outcomes.map(({ key, value }) => [key, value]));
  if (receipts.size !== data.outcomes.length || stopped.has(pin.origin)) wakeDenied();
  const hash = createHash('sha256');
  const seen = new Set<string>();
  for (const item of data.messages) {
    if (seen.has(item.id)) wakeDenied();
    seen.add(item.id);
    hash.update(JSON.stringify(item));
  }
  let publication = null;
  for (let i = start; i < rows.length; i += 3) {
    idle.parse(rows[i]);
    const reply = answer.parse(rows[i + 1]);
    const raw = rows[i + 2];
    if (raw?.type === 'synthetic') {
      publication = publicationAt(rows, i, pin);
      if (stopped.has(publication.inputID) || stopped.has(publication.origin)) wakeDenied();
      if (i === start) pin.origin = publication.origin;
      break;
    }
    if (publicationIdleID) wakeDenied();
    const input = user.parse(raw);
    const { agent, modelID, owner: sessionID } = pin;
    const messageID = input.id;
    const stamp = { version: 1, sessionID, modelID, agent, revision, messageID, assignmentID: null };
    const confirmation = confirmationID(prior.owner, revision, modelID, messageID);
    const receipt = receipts.get(messageID);
    if (messageID.endsWith('_ocw1') || stopped.has(messageID) || !same(input.metadata.openchamberDevin, stamp)
      || !confirmations.has(confirmation) || reply.model.id !== modelID || reply.agent !== agent
      || !reply.content.some(part => part.type === 'text' && part.text.trim())
      || reply.content.some(part => part.type === 'tool' && !part.executed && (part.name === 'task' || (part.name === 'openchamber'
        && (!part.state.input.action || delegation.has(part.state.input.action)))))) wakeDenied();
    if (input.metadata.openchamberDevinQueue ? receipt?.confirmation !== confirmation || receipt.status !== 'complete' : receipt) wakeDenied();
    if (!i) checkLatest(data, pin, input, reply);
  }
  return pickerRPC.methods.leadHistory.output.parse({ version: 1, pin, idleID, historyDigest: hash.digest('hex'), publication });
}
