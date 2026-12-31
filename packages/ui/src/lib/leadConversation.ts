import { z } from 'zod';
import { readContextPart } from './messages/contextParts';
import { parseMetadata } from './metadataParse';
import type { Message, Metadata, Part, ToolPart } from './opencode/model';
import { readPromptOrigin } from './opencode/prompt-origin';
import { readSessionNotice } from './opencode/session-notices';
import { isShownInPlace, renderedPage } from './opencode/tools';
import { scriptCards } from './opencode/script-cards';
import { UI_BLOCK_ANSWER_METADATA_KEY, uiBlockAnswerRecord } from './uiBlockReply';

const wakes = new Set([
  'openchamber-session', 'openchamber-workflow', 'openchamber-wait', 'openchamber-pr-watch',
  'openchamber-watch', 'openchamber-pool', 'openchamber-strategy', 'openchamber-share-answer', 'openchamber-lead-handover',
  'openchamber-publish-reminder',
  'shell', 'subagent', 'codemode',
]);

const scheduleSchema = z.object({ id: z.string().trim().min(1) });

export function leadInput(message: Message): 'human' | 'background' | undefined {
  if (message.role === 'user') {
    const schedule = message.metadata?.schedule;
    const scheduled = schedule && scheduleSchema.safeParse(schedule).success;
    return scheduled || readPromptOrigin(message) ? 'background' : 'human';
  }
  if (message.role !== 'synthetic') return;
  const source = message.metadata?.source;
  if (typeof source === 'string' && wakes.has(source)) return 'background';
  const answer = message.metadata?.[UI_BLOCK_ANSWER_METADATA_KEY];
  if (answer && parseMetadata(uiBlockAnswerRecord, answer).success) return 'human';
  if (message.metadata?.openchamberLeadAnswer || source === 'openchamber-page-answer') {
    const notice = readSessionNotice(message);
    if (notice?.kind === 'lead-answer' || (notice?.kind === 'page-answer' && notice.outcome !== 'ui-not-drawn')) return 'human';
  }
}

export function createLeadRun() {
  let answering = false;
  let background = false;
  return (message: Message, input: ReturnType<typeof leadInput>) => {
    if (message.role === 'user' || message.role === 'synthetic') {
      if (message.pending) return background;
      if (input === 'human') {
        answering = true;
        background = false;
      } else if (input === 'background' && !answering) {
        background = true;
      }
    } else if (message.role === 'assistant') {
      answering = !background && !(message.finish === 'stop' || message.finish === 'error' || message.error || message.closedLocally);
    } else if (message.role === 'idle') {
      answering = false;
    }
    return background;
  };
}

const publicationSchema = z.object({ openchamber: z.object({ leadPublished: z.record(z.string(), z.unknown()) }) });
export const leadPublications = (metadata?: Metadata) =>
  parseMetadata(publicationSchema, metadata).data?.openchamber.leadPublished;

type Entry = { info: Message; parts: Part[] };
const boundaries = new WeakSet<Message>();
const replyBoundaries = new WeakMap<Entry, Entry>();
type Blocks = (text: string) => string;
type Publication = boolean | string;
const publications = new WeakMap<Entry, { marker: Publication; blocks?: Blocks; entries: Entry[] }>();
const projected = new WeakMap<Message, boolean>();
export const isLeadProjection = (info: Message) => projected.has(info);
export const isPublishedLeadAnswer = (info: Message) => projected.get(info) === true;
const directPages = new WeakMap<Entry, Entry>();
const pageOwners = new WeakSet<Message>();
export const keepsLeadPages = (info: Message) => projected.has(info) || pageOwners.has(info);

function directEntry(record: Entry): Entry {
  const cached = directPages.get(record);
  if (cached) return cached;
  const hasPage = record.parts.some((part) => part.type === 'tool' &&
    (renderedPage(part.tool, part.state) || scriptCards(part).some((card) => card.tool === 'openchamber_render')));
  const entry = hasPage ? { ...record, info: { ...record.info } } : record;
  if (hasPage) pageOwners.add(entry.info);
  directPages.set(record, entry);
  return entry;
}
export const isLeadBoundary = (info: Message) => boundaries.has(info);

function replyBoundary(record: Entry): Entry {
  const cached = replyBoundaries.get(record);
  if (cached) return cached;
  const entry = { info: { ...record.info }, parts: [] };
  boundaries.add(entry.info);
  replyBoundaries.set(record, entry);
  return entry;
}

