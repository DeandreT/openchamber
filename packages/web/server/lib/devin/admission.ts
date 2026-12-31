import { z } from 'zod';
import { devinModelID, workerBinding } from './display.js';
import { DevinFailure } from './context.js';
import type { createDevinPicker, DevinHost } from './picker.js';

const intent = workerBinding.pick({ version: true, sessionID: true, messageID: true, agent: true, modelID: true, revision: true });
const assignment = workerBinding.extend({ poolID: z.string().nullable() });
const metadata = z.object({ openchamberDevin: intent.optional() });
const batch = z.object({
  agent: z.string(), modelID: devinModelID, revision: z.string(), users: z.array(z.string()), assignmentID: z.string().nullable(),
});
type Host = Pick<DevinHost, 'storage' | 'session'>;
type Prompt = { sessionID: string; messageID: string; metadata?: object | undefined };

function changed(): never { throw new DevinFailure('The submitted Devin selection changed. Choose the model again.'); }

export function guardPrompt(host: Host, picker: Pick<ReturnType<typeof createDevinPicker>, 'selected'>, signal: AbortSignal) {
  return async (event: Prompt) => {
    const { sessionID, messageID } = event;
    const requested = metadata.parse(event.metadata ?? {}).openchamberDevin;
    const session = await host.session(sessionID);
    const saved = await host.storage.get(`devin-worker/${sessionID}`);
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
  return pending;
}

export async function settleBatch(storage: DevinHost['storage'], revision: string, turn: Parameters<typeof verifyBatch>[2], restricted = false) {
  const pending = await verifyBatch(storage, revision, turn);
  if (restricted) {
    const key = `devin-private/${turn.sessionID}`;
    const previous = z.array(z.string()).optional().parse(await storage.get(key));
    await storage.set(key, [...new Set([...(previous ?? []), ...pending])]);
  }
  const key = `devin-held/${turn.sessionID}`;
  const held = z.array(z.string()).parse(await storage.get(key));
  await storage.set(key, held.filter(id => !pending.has(id)));
}
