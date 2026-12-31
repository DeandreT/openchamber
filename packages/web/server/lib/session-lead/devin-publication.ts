import { z } from 'zod';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';
import type { LeadActionDependencies } from './actions.js';
import { readLead } from './metadata.js';
import { devinModelID } from '../devin/display.js';

export const publishInstruction = 'Write the final answer now, without further tools.';
const prefix = 'devin:';
const directCall = z.string().regex(/^devin_[0-9a-f-]+$/);
const anchorSchema = z.tuple([z.string().min(1), directCall]);

export function devinAnchor(messageId: string, callId?: string) {
  return directCall.safeParse(callId).success ? prefix + JSON.stringify([messageId, callId]) : messageId;
}

export function readDevinAnchor(anchor: string) {
  if (!anchor.startsWith(prefix)) return;
  const [messageId, callId] = anchorSchema.parse(JSON.parse(anchor.slice(prefix.length)));
  return { messageId, callId };
}

const action = z.literal('lead.publish');
const success = { schemaVersion: z.literal(1), action, ok: z.literal(true) };
const result = z.strictObject({ ...success, data: z.strictObject({ pending: z.literal(true), instruction: z.literal(publishInstruction) }) });
const publish = z.object({
  name: z.literal('openchamber'), executed: z.literal(false).optional(),
  time: z.object({ completed: z.number().positive() }),
  state: z.object({
    status: z.literal('completed'), input: z.object({ action }),
    metadata: z.object({ openchamber: z.object(success) }),
    content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  }),
});
const assistant = z.object({
  type: z.literal('assistant'), model: z.object({ providerID: z.literal('devin'), id: devinModelID }),
  finish: z.literal('stop'), rawFinish: z.literal('openchamber-devin:end_turn'), error: z.undefined(), retry: z.undefined(),
  time: z.object({ completed: z.number().positive() }),
  content: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('reasoning') }),
    z.looseObject({ type: z.literal('tool'), id: z.string(), name: z.string(), state: z.looseObject({
      status: z.literal('completed'), input: z.record(z.string(), z.unknown()),
    }) }),
  ])),
});

export function matchesDevinPublication(message: { id: string; type: string } | undefined, callId: string) {
  const row = assistant.safeParse(message).data;
  if (!row || !directCall.safeParse(callId).success) return false;
  let published = false;
  let answer = false;
  for (const part of row.content) {
    if (part.type === 'text' && published && part.text.trim()) answer = true;
    if (part.type !== 'tool') continue;
    if (published) return false;
    if (part.id !== callId) {
      if (part.name === 'openchamber' && part.state.input.action === 'lead.publish') return false;
      continue;
    }
    const tool = publish.safeParse(part).data;
    if (!tool) return false;
    try {
      published = result.safeParse(JSON.parse(tool.state.content[0].text)).success;
    } catch {
      return false;
    }
    if (!published) return false;
  }
  return answer;
}

interface Publication {
  owner: string;
  mark: number;
  assistantID: string;
  callId: string;
  idleID: string;
  inputID: string | null;
}

export interface DevinPublications {
  isManagedOpenCode: () => boolean;
  confirmPublication?: (publication: Publication) => Promise<void>;
}

const markers = z.object({ openchamber: z.object({ leadPublished: z.record(z.string(), z.unknown()) }) });
const marker = z.strictObject({ kind: z.literal('devin'), callId: directCall });

export async function commitDevinPublication(proof: Publication, directory: string, client: SessionClient,
  update: LeadActionDependencies['updateMetadata'], options: DevinPublications, signal: AbortSignal) {
  const { owner, mark, assistantID, callId } = proof;
  const matches = (metadata: SessionMetadata | undefined) => marker.safeParse(markers.safeParse(metadata).data?.openchamber.leadPublished[assistantID]).data?.callId === callId;
  if (!options.isManagedOpenCode()) throw new Error('Managed publication unavailable');
  signal.throwIfAborted();
  let currentLead = false;
  await update(owner, current => {
    currentLead = readLead(current)?.at === mark;
    if (!currentLead || matches(current)) return null;
    return { openchamber: { leadPublished: { [assistantID]: { kind: 'devin', callId } } } };
  }, directory);
  if (!currentLead || signal.aborted) return;
  const session = await client.session.get({ sessionID: owner }, { signal });
  if (session.id !== owner || !matches(session.metadata) || readLead(session.metadata)?.at !== mark) {
    throw new Error('Could not verify the saved Lead publication');
  }
  if (signal.aborted) return;
  if (proof.inputID?.endsWith('_ocw1') && !options.confirmPublication) {
    throw new Error('Managed Watch confirmation unavailable');
  }
  await options.confirmPublication?.(proof);
}