export const mayHaveReplyBlock = (part: Part) => part.type === 'text' && (part.text.includes('openui') || /root[ \t]*=[ \t]*Stack[ \t]*\(/.test(part.text));

export const isLeadChatCard = (part: ToolPart) =>
  (part.tool === 'openchamber_render' || part.tool === 'openchamber_secret') && isShownInPlace(part.tool, part.state);

const inlineMarker = z.strictObject({ kind: z.literal('devin'), callId: z.string().regex(/^devin_[0-9a-f-]+$/) });
const publishAck = z.object({ schemaVersion: z.literal(1), action: z.literal('lead.publish'), ok: z.literal(true) });
const publishResult = publishAck.extend({ data: z.object({ pending: z.literal(true) }) });

const localDevin = (message: Message) => message.role === 'assistant' && message.providerID === 'devin'
  && /^local-[0-9a-f]{64}$/.test(message.modelID);

function publicationMarker(message: Message, published: ReturnType<typeof leadPublications>, next?: Message): Publication {
  const value = published?.[message.id];
  if (!value || message.role !== 'assistant' || message.finish !== 'stop' || message.time.completed === undefined
    || message.error || message.closedLocally) return false;
  if (value === true) return true;
  if (!localDevin(message) || message.retry) return false;
  if (next?.role === 'idle' && (next.outcome !== 'succeeded' || next.error)) return false;
  return inlineMarker.safeParse(value).data?.callId ?? false;
}

function confirmedPublish(part: ToolPart) {
  const { state } = part;
  if (part.tool !== 'openchamber' || part.executed || state.status !== 'completed' || state.attachments?.length
    || state.input.action !== 'lead.publish'
    || !parseMetadata(publishAck, state.metadata?.openchamber).success) return false;
  try {
    return publishResult.safeParse(JSON.parse(state.output)).success;
  } catch {
    return false;
  }
}

function answerStart({ info, parts }: Entry, marker: Publication): number {
  if (!marker) return -1;
  if (marker === true) return parts.some(part => part.type === 'tool') ? -1 : 0;
  let start = -1;
  let hasText = false;
  for (const [index, part] of parts.entries()) {
    if (part.messageID !== info.id || part.sessionID !== info.sessionID) return -1;
    if (part.type === 'tool') {
      if (start !== -1 || part.state.status !== 'completed') return -1;
      if (part.callID === marker) {
        if (!confirmedPublish(part)) return -1;
        start = index + 1;
      } else if (part.tool === 'openchamber' && part.state.input.action === 'lead.publish') return -1;
    } else if (start !== -1 && part.type === 'text') {
      if (part.time?.end === undefined) return -1;
      if (part.text.trim()) hasText = true;
    }
  }
  return hasText ? start : -1;
}

function publication(record: Entry, marker: Publication, blocks?: Blocks): Entry[] {
  const cached = publications.get(record);
  if (cached && cached.marker === marker && cached.blocks === blocks) return cached.entries;
  const start = answerStart(record, marker);
  const parts: Part[] = [];
  for (const [index, part] of record.parts.entries()) {
    if (part.type === 'tool' && isLeadChatCard(part)) parts.push(part);
    if (part.type === 'tool' && part.tool === 'execute') {
      parts.push(...scriptCards(part).filter(isLeadChatCard));
    }
    if (part.type !== 'text') continue;
    if (start !== -1 && index >= start) parts.push(part);
    else if (blocks && mayHaveReplyBlock(part)) {
      const text = blocks(part.text);
      if (text) parts.push({ ...part, text });
    }
  }
  if (!parts.length || record.info.role !== 'assistant') {
    publications.set(record, { marker, blocks, entries: [] });
    return [];
  }
  const info = { ...record.info };
  if (start === -1) {
    delete info.error;
    delete info.retry;
    delete info.closedLocally;
    delete info.snapshot;
    if (info.finish === 'error') delete info.finish;
  }
  projected.set(info, start !== -1);
  const boundary: Message = {
    id: `published:${info.id}`, role: 'synthetic', sessionID: info.sessionID, time: info.time, text: '',
  };
  boundaries.add(boundary);
  const entries = [{ info: boundary, parts: [] }, { info, parts }];
  publications.set(record, { marker, blocks, entries });
  return entries;
}

export function leadConversation(records: Entry[], published?: ReturnType<typeof leadPublications>, blocks?: Blocks, streamingId?: string | null) {
  const observe = createLeadRun();
  let background = false;
  let hasHuman = false;
  let context: Entry[] = [];
  const messages: Entry[] = [];
  let stream: { record: Entry; index: number; count: number; background: boolean; marker: Publication } | undefined;
  for (const [position, record] of records.entries()) {
    const message = record.info;
    const input = leadInput(message);
    background = observe(message, input);
    if (input === 'human') {
      if (message.role === 'user') messages.push(...context);
      context = [];
      messages.push(message.role === 'synthetic' && message.metadata?.[UI_BLOCK_ANSWER_METADATA_KEY] ? replyBoundary(record) : record);
      hasHuman = true;
    } else if (input === 'background') {
      context = [];
    } else if (message.role === 'compaction') {
      messages.push(record);
    } else if (message.role === 'assistant' || message.role === 'idle') {
      const index = messages.length;
      if (!hasHuman && localDevin(message)) background = true;
      const marker = background && publicationMarker(message, published, records[position + 1]?.info);
      if (!background) messages.push(directEntry(record));
      else if (message.role === 'assistant') messages.push(...publication(record, marker, blocks));
      if (message.role === 'assistant' && message.id === streamingId) {
        stream = { record, index, count: messages.length - index, background, marker };
      }
    } else if (message.role === 'synthetic' && readContextPart({ type: 'text', metadata: message.metadata })) {
      context.push(record);
    }
  }
  return { messages, hasHuman, background, stream };
}

export function withLeadStream(base: ReturnType<typeof leadConversation>, parts: Part[], blocks?: Blocks) {
  const slot = base.stream;
  if (!slot || (slot.record.parts === parts && !blocks)) return base;
  const record = { ...slot.record, parts };
  const entries = slot.background ? publication(record, slot.marker, blocks) : [directEntry(record)];
  if (!entries.length && !slot.count) return base;
  const messages = base.messages.slice();
  messages.splice(slot.index, slot.count, ...entries);
  return { ...base, messages, stream: { ...slot, record, count: entries.length } };
}
