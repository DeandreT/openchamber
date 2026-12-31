import { z } from 'zod';
import { pickerRPC } from './display.js';

const absent = z.never().optional();
const direct = z.object({
  id: z.string().min(1), parentID: absent, revert: absent,
  time: z.object({ archived: absent }).optional(),
  location: z.object({ workspaceID: absent }).optional(),
  metadata: z.object({ openchamber: z.object({
    kind: absent, parentID: absent, parentKind: absent, remoteOwner: absent, poolId: absent, poolFence: absent,
    devinWorker: absent, poolModel: absent, goal: absent,
  }).optional() }).optional(),
});

type Candidate = { id: string; parentID?: string | undefined; revert?: object | undefined; metadata?: object | undefined };

export function directQueueSession(session: Candidate) {
  return direct.safeParse(session).success;
}

const plain = z.object({
  text: z.string().refine(value => !!value.trim() && !value.trimStart().startsWith('/')),
  files: z.array(z.never()).optional(), agents: z.array(z.never()).optional(), skills: z.array(z.never()).optional(),
});
const stamp = z.strictObject({ openchamberDevinQueue: z.literal(true), openchamberDevin: pickerRPC.methods.queueOutcome.input });
const queued = plain.extend({
  id: z.string().regex(/^msg_[A-Za-z0-9_-]+$/u), delivery: z.literal('queue'), resume: z.literal(true).optional(),
  metadata: stamp,
});

type Prompt = z.input<typeof queued>;
type Prepared = { delivery: string; prompt: z.input<typeof plain>; metadata?: object };
export function checkQueuePrompt(session: Candidate, input: Prompt, event: Prepared) {
  const original = queued.parse(input);
  const metadata = stamp.parse(event.metadata);
  if (JSON.stringify(metadata) !== JSON.stringify(original.metadata)) throw new Error('The queued Devin selection changed.');
  if (!directQueueSession(session) || original.id !== original.metadata.openchamberDevin.messageID || event.delivery !== 'queue' ||
    plain.parse(event.prompt).text !== original.text) throw new Error('The queued Devin request changed.');
}
