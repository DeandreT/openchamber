import { z } from 'zod';
import { requireDeferredModel } from '../openchamber-sessions/deferred-selection.js';
import type { JsonValue } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';

export interface QueueModel {
  id: string | undefined;
  providerID: string | undefined;
  variant?: string;
}

export interface QueueSendConfig {
  providerID?: string;
  modelID?: string;
  agent?: string;
  variant?: string;
  keepSessionModel?: boolean;
  keepSessionAgent?: boolean;
  devinRevision?: string;
}

const asNonEmptyString = z.unknown().transform((value) => isString(value) && value.trim() ? value.trim() : '').parse;

const sendConfigSchema = z.unknown().transform((value): QueueSendConfig | null => {
  if (!isRecord(value)) return null;
  const providerID = asNonEmptyString(value.providerID);
  const modelID = asNonEmptyString(value.modelID);
  if (!providerID || !modelID) return null;
  const sendConfig: QueueSendConfig = { providerID, modelID };
  if (providerID === 'devin' && isString(value.devinRevision)) sendConfig.devinRevision = value.devinRevision;
  const agent = asNonEmptyString(value.agent);
  if (agent) sendConfig.agent = agent;
  const variant = asNonEmptyString(value.variant);
  if (variant) sendConfig.variant = variant;
  if (value.keepSessionModel === true) sendConfig.keepSessionModel = true;
  if (value.keepSessionAgent === true) sendConfig.keepSessionAgent = true;
  return sendConfig;
});

export const parseSendConfig = sendConfigSchema.parse;

export function requireQueueProvider(providerID: string | undefined) {
  if (providerID === 'devin') throw new TypeError('Devin messages require a direct, verified submission.');
}

const route = z.object({ model: z.object({ providerID: z.string().min(1), id: z.string().min(1) }) });

export function requireQueueReadback(session: JsonValue | undefined, expected?: QueueModel) {
  const { model } = route.parse(session);
  requireQueueProvider(model.providerID);
  if (expected && (model.providerID !== expected.providerID || model.id !== expected.id)) {
    throw new Error('The queued model selection changed.');
  }
}

type FetchSession = (path: string, options: { directory: string; method?: string; body?: object }) => Promise<JsonValue | undefined>;

export function queueDestination(fetchSession: FetchSession, sessionId: string, directory: string, guarded: boolean) {
  const route = `/api/session/${encodeURIComponent(sessionId)}`;
  const read = async (expected?: QueueModel) => {
    const session = await fetchSession(route, { directory });
    const current = requireDeferredModel(session, sessionId);
    if (expected) requireQueueReadback(session, expected);
    return current;
  };
  const select = async (model: QueueModel, switching: boolean, auto: boolean, files: boolean) => {
    requireQueueProvider(model.providerID);
    if (guarded && switching && auto) await read();
    if (switching) await fetchSession(`${route}/model`, { directory, method: 'POST', body: { model } });
    if (guarded) return read(switching ? model : undefined);
    if (!switching || files) {
      const current = await fetchSession(route, { directory });
      if (files) requireQueueReadback(current, switching ? model : undefined);
      else if (isRecord(current) && isRecord(current.model)) requireQueueProvider(asNonEmptyString(current.model.providerID));
    }
    return model;
  };
  const commitRevert = async (model: QueueModel) => {
    const session = await fetchSession(route, { directory });
    if (!isRecord(session)) throw new Error(`OpenCode returned no record for session ${sessionId}`);
    if (guarded) {
      requireDeferredModel(session, sessionId);
      requireQueueReadback(session, model);
    }
    if (session.revert) await fetchSession(`${route}/revert/commit`, { directory, method: 'POST' });
  };
  return { read, select, commitRevert };
}

export const switchesQueuedModel = (sendConfig: QueueSendConfig, routed: boolean, scheduled: boolean) => {
  if (routed) return true;
  if (sendConfig.keepSessionModel) return false;
  return !scheduled || Boolean(sendConfig.providerID && sendConfig.modelID);
};
