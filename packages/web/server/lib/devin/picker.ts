import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readLead } from '../session-lead/metadata.js';
import type { Plugin } from '@opencode/plugin';
import type { z } from 'zod';
import type { DisplayChoice, pickerRPC } from './display.js';
import { matchesDevinDirectory, type LocalDevinCatalog, type LocalDevinChoice } from './catalog/index.js';
import { compatibleCheckpoint, confirmationID, hasConfirmation, journalOwner } from './journal.js';
import { queueResult } from './admission.js';
import { originalLead, wakeResult } from './wake-receipt.js';
import { proveLeadHistory, type LeadHistorySource } from './lead-history.js';
import { leadFor } from './watch.js';
import { directQueueSession } from './queue.js';
import { matchesDevinModel } from './model.js';
import { createDevinWorkers } from './workers.js';

type Provider = Awaited<ReturnType<Plugin.Context['provider']['get']>>['data'];
type Model = Awaited<ReturnType<Plugin.Context['model']['list']>>['data'][number];
type Session = Awaited<ReturnType<Plugin.Context['session']['get']>>;
type Scoped<T> = Promise<{ location: { directory: string }; data: T }>;
export type DevinHost = {
  directory: string;
  active(): boolean;
  provider(): Scoped<Pick<Provider, 'id' | 'activation' | 'package'>>;
  models(): Scoped<Pick<Model, 'id' | 'providerID' | 'modelID' | 'enabled' | 'package' | 'name' | 'variants'>[]>;
  session(sessionID: string): Promise<Pick<Session, 'id' | 'agent' | 'location' | 'projectID' | 'parentID' | 'model' | 'metadata' | 'revert'>>;
  activePrompt?(sessionID: string): string | undefined;
  history?(sessionID: string): Promise<LeadHistorySource>;
  workspaceID: string | undefined;
  projectID: string;
  squadPolicy?: typeof import('../pools/execution-policy.js').assertSquadExecution;
  check: Plugin.Context['permission']['assert'];
  storage: Pick<Plugin.Context['storage'], 'get' | 'set'>;
};

function project({ route, label, family, context, output, cost }: LocalDevinChoice, revision: string): DisplayChoice {
  const row: DisplayChoice = { modelID: route.modelID, label };
  if (family) {
    const id = createHash('sha256').update(JSON.stringify([revision, family.id])).digest('hex');
    row.family = { id, label: family.label };
  }
  if (context !== undefined) row.context = context;
  if (output !== undefined) row.output = output;
  if (cost) row.cost = { input: cost.input, output: cost.output };
  if (cost?.cachedInput !== undefined && row.cost) row.cost.cachedInput = cost.cachedInput;
  if (cost?.sidekick && row.cost) {
    const { input, cachedInput, output } = cost.sidekick;
    row.cost.sidekick = { input, cachedInput, output };
  }
  return row;
}

function unavailable(): never { throw new Error('Devin metadata is unavailable.'); }

