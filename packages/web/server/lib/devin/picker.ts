import { createHash } from 'node:crypto';
import type { Plugin } from '@opencode/plugin';
import type { z } from 'zod';
import type { DisplayChoice, pickerRPC } from './display.js';
import { matchesDevinDirectory, type LocalDevinCatalog, type LocalDevinChoice } from './catalog/index.js';
import { compatibleCheckpoint, confirmationID, hasConfirmation, journalOwner } from './journal.js';
import { queueResult } from './admission.js';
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
  async function selection(sessionID: string, signal: AbortSignal, messageID?: string, pin?: Pin) {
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
      if (!messageID) compatibleCheckpoint(checkpoint, owner, binding, pin ? host.activePrompt?.(sessionID) : undefined);
      return { selected, owner, verified: !!messageID && hasConfirmation(checkpoint, owner, binding, messageID) };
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
