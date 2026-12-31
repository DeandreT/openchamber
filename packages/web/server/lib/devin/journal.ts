import { createHash } from 'node:crypto';
import type { Plugin } from '@opencode/plugin';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { confirmDevinSelection, type DevinBinding, type DevinScope } from '@openchamber/sdk/devin';
import { DevinFailure, type DevinContext } from './context.js';

const id = z.string().min(1);
const emptyReply = createHash('sha256').digest('hex');

type Storage = Pick<Plugin.Context['storage'], 'get' | 'set'>;

export class StoppedInputs {
  private readonly writes = new Map<string, Promise<void>>();
  private readonly storage: Storage;

  constructor(storage: Storage) { this.storage = storage; }

  async load(sessionID: string) {
    await this.writes.get(sessionID);
    return this.read(sessionID);
  }

  private async read(sessionID: string) {
    const saved = await this.storage.get(`devin-stopped/${sessionID}`);
    return new Set(saved === undefined ? [] : z.array(id).parse(saved));
  }

  stop(turn: DevinContext & { sessionID: string }) {
    const { sessionID, users, boundary } = turn;
    const write = this.load(sessionID).then(async stopped => {
      for (const user of users) if (user.index >= boundary) stopped.add(user.id);
      await this.storage.set(`devin-stopped/${sessionID}`, [...stopped]);
    });
    this.writes.set(sessionID, write);
    void write.then(() => {
      if (this.writes.get(sessionID) === write) this.writes.delete(sessionID);
    }, () => undefined);
    return write;
  }

  async drain() { await Promise.all(this.writes.values()); }
}

const refused = z.array(z.tuple([id, id]));
type Attempt = DevinContext & { sessionID: string; modelID: string; agent: string };

export async function refusedInputs(storage: Storage, turn: Attempt, revision: string, save: boolean) {
  const key = `devin-refused/${turn.sessionID}`;
  const saved = await storage.get(key);
  const entries = new Map(saved === undefined ? [] : refused.parse(saved));
  const attempt = createHash('sha256').update(JSON.stringify([turn.modelID, revision, turn.messageID, turn.users.at(-1)?.hash])).digest('hex');
  if (save) {
    for (const user of turn.users) {
      if (user.index >= turn.boundary && !entries.has(user.id)) entries.set(user.id, attempt);
    }
    await storage.set(key, [...entries]);
  }
  return [...entries].filter(([, owner]) => owner !== attempt).map(([messageID]) => messageID);
}

const selector = z.strictObject({ id, category: id.nullable(), value: id, label: id });

export function saveSelectors(options: readonly SessionConfigOption[]) {
  return options.map(field => {
    if (field.type !== 'select') throw new DevinFailure('Unsupported Devin configuration.');
    const choices = field.options.flatMap(item => 'group' in item ? item.options : [item]);
    const selected = choices.find(item => item.value === field.currentValue);
    if (!selected) throw new DevinFailure('Missing Devin configuration readback.');
    return selector.parse({ id: field.id, category: field.category ?? null, value: selected.value, label: selected.name });
  });
}

export function journalOwner(directory: string, sessionID: string, identity: string, agent: string, scope: DevinScope) {
  return createHash('sha256').update(JSON.stringify([directory, sessionID, identity, agent, scope])).digest('hex');
}

export function confirmationID(owner: string, revision: string, modelID: string, messageID: string) {
  return createHash('sha256').update(JSON.stringify([owner, revision, modelID, messageID])).digest('hex');
}

export const checkpoint = z.strictObject({
  confirmations: z.array(z.string().regex(/^[a-f0-9]{64}$/)).default([]),
  selectors: z.array(selector).min(2).nullable(),
  owner: id, acp: id, messageID: z.string(), calls: z.array(id), history: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
  status: z.enum(['prepared', 'pending', 'complete', 'empty', 'refusal', 'cancelled']), reply: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  route: z.strictObject({ providerID: z.literal('devin'), modelID: id }), revision: id,
  config: z.strictObject({ modelID: id, effortID: id.nullable(), options: z.record(id, id) }),
});

export function saveBinding({ route, revision, config }: DevinBinding) {
  return {
    route: { providerID: route.providerID, modelID: route.modelID }, revision,
    config: { modelID: config.modelID, options: { ...config.options }, effortID: config.effortID ?? null },
  };
}

type StoredValue = Awaited<ReturnType<Plugin.Context['storage']['get']>>;

function matchesBinding(prior: z.output<typeof checkpoint>, selection: DevinBinding) {
  const { effortID, modelID, options } = prior.config;
  const config = effortID === null ? { modelID, options } : { modelID, options, effortID };
  return confirmDevinSelection(selection, { scope: selection.scope, route: prior.route, revision: prior.revision, config }).ok;
}

export function hasConfirmation(saved: StoredValue, owner: string, selection: DevinBinding, messageID: string) {
  if (saved === undefined) return false;
  const prior = checkpoint.parse(saved);
  return prior.owner === owner && prior.status !== 'prepared' && prior.selectors !== null && matchesBinding(prior, selection)
    && prior.confirmations.includes(confirmationID(owner, selection.revision, selection.route.modelID, messageID));
}

export function compatibleCheckpoint(saved: StoredValue, owner: string, selection: DevinBinding, activeMessageID?: string) {
  if (saved === undefined) return;
  const result = checkpoint.safeParse(saved);
  if (!result.success || result.data.owner !== owner || (result.data.status === 'pending' && (!activeMessageID || result.data.messageID !== activeMessageID))) {
    throw new DevinFailure('Devin cannot safely resume this session. Check the last request before starting a new session.');
  }
  const prior = result.data;
  if ((prior.status === 'prepared') !== (prior.selectors === null)) {
    throw new DevinFailure('Missing Devin configuration evidence. Start a new session.');
  }
  if (!matchesBinding(prior, selection)) {
    throw new DevinFailure('The saved Devin model or catalog changed. Start a new session.');
  }
  return prior;
}

export function readCheckpoint(saved: StoredValue, owner: string, selection: DevinBinding, turn: DevinContext) {
  const prior = compatibleCheckpoint(saved, owner, selection);
  if (!prior) return;
  const consumed = prior.history.length;
  const last = turn.users.find(user => user.index === consumed - 1);
  const replayed = turn.replies.get(consumed);
  if ((prior.status === 'empty' || prior.status === 'refusal') && (prior.reply === null || prior.calls.length
    || (prior.status === 'empty' && prior.reply !== emptyReply) || (replayed !== undefined && replayed !== prior.reply))) {
    throw new DevinFailure('Devin history changed. Start a new session.');
  }
  if (prior.status === 'prepared' ? consumed !== 0 || prior.messageID !== ''
    : last?.id !== prior.messageID || prior.history.some((hash, i) => hash !== turn.history[i])
      || (prior.status === 'complete' && turn.messageID !== prior.messageID && replayed !== prior.reply)) {
    throw new DevinFailure('Devin history changed. Start a new session.');
  }
  return prior;
}
