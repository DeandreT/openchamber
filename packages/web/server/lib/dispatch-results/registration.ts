import { z } from 'zod';
import { askedSchema, type SentPrompt } from './asked.js';
import type { RemoteEntryOwner } from './remote-owner.js';
import { assignmentSchema } from './assignment.js';
import { DISPATCH_RESULT_SOURCE } from './message.js';
import { remoteEntryOwnerSchema } from './remote-owner.js';
import { REPORT_STATES, waitNoteSchema } from './report.js';
import { statusEntryFields } from './status-delivery.js';

export interface DispatchRegistration {
  parentSessionId: string;
  sessionId: string;
  dispatchedAt: number;
  devinAssignmentID?: string;
  afterIdleId?: string | null;
  remoteOwner?: RemoteEntryOwner;
  follow?: boolean;
  chosenByAuto?: true;
  prompt?: SentPrompt;
}

export type ParentMessage = Pick<DispatchRegistration, 'parentSessionId' | 'sessionId' | 'dispatchedAt' | 'remoteOwner'> & { prompt: SentPrompt };

export const FILE_VERSION = 1;
export const MAX_ENTRIES = 200;
export const sessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{4,128}$/);
export const messageIdSchema = z.string().regex(/^msg_[A-Za-z0-9]{8,64}$/);
export const timeSchema = z.number().finite().nonnegative();
export const afterIdleSchema = z.string().min(1).nullable();

export const entrySchema = z.object({
  id: z.string().min(1),
  parentSessionId: sessionIdSchema,
  sessionId: sessionIdSchema,
  dispatchedAt: timeSchema,
  devinAssignmentID: messageIdSchema.optional(),
  afterIdleId: afterIdleSchema.optional(),
  messageId: messageIdSchema.optional(),
  reportId: messageIdSchema.optional(),
  follow: z.literal(true).optional(),
  awaitingTurn: z.literal(true).optional(),
  targetIdleId: z.string().min(1).optional(),
  held: z.object({ since: timeSchema, bodies: z.array(z.string()).min(1), asked: z.literal(true).optional() }).optional(),
  watching: z.literal(true).optional(),
  remoteOwner: remoteEntryOwnerSchema.optional(),
  closing: z.literal(true).optional(),
  lastMessage: z.literal(true).optional(),
  chosenByAuto: z.literal(true).optional(),
  outgoing: z.object({
    text: z.string(), description: z.string(),
    metadata: z.object({
      source: z.literal(DISPATCH_RESULT_SOURCE), sessionID: z.string(), assignment: assignmentSchema.optional(),
      state: z.enum(['completed', 'error', 'cancelled']), status: z.enum(REPORT_STATES).optional(),
      title: z.string().optional(), wakesLead: z.literal(true).optional(), wait: waitNoteSchema.optional(),
    }),
  }).optional(),
  ...statusEntryFields,
});

export const storedFileSchema = z.object({ entries: z.array(z.unknown()) });
export const completeSnapshot = z.strictObject({
  version: z.literal(FILE_VERSION),
  entries: z.array(entrySchema.extend({ asked: askedSchema.optional() }).strict()).max(MAX_ENTRIES),
}).refine(({ entries }) => new Set(entries.map(row => row.id)).size === entries.length);
