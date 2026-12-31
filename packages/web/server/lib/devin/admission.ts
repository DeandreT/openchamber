import { z } from 'zod';
import { devinModelID, queueTerminal, workerBinding, type QueueTerminal } from './display.js';
import { settleLead, wakeBinding } from './wake-receipt.js';
import { DevinFailure } from './context.js';
import { directQueueSession } from './queue.js';
import type { createDevinPicker, DevinHost } from './picker.js';

const intent = workerBinding.pick({ version: true, sessionID: true, messageID: true, agent: true, modelID: true, revision: true });
const assignment = workerBinding.extend({ poolID: z.string().nullable() });
const metadata = z.object({ openchamberDevin: intent.optional() });
const batch = z.object({
  agent: z.string(), modelID: devinModelID, revision: z.string(), users: z.array(z.string()), assignmentID: z.string().nullable(), queued: z.boolean().optional(),
  leadMark: z.int().positive().optional(), wake: wakeBinding.optional(),
});
type Host = Pick<DevinHost, 'storage' | 'session'> & { workspaceID?: string | undefined };
type Prompt = { sessionID: string; messageID: string; metadata?: object | undefined };

function changed(): never { throw new DevinFailure('The submitted Devin selection changed. Choose the model again.'); }

export function guardPrompt(host: Host, picker: Pick<ReturnType<typeof createDevinPicker>, 'selected'>, signal: AbortSignal) {
  return async (event: Prompt) => {
    const { sessionID, messageID } = event;
    const requested = metadata.parse(event.metadata ?? {}).openchamberDevin;
    const queued = event.metadata && 'openchamberDevinQueue' in event.metadata;
    const session = await host.session(sessionID);
    const saved = await host.storage.get(`devin-worker/${sessionID}`);
    if (queued && (!requested || saved !== undefined || host.workspaceID !== undefined || !directQueueSession(session)
      || await host.storage.get(`devin-squad/${sessionID}`) !== undefined)) changed();
    if (!requested && saved === undefined && session.model?.providerID !== 'devin') return;
    const worker = saved === undefined ? undefined : assignment.parse(saved);
    const submitted = requested ?? worker;
    if (!submitted || submitted.sessionID !== sessionID || submitted.messageID !== messageID || submitted.agent !== session.agent
      || (worker && worker.messageID !== messageID) || session.model?.providerID !== 'devin' || session.model.id !== submitted.modelID) changed();
    const { selected, revision } = await picker.selected({ version: 1, sessionID }, { signal });
    if (selected.modelID !== submitted.modelID || revision !== submitted.revision) changed();
    Object.assign(event, { [Symbol.for('openchamber.devin.admitted')]: { version: 1, sessionID, messageID, agent: submitted.agent,
      modelID: selected.modelID, revision, assignmentID: worker?.messageID ?? null } });
  };
}

export async function verifyBatch(storage: DevinHost['storage'], revision: string, turn: {
  sessionID: string; modelID: string; agent: string; users: readonly { id: string }[];
}, exact = false) {
  const current = batch.parse(await storage.get(`devin-batch/${turn.sessionID}`));
  if (exact && current.users.length !== turn.users.length) changed();
  const worker = await storage.get(`devin-worker/${turn.sessionID}`);
  const assignmentID = worker === undefined ? null : assignment.parse(worker).messageID;
  const pending = new Set(current.users);
  const users = turn.users.slice(-current.users.length).map(user => user.id);
  if (current.modelID !== turn.modelID || current.agent !== turn.agent || current.revision !== revision || current.assignmentID !== assignmentID
    || !current.users.length || current.users.length !== users.length || current.users.some((id, i) => id !== users[i])) changed();
  if (current.queued && (current.users.length !== 1 || assignmentID !== null)) changed();
  const { wake, leadMark } = current;
  if (wake && (current.queued || leadMark || assignmentID !== null || users.length !== 1 || users[0] !== wake.batch)) changed();
  if (!wake && users.some(id => id.endsWith('_ocw1'))) changed();
  return { pending, queued: current.queued, wake, leadMark };
}

export const queueReceipt = z.strictObject({ confirmation: z.string().regex(/^[a-f0-9]{64}$/u), status: queueTerminal });
const receiptKey = (sessionID: string, messageID: string) => `devin-outcome/${sessionID}/${messageID}`;

export async function queueResult(storage: DevinHost['storage'], sessionID: string, messageID: string, confirmation: string, confirmed: boolean): Promise<QueueTerminal | 'stopped' | 'unknown'> {
  const result = queueReceipt.optional().parse(await storage.get(receiptKey(sessionID, messageID)));
  if (result) return confirmed && result.confirmation === confirmation ? result.status : 'unknown';
  for (const key of ['devin-cancelled', 'devin-stopped']) {
    const ids = z.array(z.string()).optional().parse(await storage.get(`${key}/${sessionID}`));
    if (ids?.includes(messageID)) return 'stopped';
  }
  return 'unknown';
}

export async function settleBatch(storage: DevinHost['storage'], revision: string, turn: Parameters<typeof verifyBatch>[2] & { messageID: string },
  result: { status: QueueTerminal | 'unknown'; confirmation: string; successful?: boolean }) {
  const { pending, queued, wake, leadMark } = await verifyBatch(storage, revision, turn);
  if ((queued || wake) && result.status === 'unknown') return;
  if (result.status === 'cancelled' || result.status === 'refusal') {
    const key = `devin-private/${turn.sessionID}`;
    const previous = z.array(z.string()).optional().parse(await storage.get(key));
    await storage.set(key, [...new Set([...(previous ?? []), ...pending])]);
  }
  const key = `devin-held/${turn.sessionID}`;
  const held = z.array(z.string()).parse(await storage.get(key));
  if ((queued || wake || leadMark) && (!pending.has(turn.messageID) || !held.includes(turn.messageID))) changed();
  if (wake && !result.successful) return;
  await storage.set(key, held.filter(id => !pending.has(id)));
  if (queued) await storage.set(receiptKey(turn.sessionID, turn.messageID), queueReceipt.parse({ status: result.status, confirmation: result.confirmation }));
  if ((wake || leadMark) && result.successful && result.status === 'complete') {
    await settleLead(storage, turn.sessionID, turn.messageID, result.confirmation, wake);
  }
}