export function createDevinPicker(catalog: LocalDevinCatalog, host: DevinHost) {
  const workers = createDevinWorkers(catalog, host, offered);
  const { scope, revision } = catalog;
  const rows = catalog.choices.filter(({ route }) => route.providerID === 'devin' && route.variant === undefined);
  const projected = rows.map(row => project(row, revision));
  const active = (signal: AbortSignal) => {
    if (signal.aborted || !host.active() || !matchesDevinDirectory(host.directory, scope)) unavailable();
  };
  async function offered(signal: AbortSignal) {
    active(signal);
    const [models, provider] = await Promise.all([host.models(), host.provider()]);
    active(signal);
    if (provider.location.directory !== host.directory || models.location.directory !== host.directory
      || provider.data.id !== 'devin' || provider.data.activation !== 'enabled'
      || provider.data.package !== 'aisdk:openchamber-devin') unavailable();
    const enabled = new Map<string, string>();
    for (const model of models.data) {
      if (model.providerID !== 'devin' || !model.enabled || model.variants.length || model.package !== provider.data.package || model.id !== model.modelID) continue;
      if (enabled.has(model.id)) unavailable();
      enabled.set(model.id, model.name);
    }
    return enabled;
  }
  type Pin = z.output<typeof pickerRPC.methods.queueIntent.input>;
  async function selection(sessionID: string, signal: AbortSignal, messageID?: string, pin?: Pin, lead = false) {
    try {
      active(signal);
      const session = await host.session(sessionID);
      const { agent, model, parentID } = session;
      if (session.id !== sessionID || session.location.directory !== host.directory || session.projectID !== host.projectID || !agent) unavailable();
      const row = rows.find(({ route }) => route.modelID === model?.id);
      if (!row || !matchesDevinModel(catalog, model, row.route.modelID)) unavailable();
      await host.check({ sessionID, agent, action: 'provider.use', resources: ['devin'] });
      const saved = pin ? undefined : await host.storage.get(`devin-v1/${sessionID}`);
      const enabled = await offered(signal);
      if (enabled.get(row.route.modelID) !== row.label) unavailable();
      await host.check({ sessionID, agent, action: 'provider.use', resources: ['devin'] });
      const current = await host.session(sessionID);
      active(signal);
      if (current.id !== sessionID || current.location.directory !== host.directory || current.projectID !== host.projectID
        || current.agent !== agent || current.parentID !== parentID || !matchesDevinModel(catalog, current.model, row.route.modelID)) unavailable();
      const selected = { modelID: row.route.modelID, label: row.label };
      const identity = await workers.identity(current, signal);
      const owner = journalOwner(host.directory, sessionID, identity, agent, scope);
      const binding = { scope, revision, route: row.route, config: row.config };
      if (pin && (pin.revision !== revision || pin.agent !== agent || pin.modelID !== selected.modelID ||
        host.workspaceID !== undefined ||
        !directQueueSession(session) || !directQueueSession(current) || await host.storage.get(`devin-worker/${sessionID}`) !== undefined ||
        await host.storage.get(`devin-squad/${sessionID}`) !== undefined)) unavailable();
      const checkpoint = pin ? await host.storage.get(`devin-v1/${sessionID}`) : saved;
      active(signal);
      if (lead && (host.workspaceID !== undefined || !directQueueSession(session) || !directQueueSession(current))) unavailable();
      if (!messageID) compatibleCheckpoint(checkpoint, owner, binding, pin || lead ? host.activePrompt?.(sessionID) : undefined);
      return { selected, owner, current, checkpoint, verified: !!messageID && hasConfirmation(checkpoint, owner, binding, messageID) };
    } catch { return unavailable(); }
  }
  return {
    ...workers,
    async picker(_: z.output<typeof pickerRPC.methods.picker.input>, { signal }: { signal: AbortSignal }) {
      try {
        const enabled = await offered(signal);
        const choices = projected.filter(row => enabled.get(row.modelID) === row.label);
        return { version: 1 as const, revision, choices };
      } catch { return unavailable(); }
    },
    async selected({ sessionID }: z.output<typeof pickerRPC.methods.selected.input>, { signal }: { signal: AbortSignal }) {
      const { selected } = await selection(sessionID, signal);
      return { version: 1 as const, revision, selected };
    },
    async leadHistory({ sessionID, publicationIdleID }: z.output<typeof pickerRPC.methods.leadHistory.input>, { signal }: { signal: AbortSignal }) {
      try {
        const { current, checkpoint } = await selection(sessionID, signal, undefined, undefined, true);
        const mark = readLead(current.metadata)?.at;
        if (!mark || !host.history || host.activePrompt?.(sessionID)) unavailable();
        const snapshot = await host.history(sessionID);
        active(signal);
        const proof = proveLeadHistory(current, revision, checkpoint, snapshot, publicationIdleID);
        await host.check({ sessionID, agent: proof.pin.agent, action: 'provider.use', resources: ['devin'] });
        const latest = await host.session(sessionID);
        active(signal);
        if (host.activePrompt?.(sessionID) || proof.pin.mark !== mark || !isDeepStrictEqual(proof.pin, leadFor(latest, proof.pin.origin, revision))) unavailable();
        return proof;
      } catch { return unavailable(); }
    },
    async leadPin({ sessionID }: z.output<typeof pickerRPC.methods.leadPin.input>, { signal }: { signal: AbortSignal }) {
      try {
        const batch = await host.storage.get(`devin-batch/${sessionID}`);
        const { current, checkpoint } = await selection(sessionID, signal, undefined, undefined, true);
        return originalLead(current, batch, checkpoint, host.activePrompt?.(sessionID));
      } catch { return unavailable(); }
    },
    async wakeOutcome({ sessionID, origin, batch }: z.output<typeof pickerRPC.methods.wakeOutcome.input>, { signal }: { signal: AbortSignal }) {
      try {
        const { current, selected, owner, verified } = await selection(sessionID, signal, batch, undefined, true);
        const result = await wakeResult(host.storage, current, origin, batch, confirmationID(owner, revision, selected.modelID, batch), verified);
        active(signal);
        return result;
      } catch { return unavailable(); }
    },
    async queueIntent(pin: Pin, { signal }: { signal: AbortSignal }) {
      const { selected } = await selection(pin.sessionID, signal, undefined, pin);
      return { version: 1 as const, revision, selected };
    },
    async queueOutcome(pin: z.output<typeof pickerRPC.methods.queueOutcome.input>, { signal }: { signal: AbortSignal }) {
      const { sessionID, messageID, modelID } = pin;
      const { owner, verified } = await selection(sessionID, signal, messageID, pin);
      const status = await queueResult(host.storage, sessionID, messageID, confirmationID(owner, revision, modelID, messageID), verified);
      active(signal);
      return { version: 1 as const, messageID, status };
    },
    async confirmed({ sessionID, messageID }: z.output<typeof pickerRPC.methods.confirmed.input>, { signal }: { signal: AbortSignal }) {
      const { selected, verified } = await selection(sessionID, signal, messageID);
      return { version: 1 as const, confirmed: verified ? selected : null };
    },
  };
}
