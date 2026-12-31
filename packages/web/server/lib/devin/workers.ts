import { createHash } from 'node:crypto';
import { resolveDevinWorkers, type DevinRequest } from '@openchamber/sdk/devin';
import { z } from 'zod';
import { sessionParentId } from '../session-lineage.js';
import { assertSquadExecution } from '../pools/execution-policy.js';
import type { LocalDevinCatalog } from './catalog/index.js';
import { devinModelID, pickerRPC, workerBinding, type DevinWorkerBinding } from './display.js';
import { matchesDevinModel, DevinFailure } from './model.js';
import type { DevinHost } from './picker.js';

type Session = Awaited<ReturnType<DevinHost['session']>>;
type Resolve = z.output<typeof pickerRPC.methods.resolveWorkers.input>;
type Context = { signal: AbortSignal };
const link = z.object({
  kind: z.string().optional(), parentID: z.string().optional(), remoteOwner: z.never().optional(), parentKind: z.never().optional(),
  devinWorker: z.boolean().optional(), poolId: z.string().min(1).optional(), poolFence: z.string().min(1).optional(),
});
const pinSchema = workerBinding.extend({ poolID: z.string().nullable() });
const key = (sessionID: string) => `devin-worker/${sessionID}`;
function unavailable(): never { throw new DevinFailure('The Devin worker assignment is unavailable.'); }
function selector(value: string): DevinRequest {
  if (!value.startsWith('devin/')) return { text: value };
  return { providerID: 'devin', modelID: devinModelID.parse(value.slice(6)) };
}

