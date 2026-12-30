import { createHash } from 'node:crypto';
import type { LanguageModelV3Prompt } from '@ai-sdk/provider';
import { z } from 'zod';

export class DevinFailure extends Error {}

const textContent = z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1);
const contextMessages = z.array(z.object({ role: z.enum(['system', 'assistant', 'user', 'tool']), id: z.string().optional(), content: z.unknown() }));
const origin = /^\[From session [^\s\]]+ — respond normally here, do not reply back unless asked\]$/u;
const lastStep = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next.";

function digest(value: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function devinInputs(context: readonly unknown[]) {
  const messages = contextMessages.parse(context);
  const history: string[] = [];
  const users: { id: string; index: number; hash: string }[] = [];
  const replies = new Map<number, string>();
  const ids = new Set<string>();
  let boundary = 0;
  let step = false;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') continue;
    if (message.role !== 'user') {
      const parts = textContent.safeParse(message.content);
      if (index === messages.length - 1 && message.role === 'assistant' && !message.id && parts.success
        && parts.data.length === 1 && parts.data[0]?.text === lastStep) {
        step = true;
        continue;
      }
      if (message.role === 'assistant') {
        const reply = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(message.content);
        const text = reply.filter(part => part.type === 'text').map(part => part.text).join('');
        replies.set(history.length, createHash('sha256').update(text).digest('hex'));
      }
      history.push(digest([message.role, message.id, message.content]));
      boundary = history.length;
      continue;
    }
    const parts = textContent.safeParse(message.content);
    if (!parts.success) throw new DevinFailure('Devin needs a text message with a stable ID.');
    const hash = digest(parts.data);
    if (!message.id) {
      const next = messages[index + 1];
      if (parts.data.length !== 1 || !origin.test(parts.data[0]?.text ?? '') || next?.role !== 'user' || !next.id) {
        throw new DevinFailure('Missing Devin user message ID.');
      }
    } else {
      if (ids.has(message.id)) throw new DevinFailure('Duplicate Devin user message.');
      ids.add(message.id);
      users.push({ id: message.id, index: history.length, hash });
    }
    history.push(digest([message.id, hash]));
  }
  const messageID = users.at(-1)?.id;
  if (!messageID) throw new DevinFailure('Missing Devin user message.');
  return { messageID, history, replies, users, boundary, step };
}

export type DevinContext = ReturnType<typeof devinInputs>;

export function freshPrompt(prompt: LanguageModelV3Prompt, turn: DevinContext, consumed: number, stopped: ReadonlySet<string>) {
  if (stopped.has(turn.messageID)) throw new DevinFailure('This Devin input was stopped. Send a new message.');
  const omit = new Set<number>();
  const fresh = turn.users.find(user => user.index >= (consumed || turn.boundary) && !stopped.has(user.id));
  if (!fresh || fresh.index < turn.boundary) throw new DevinFailure('Devin history changed. Start a new session.');
  const instructions = new Set<number>();
  let split = -1;
  let cursor = 0;
  for (const [index, message] of prompt.entries()) {
    if (message.role === 'assistant' && turn.step && index === prompt.length - 1 && message.content.length === 1
      && message.content[0]?.type === 'text' && message.content[0].text === lastStep) {
      instructions.add(index);
      continue;
    }
    if (message.role !== 'user') continue;
    const parts = textContent.parse(message.content);
    const user = turn.users[cursor];
    if (user && user.hash === digest(parts)) {
      if (stopped.has(user.id)) omit.add(index);
      if (user === fresh) split = index;
      cursor++;
      continue;
    }
    const text = parts[0]?.text ?? '';
    if (parts.length === 1 && origin.test(text) && user && (user.index < consumed || stopped.has(user.id))) {
      omit.add(index);
      continue;
    }
    if (parts.length !== 1 || !(origin.test(text) || (text.startsWith('<system-update>\n') && text.endsWith('\n</system-update>')))) {
      throw new DevinFailure('The Devin prompt changed. Start a new session.');
    }
    instructions.add(index);
  }
  if (cursor !== turn.users.length || split < 0) throw new DevinFailure('Missing Devin input.');
  return { split, instructions, omit };
}