export function createDevinWorkers(catalog: LocalDevinCatalog, host: DevinHost, offered: (signal: AbortSignal) => Promise<Map<string, string>>) {
  const { revision, scope } = catalog;
  const writing = new Set<string>();
  const labels = new Map(catalog.choices.map(choice => [choice.route.modelID, choice.label]));
  const active = (signal: AbortSignal) => {
    if (signal.aborted || !host.active()) unavailable();
  };
  async function read(sessionID: string, signal: AbortSignal) {
    const session = await host.session(sessionID);
    active(signal);
    if (session.id !== sessionID || session.projectID !== host.projectID || session.location.directory !== host.directory || !session.agent) unavailable();
    return session;
  }
  async function lineage(ownerID: string, agent: string, signal: AbortSignal) {
    const chain = new Map<string, string>();
    let id: string | null = ownerID;
    let child = agent;
    while (id) {
      if (chain.has(id) || chain.size >= 32) unavailable();
      const parent = await read(id, signal);
      const metadata = link.parse(parent.metadata?.openchamber ?? {});
      if (!parent.agent || metadata.poolId) unavailable();
      await host.check({ sessionID: id, agent: parent.agent, action: 'provider.use', resources: ['devin'] });
      await host.check({ sessionID: id, agent: parent.agent, action: 'subagent', resources: [child] });
      chain.set(id, parent.agent);
      child = parent.agent;
      id = sessionParentId(parent);
      if ((metadata.kind === 'operator-child' || metadata.kind === 'workflow-agent') && (!id || metadata.parentID !== id)) unavailable();
    }
    active(signal);
    return [...chain];
  }
  function fingerprint(owners: string[][], agent: string, workerID: string, modelID: string) {
    const choice = catalog.choices.find(item => item.route.modelID === modelID);
    if (!choice || choice.route.providerID !== 'devin' || choice.route.variant !== undefined) unavailable();
    return createHash('sha256').update(JSON.stringify([scope, revision, host.workspaceID, host.projectID, owners, agent, workerID, choice.route, choice.config])).digest('hex');
  }
  async function resolveWorkers(input: Resolve, { signal }: Context) {
    try {
      const enabled = await offered(signal);
      const owners = new Map<string, string[][]>();
      for (const { agent } of input.workers) {
        if (!owners.has(agent)) owners.set(agent, await lineage(input.ownerID, agent, signal));
      }
      const workers = input.workers.map(({ id, role, override }) => override ? { id, role, override: selector(override) } : { id, role });
      const roles = Object.fromEntries(Object.entries(input.roles ?? {}).map(([role, value]) => [role, selector(value)]));
      const choices = catalog.choices.filter(row => enabled.get(row.route.modelID) === row.label);
      if (!choices.length) unavailable();
      const result = resolveDevinWorkers({ ...catalog, choices }, workers, selector(input.inherited), roles, (_, { route }) =>
        enabled.has(route.modelID) && enabled.get(route.modelID) === labels.get(route.modelID));
      if (!result.ok) {
        const alternatives = result.alternatives.slice(0, 8).map(({ route, name }) => ({ modelID: route.modelID, label: name }));
        return { version: 1 as const, ok: false as const, reason: result.reason, alternatives };
      }
      return { version: 1 as const, ok: true as const, workers: result.workers.map(({ id, binding }, index) => {
        const agent = input.workers[index]?.agent;
        const chain = agent && owners.get(agent);
        const modelID = binding.route.modelID;
        const label = labels.get(modelID);
        if (!agent || !chain || !label) unavailable();
        return { id, modelID, revision, label, bindingID: fingerprint(chain, agent, id, modelID) };
      }) };
    } catch { return { version: 1 as const, ok: false as const, reason: 'denied', alternatives: [] }; }
  }
  function child(session: Session, pin: DevinWorkerBinding) {
    const metadata = link.parse(session.metadata?.openchamber);
    if (!metadata.devinWorker || session.parentID || metadata.parentID !== pin.ownerID || session.id !== pin.sessionID
      || session.agent !== pin.agent || !matchesDevinModel(catalog, session.model, pin.modelID) || pin.revision !== revision
      || metadata.poolFence !== pin.fence || (metadata.poolId ? !pin.fence || metadata.kind !== 'workflow-agent'
        : pin.fence || metadata.kind !== 'operator-child')) unavailable();
    return metadata.poolId ?? null;
  }
  async function validate(pin: DevinWorkerBinding, signal: AbortSignal) {
    const poolID = child(await read(pin.sessionID, signal), pin);
    const owners = await lineage(pin.ownerID, pin.agent, signal);
    if (owners.some(([id]) => id === pin.sessionID) || fingerprint(owners, pin.agent, pin.workerID, pin.modelID) !== pin.bindingID) unavailable();
    await host.check({ sessionID: pin.sessionID, agent: pin.agent, action: 'provider.use', resources: ['devin'] });
    if (child(await read(pin.sessionID, signal), pin) !== poolID) unavailable();
    return poolID;
  }
  async function bindWorker(input: DevinWorkerBinding, { signal }: Context) {
    const { sessionID, modelID, fence } = input;
    if (writing.has(sessionID)) unavailable();
    writing.add(sessionID);
    try {
      const enabled = await offered(signal);
      if (!enabled.has(modelID) || enabled.get(modelID) !== labels.get(modelID)) unavailable();
      const poolID = await validate(input, signal);
      const saved = await host.storage.get(key(sessionID));
      if (saved !== undefined) {
        const prior = pinSchema.parse(saved);
        if (prior.sessionID !== sessionID || prior.ownerID !== input.ownerID || prior.modelID !== modelID || prior.agent !== input.agent
          || prior.revision !== revision || prior.poolID !== poolID || (prior.messageID === input.messageID && prior.bindingID !== input.bindingID)) unavailable();
      }
      active(signal);
      const { fence: _, ...pin } = input;
      await host.storage.set(key(sessionID), fence ? { ...pin, poolID, fence } : { ...pin, poolID });
      active(signal);
      return { version: 1 as const, bound: true as const };
    } catch { return unavailable(); } finally { writing.delete(sessionID); }
  }
  async function identity(session: Session, signal: AbortSignal, userIDs?: readonly string[]) {
    const saved = await host.storage.get(key(session.id));
    active(signal);
    const base = [host.workspaceID, host.projectID, session.parentID];
    if (saved === undefined) {
      const metadata = z.object({ kind: z.string().optional(), devinWorker: z.boolean().optional(), poolId: z.string().optional() }).parse(session.metadata?.openchamber ?? {});
      if (session.parentID || metadata.devinWorker || metadata.kind === 'operator-child' || metadata.poolId) unavailable();
      return JSON.stringify(base);
    }
    const pin = pinSchema.parse(saved);
    if (writing.has(session.id) || child(session, pin) !== pin.poolID || (userIDs && !userIDs.includes(pin.messageID))
      || await validate(pin, signal) !== pin.poolID) unavailable();
    if (userIDs && pin.poolID && pin.fence) {
      (host.squadPolicy ?? assertSquadExecution)({ poolId: pin.poolID, poolFence: pin.fence, sessionID: session.id,
        model: `devin/${pin.modelID}`, agent: pin.agent, messageID: pin.messageID, bindingID: pin.bindingID, revision });
    }
    return JSON.stringify([...base, pin.ownerID, pin.poolID]);
  }
  return { resolveWorkers, bindWorker, identity };
}
