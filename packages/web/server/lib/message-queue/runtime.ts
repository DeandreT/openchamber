import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { isRecord, isString } from '../shared/object-guards.js';
import { createHubSubscription } from '../event-stream/hub-subscription.js';
import type { GlobalMessageStreamHub } from '../event-stream/global-hub.js';
import type { createSessionKnowledgeRuntime } from '../session-knowledge/runtime.js';
import type { createRoutingRuntime } from '../routing/runtime.js';
import type { ScheduledTaskProvenance, createExistingSessionTasks } from '../scheduled-tasks/existing-session.js';
import type { ScheduledTaskInput, ScheduledTaskStatus } from '../projects/contracts.js';
import type { RoutingModelRef } from '../routing/contracts.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { assertPromptResponse } from '../opencode/prompt-response.js';
import { unwrapOpenCodeResponse } from '../opencode/response-envelope.js';
import { attachmentHint } from '../routing/runtime.js';
import { buildGoalIntroText, createSessionGoal } from '../session-goal/create.js';
import { toPromptFile, parseAttachment, toPublicAttachment, type PublicQueuedAttachment, type QueuedAttachment } from './attachments.js';
import { createQueuedSkills, parseQueuedSkills, parseSkillInstructions, type SkillInstruction } from './skills.js';
import { parseScheduledProvenance, scheduledPromptMetadata } from './scheduled-provenance.js';
import { resolveQueuedSlashCommand } from './slash-command.js';
import { parseSendConfig, requireQueueProvider, queueDestination, switchesQueuedModel, type QueueModel, type QueueSendConfig } from './send-config.js';
import { isClientKey } from './enqueue-cancels.js';
import { claimed, createDevinQueue, isDevin, isPinned, nativeQueueDirectory, publicPin, sameQueueDirectory, savedPin, type Pin, type DevinQueuePolicy } from './devin-queue.js';
import { createQueueEdits, receiptsSchema, type Receipts, type Change } from './queue-edits.js';
import { createPinnedDelivery } from './pinned-delivery.js';
import { createManualHolds } from './manual-holds.js';
import { createSendFailures, failureMessage } from './send-failures.js';
import { createDispatchTimers } from './dispatch-timers.js';
import { createScheduledSends } from './scheduled-sends.js';
import { dispatchQueuedCompact, parseQueuedCompact, publicQueuedCompactFields, restoredQueuedCompactState, UnconfirmedCompactError, type QueuedCompactFields, type QueuedCompactState } from './queued-compact.js';

const QUEUE_FILE_NAME = 'message-queue.json';
const QUEUE_FILE_VERSION = 1;

const CONTENT_CHAR_LIMIT = 200_000;

const DISPATCH_QUIET_MS = 500;
const ABORT_HOLD_MS = 2_000;
const FETCH_TIMEOUT_MS = 15_000;
const MESSAGE_TAIL_LIMIT = 2;

const CONTEXT_PART_KINDS = new Set(['context', 'instruction', 'synthetic']);
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]{8,64}$/;

export interface QueuedGoal {
  tokenBudget: number | null;
  objective?: string;
}

export type QueuedContextPart =
  | { kind: 'context'; text: string; metadata: QueueRecord; instructions?: string }
  | { kind: 'instruction' | 'synthetic'; text: string; id?: string; metadata?: never };

export interface QueuedItemInput extends QueuedCompactFields {
  content: string;
  text: string;
  agentMention?: string;
  skills?: string[];
  attachments: QueuedAttachment[];
  context: QueuedContextPart[];
  contextPreview?: string;
  sendConfig: QueueSendConfig;
  goal?: QueuedGoal;
  scheduledTask?: ScheduledTaskProvenance;
}

export type QueueSubmission = Partial<QueuedItemInput> | {
  scheduledTask: ScheduledTaskProvenance;
  content: string;
  text: string;
  context?: { kind: string; text: string }[];
  sendConfig: { [Field in keyof QueueSendConfig]?: QueueSendConfig[Field] | undefined };
};

export interface QueuedItem extends QueuedItemInput, QueuedCompactState {
  id: string;
  createdAt: number;
  clientKey?: string;
  syntheticIds?: string[];
  skillInstructions?: SkillInstruction[];
  pin?: Pin;
}

export interface PublicQueuedItem extends Omit<QueuedItem, 'context' | 'syntheticIds' | 'skillInstructions' | 'actionId' | 'attachments' | 'pin'> {
  attachments: PublicQueuedAttachment[];
  devin?: ReturnType<typeof publicPin>;
}

export interface SessionQueue {
  directory: string;
  items: QueuedItem[];
}

export interface MessageQueueOptions {
  devin?: DevinQueuePolicy;
  globalEventHub: Pick<GlobalMessageStreamHub, 'subscribeEvent' | 'subscribeStatus'> & Partial<Pick<GlobalMessageStreamHub, 'isConnected'>>;
  buildOpenCodeUrl: (route: string, query: string) => string | URL;
  getOpenCodeAuthHeaders: () => Record<string, string>;
  sessionKnowledgeRuntime?: Pick<ReturnType<typeof createSessionKnowledgeRuntime>, 'sync'> | null;
  broadcastGlobalUiEvent?: (event: { type: 'openchamber:message-queue.updated'; properties: { revision: number; session: MessageQueueSessionSnapshot } }) => void;
  onPromptSent?: (sessionId: string) => void;
  beforeScheduledTaskSend?: ReturnType<typeof createExistingSessionTasks>['beforeSend'];
  validateScheduledTaskTarget?: ReturnType<typeof createExistingSessionTasks>['validateTarget'];
  onScheduledTaskResult?: ReturnType<typeof createExistingSessionTasks>['result'];
  resolveAutoSelection?: ReturnType<typeof createRoutingRuntime>['resolveAutoSelection'] | null;
  persistSessionGoal?: Parameters<typeof createSessionGoal>[0]['persistSessionGoal'];
  isDeliveryHeld?: (sessionId: string) => boolean;
  deliveryHoldReady?: Promise<unknown>;
  dataDir: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  dispatchQuietMs?: number;
  abortHoldMs?: number;
  retryDelayMs?: (failures: number) => number;
  scheduledMaxAttempts?: number;
}

export interface MessageQueueSessionSnapshot {
  sessionId: string;
  directory: string;
  items: PublicQueuedItem[];
  sendingId: string | null;
}

const textSchema = z.unknown().transform((value) => isString(value) ? value : '');
const asNonEmptyString = z.unknown().transform((value) => isString(value) && value.trim() ? value.trim() : '').parse;
const asText = textSchema.parse;
const recordSchema = z.unknown().transform((value) => isRecord(value) ? value : null);
const asRecord = recordSchema.parse;
export type QueueRecord = NonNullable<z.output<typeof recordSchema>>;
const isList = (value: unknown): value is unknown[] => Array.isArray(value);
const listSchema = z.unknown().transform((value) => isList(value) ? value : null);
const asList = listSchema.parse;
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);
const asCount = z.unknown().transform((value) => isFiniteNumber(value) && value >= 0 ? Math.floor(value) : null).parse;
export const hasReadableFields = (value: unknown): value is { agent?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } => value !== null && value !== undefined;
export const isInteger = (value: unknown): value is number => Number.isInteger(value);
const isScheduledItem = (item: QueuedItem): item is QueuedItem & { scheduledTask: ScheduledTaskProvenance } => Boolean(item.scheduledTask);

type PromptFile = {
  uri: string;
  name?: string;
};

interface CommandBody {
  name: string;
  text: string;
  files?: PromptFile[];
}

const hasSelectedModel = (model: QueueModel): model is QueueModel & RoutingModelRef => Boolean(model.providerID && model.id);

const isValidSessionId = (value: string | undefined): value is string => SESSION_ID_PATTERN.test(asNonEmptyString(value));

const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });

const goalSchema = z.unknown().transform((value): QueuedGoal | null => {
  if (value === undefined) return null;
  const raw = asRecord(value);
  if (!raw) throw new TypeError('invalid goal');
  const tokenBudget = raw.tokenBudget ?? null;
  if (tokenBudget !== null && !(isInteger(tokenBudget) && tokenBudget > 0)) throw new TypeError('invalid goal tokenBudget');
  const goal: QueuedGoal = { tokenBudget };
  const objective = asNonEmptyString(raw.objective);
  if (objective) goal.objective = objective;
  return goal;
});
const parseGoal = goalSchema.parse;

const isContextKind = (value: unknown): value is QueuedContextPart['kind'] => isString(value) && CONTEXT_PART_KINDS.has(value);

const contextPartSchema = z.unknown().transform((value): QueuedContextPart | null => {
  const raw = asRecord(value);
  if (!raw || !isContextKind(raw.kind)) return null;
  const text = asText(raw.text);
  if (raw.kind !== 'context') return raw.kind === 'synthetic' && MESSAGE_ID_PATTERN.test(asText(raw.id)) ? { kind: raw.kind, text, id: asText(raw.id) } : { kind: raw.kind, text };
  const metadata = asRecord(raw.metadata);
  if (!metadata) return null;
  const part: QueuedContextPart = { kind: 'context', text, metadata };
  const instructions = asNonEmptyString(raw.instructions);
  if (instructions) part.instructions = instructions;
  return part;
});
const parseContextPart = contextPartSchema.parse;

const queuedItemInputSchema = z.unknown().transform((value): QueuedItemInput => {
  const raw = asRecord(value);
  if (!raw) throw new TypeError('item is required');
  const content = asText(raw.content).replace(/^\n+|\n+$/g, '');
  if (content.length > CONTENT_CHAR_LIMIT) throw new TypeError('item content is too long');
  const text = raw.text === undefined ? content : asText(raw.text);
  const attachments = (asList(raw.attachments) ?? []).map((entry) => parseAttachment(entry));
  if (!attachments.every((attachment) => attachment !== null)) throw new TypeError('invalid attachment');
  const context = (asList(raw.context) ?? []).map((entry) => parseContextPart(entry));
  if (!context.every((part) => part !== null)) throw new TypeError('invalid context part');
  const sendConfig = parseSendConfig(raw.sendConfig);
  const provenance = parseScheduledProvenance(raw.scheduledTask);
  const compactAction = parseQueuedCompact(asText(raw.action), asText(raw.actionSelection), sendConfig, attachments.length > 0 || context.length > 0 || Boolean(provenance) || raw.goal !== undefined);
  if (!text.trim() && attachments.length === 0 && context.length === 0 && !compactAction.action) throw new TypeError('item needs text, attachments, or context');
  if (!sendConfig && !provenance && !compactAction.action) throw new TypeError('item sendConfig with providerID and modelID is required');
  const goal = parseGoal(raw.goal);
  if (goal && !text.trim()) throw new TypeError('a goal needs message text');
  const item: Omit<QueuedItemInput, 'attachments' | 'context' | 'sendConfig'> & Partial<Pick<QueuedItemInput, 'attachments' | 'context' | 'sendConfig'>> = { content, text, ...compactAction };
  const agentMention = asNonEmptyString(raw.agentMention);
  if (agentMention) item.agentMention = agentMention;
  const skills = parseQueuedSkills(raw.skills);
  if (skills.length > 0) item.skills = skills;
  item.attachments = attachments;
  item.context = context;
  const contextPreview = asNonEmptyString(raw.contextPreview).slice(0, 103);
  if (contextPreview) item.contextPreview = contextPreview;
  item.sendConfig = sendConfig ?? {};
  if (goal) item.goal = goal;
  if (provenance) {
    item.scheduledTask = provenance;
    const agent = asNonEmptyString(hasReadableFields(raw.sendConfig) ? raw.sendConfig.agent : undefined);
    if (agent) item.sendConfig.agent = agent;
  }
  return Object.assign(item, { attachments: item.attachments, context: item.context, sendConfig: item.sendConfig });
});
export const parseQueuedItemInput = queuedItemInputSchema.parse;

const storedItemSchema = z.unknown().transform((value): QueuedItem | null => {
  const raw = asRecord(value);
  const id = raw ? asNonEmptyString(raw.id) : '';
  if (!raw || !id) return null;
  try {
    const item: QueuedItem = { id, createdAt: asCount(raw.createdAt) ?? Date.now(), ...parseQueuedItemInput(raw), ...restoredQueuedCompactState(asText(raw.actionId)) };
    if (isClientKey(asText(raw.clientKey))) item.clientKey = asText(raw.clientKey);
    if (raw.pin !== undefined) item.pin = savedPin.parse(raw.pin);
    const syntheticIds = asList(raw.syntheticIds) ?? [];
    if (syntheticIds.length > 0 && syntheticIds.every((entry): entry is string => MESSAGE_ID_PATTERN.test(asText(entry)))) item.syntheticIds = syntheticIds;
    const skillInstructions = parseSkillInstructions(raw.skillInstructions).filter((instruction) => MESSAGE_ID_PATTERN.test(instruction.id));
    if (skillInstructions.length > 0) item.skillInstructions = skillInstructions;
    return item;
  } catch {
    if (raw.pin !== undefined) throw new Error('Cannot restore a verified queue entry.');
    return null;
  }
});
const parseStoredItem = storedItemSchema.parse;

const toPublicItem = (item: QueuedItem) => {
  const publicItem: Omit<PublicQueuedItem, 'attachments' | 'sendConfig'> & Partial<Pick<PublicQueuedItem, 'attachments' | 'sendConfig'>> = { id: item.id, createdAt: item.createdAt, content: item.content, text: item.text, ...publicQueuedCompactFields(item) };
  if (item.clientKey) publicItem.clientKey = item.clientKey;
  if (item.agentMention) publicItem.agentMention = item.agentMention;
  if (item.skills) publicItem.skills = [...item.skills];
  publicItem.attachments = item.attachments.map(toPublicAttachment);
  const contextPreview = item.contextPreview || item.context
    .filter((part) => part.kind !== 'instruction')
    .map((part) => asNonEmptyString(asRecord(part.metadata?.openchamberContext)?.text) || part.text.trim())
    .find(Boolean);
  if (contextPreview) {
    const [firstLine = ''] = contextPreview.split('\n', 1);
    publicItem.contextPreview = firstLine.slice(0, 100)
      + (contextPreview.length > firstLine.length || firstLine.length > 100 ? '...' : '');
  }
  publicItem.sendConfig = { ...item.sendConfig };
  if (item.goal) publicItem.goal = { ...item.goal };
  if (item.scheduledTask) publicItem.scheduledTask = { projectId: item.scheduledTask.projectId, taskId: item.scheduledTask.taskId };
  return Object.assign(publicItem, { attachments: publicItem.attachments, sendConfig: publicItem.sendConfig });
};

const extractSessionStatus = (payload: QueueRecord) => {
  if (payload.type !== 'session.status') return null;
  const properties = asRecord(payload.properties) ?? {};
  const status = asRecord(properties.status) ?? {};
  const info = asRecord(properties.info) ?? {};
  const sessionId = asNonEmptyString(properties.sessionID);
  const type = asNonEmptyString(status.type) || asNonEmptyString(info.type);
  if (!sessionId || !type) return null;
  return { sessionId, type };
};

const extractAssistantMessageUpdate = (payload: QueueRecord) => {
  if (payload.type !== 'message.updated') return null;
  const info = asRecord(asRecord(payload.properties)?.info);
  if (!info || info.role !== 'assistant') return null;
  const sessionId = asNonEmptyString(info.sessionID);
  if (!sessionId) return null;
  return {
    sessionId,
    completed: asCount(asRecord(info.time)?.completed) !== null,
  };
};

const extractAbortedSessionId = (payload: QueueRecord) => {
  if (payload.type !== 'session.idle') return null;
  const properties = asRecord(payload.properties) ?? {};
  if (properties.aborted !== true) return null;
  return asNonEmptyString(properties.sessionID);
};

const extractDeletedSessionId = (payload: QueueRecord) => {
  if (payload.type !== 'session.deleted') return null;
  const properties = asRecord(payload.properties) ?? {};
  return asNonEmptyString(asRecord(properties.info)?.id) || asNonEmptyString(properties.sessionID) || null;
};

const extractSessionDirectoryUpdate = (payload: QueueRecord) => {
  if (payload.type !== 'session.updated') return null;
  const properties = asRecord(payload.properties) ?? {};
  const info = asRecord(properties.info) ?? {};
  const sessionId = asNonEmptyString(info.id) || asNonEmptyString(properties.sessionID);
  const directory = asNonEmptyString(info.directory);
  const projectID = asNonEmptyString(info.projectID);
  return sessionId && directory && projectID ? { sessionId, directory } : null;
};

export function createMessageQueueRuntime(options: MessageQueueOptions) {
  const managed = createDevinQueue(options);
  const {
    globalEventHub,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    sessionKnowledgeRuntime = null,
    broadcastGlobalUiEvent,
    onPromptSent,
    beforeScheduledTaskSend,
    validateScheduledTaskTarget,
    onScheduledTaskResult,
    resolveAutoSelection = null,
    persistSessionGoal = null,
    isDeliveryHeld = () => false,
    deliveryHoldReady = Promise.resolve(),
    dataDir,
    fetchImpl = fetch,
    now = Date.now,
    dispatchQuietMs = DISPATCH_QUIET_MS,
    abortHoldMs = ABORT_HOLD_MS,
    retryDelayMs,
    scheduledMaxAttempts,
  } = options;
  const filePath = path.join(dataDir, QUEUE_FILE_NAME);

  const queues = new Map<string, SessionQueue>();
  let revision = 0;
  let loadPromise: Promise<void> | null = null;
  let writePromise = Promise.resolve();
  let stopped = false;
  const hub = createHubSubscription();
  const isOpenCodeConnected = () => globalEventHub.isConnected?.() ?? true;

  const runtimeStartedAt = now();

  const sending = new Map<string, string>();
  const failures = createSendFailures({ now, retryDelayMs, scheduledMaxAttempts });
  const abortedAt = new Map<string, number>();
  const directories = new Map<string, string | undefined>();
  let receipts: Receipts = {};
  const lastChange = new Map<string, number>();
  const manualHolds = createManualHolds();
  const generations = new Map<string, number>();
  const epoch = (id: string) => generations.get(id) ?? 0;
  let editing: string | undefined;
  const scheduledSends = createScheduledSends(beforeScheduledTaskSend, Boolean(resolveAutoSelection));

  const serialize = () => ({
    version: QUEUE_FILE_VERSION,
    receipts, revision,
    sessions: Object.fromEntries(
      Array.from(queues.entries()).map(([sessionId, queue]) => [sessionId, { directory: queue.directory, items: manualHolds.apply(sessionId, queue.items) }]),
    ),
  });

  const readFile = async () => {
    let raw;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (asRecord(error)?.code === 'ENOENT') return { sessions: {}, revision: 0 };
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const backup = `${filePath}.corrupt-${now()}`;
      await fs.promises.rename(filePath, backup).catch(() => undefined);
      console.warn(`[message-queue] queue file was unreadable and moved to ${backup}: ${(hasReadableFields(error) ? error.message : undefined) ?? error}`);
      return { sessions: {}, revision: 0 };
    }
    const stored = asRecord(parsed) ?? {};
    const sessions: Record<string, SessionQueue> = {};
    for (const [sessionId, value] of Object.entries(asRecord(stored.sessions) ?? {})) {
      const entry = asRecord(value);
      if (!entry || !isValidSessionId(sessionId)) continue;
      const directory = asNonEmptyString(entry.directory);
      const items = (asList(entry.items) ?? []).map((entry) => parseStoredItem(entry)).filter((item) => item !== null);
      if (!directory || items.length === 0) continue;
      sessions[sessionId] = { directory, items };
    }
    receipts = receiptsSchema.parse(stored.receipts ?? {});
    return { sessions, revision: asCount(stored.revision) ?? 0 };
  };

  const load = () => {
    if (!loadPromise) {
      loadPromise = readFile()
        .then((stored) => {
          for (const [sessionId, entry] of Object.entries(stored.sessions)) queues.set(sessionId, entry);
          revision = Math.max(revision, stored.revision, now());
        })
        .catch((error) => {
          loadPromise = null;
          throw error;
        });
    }
    return loadPromise;
  };

  const writeSnapshot = async (snapshot: ReturnType<typeof serialize>) => {
    const payload = JSON.stringify(snapshot);
    await fs.promises.mkdir(dataDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flush: true });
    await fs.promises.rename(tmpPath, filePath);
  };

  const persist = () => {
    const write = writePromise.then(() => writeSnapshot(serialize()));
    writePromise = write.catch((error) => {
      console.warn('[message-queue] failed to persist queue:', error?.message ?? error);
    });
    return write;
  };

  const sessionSnapshot = (sessionId: string): MessageQueueSessionSnapshot => {
    const queue = queues.get(sessionId);
    return {
      sessionId,
      directory: queue?.directory ?? directories.get(sessionId) ?? '',
      items: (queue?.items ?? []).map(item => {
        const result = toPublicItem(item);
        if (isDevin(item)) result.devin = publicPin(item, !!options.devin && sameQueueDirectory(item.pin?.directory, queue?.directory)
          && !manualHolds.has(sessionId, item) && !stopped && isOpenCodeConnected() && !sending.has(sessionId) && !queue?.items.some(claimed));
        return result;
      }),
      sendingId: sending.get(sessionId) ?? queue?.items.find(claimed)?.id ?? null,
    };
  };

  const snapshot = () => ({
    revision,
    sessions: Array.from(queues.keys()).map(sessionSnapshot),
  });

  const broadcast = (sessionId: string) => {
    broadcastGlobalUiEvent?.({
      type: 'openchamber:message-queue.updated',
      properties: { revision, session: sessionSnapshot(sessionId) },
    });
  };

  const commit = (sessionId: string) => {
    revision += 1;
    persist().catch(() => undefined);
    broadcast(sessionId);
    return { revision, session: sessionSnapshot(sessionId) };
  };

  const reportScheduledResult = (item: QueuedItem, status: ScheduledTaskStatus, cause?: unknown) => {
    if (!isScheduledItem(item)) return;
    Promise.resolve().then(() => onScheduledTaskResult?.(item.scheduledTask, status, cause))
      .catch((failure) => console.warn('[message-queue] scheduled task state write failed:', failure?.message ?? failure));
  };

  const setQueueItems = (sessionId: string, directory: string | undefined, items: QueuedItem[], status: ScheduledTaskStatus = 'cancelled', cause?: unknown) => {
    for (const item of queues.get(sessionId)?.items ?? []) {
      if (item.scheduledTask && !items.some((entry) => entry.id === item.id)) reportScheduledResult(item, status, cause);
    }
    manualHolds.reconcile(sessionId, items);
    directories.set(sessionId, directory);
    if (items.length === 0) {
      queues.delete(sessionId);
      return;
    }
    if (directory === undefined) throw new Error('Message queue directory is missing');
    queues.set(sessionId, { directory, items });
  };

  const change = async (id: string, edit: Parameters<Change>[1], failure?: string): ReturnType<Change> => {
    await load();
    const work = writePromise.then(async () => {
      const current = queues.get(id);
      const draft = { directory: current?.directory, items: current?.items.slice() ?? [], receipts,
        record(handle: string, receipt: Receipts[string]) {
          if (this.receipts === receipts) this.receipts = { ...receipts };
          this.receipts[handle] = receipt;
        },
      };
      if (edit(draft)) {
        draft.items = manualHolds.apply(id, draft.items);
        const next = serialize();
        next.receipts = draft.receipts;
        next.revision++;
        if (!draft.items.length) delete next.sessions[id];
        else if (draft.directory) next.sessions[id] = { directory: draft.directory, items: draft.items };
        else throw new Error('Message queue directory is missing');
        editing = id;
        try { await writeSnapshot(next); }
        catch { throw new Error('Could not save the message queue.'); }
        finally { editing = undefined; }
        receipts = next.receipts;
        setQueueItems(id, draft.directory, draft.items, failure === undefined ? 'cancelled' : 'failed', failure);
        if (failure !== undefined) failures.clear(id);
        lastChange.set(id, ++revision);
        broadcast(id);
        timers.afterEdit(id, current, draft.items);
      }
      return { revision, session: sessionSnapshot(id) };
    });
    writePromise = work.then(() => undefined, () => undefined);
    return work;
  };

  const openCodeFetch = async (fetchPath: string, { directory, method = 'GET', body, query }: { directory?: string | undefined; method?: string; body?: object; query?: Record<string, string> } = {}) => {
    const base = buildOpenCodeUrl(fetchPath, '');
    const params = new URLSearchParams(query || {});
    if (directory) params.set('directory', directory);
    const search = params.toString();
    const headers: ReturnType<MessageQueueOptions['getOpenCodeAuthHeaders']> = { Accept: 'application/json', ...getOpenCodeAuthHeaders() };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) };
    if (body) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(search ? `${base}?${search}` : base, init);
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw httpError(`OpenCode ${method} ${fetchPath} failed with ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`, response.status);
    }
    if (method === 'POST') {
      await assertPromptResponse(response, 'OpenCode dispatch');
    }
    return unwrapOpenCodeResponse(await response.json().catch(() => null));
  };

  const isSessionIdle = async (sessionId: string, directory: string | undefined, strict = false) => {
    const body = asRecord(await openCodeFetch('/api/session/active').catch(() => null));
    const statuses = asRecord(body && 'data' in body ? body.data : body);
    if (!statuses) return null;
    if (strict && Object.hasOwn(statuses, sessionId)) return false;
    if (asRecord(statuses[sessionId])) return false;
    const page = await openCodeFetch(`/api/session/${encodeURIComponent(sessionId)}/message`, {
      directory,
      query: { limit: String(MESSAGE_TAIL_LIMIT) },
    }).catch(() => null);
    const messages = asList(asRecord(page)?.data);
    if (!messages) return null;
    const last = asRecord(messages[0]);
    if (strict && messages.length && last?.type !== 'idle') return null;
    const lastTime = asRecord(last?.time);
    if (last?.type === 'assistant' && asCount(lastTime?.completed) === null) {
      const created = asCount(lastTime?.created);
      if (created === null || created >= runtimeStartedAt) return false;
      console.log(`[message-queue] ignoring pre-boot unfinished tail for ${sessionId}`);
    }
    return true;
  };

  const resolveSlashCommand = (text: string, directory: string | undefined) =>
    resolveQueuedSlashCommand(text, directory, openCodeFetch);

  const queuedSkills = createQueuedSkills({ openCodeFetch, persist, now });

  const toContextMessages = (part: QueuedContextPart) => {
    const body = { text: part.text, resume: false };
    if (part.kind !== 'context') return [part.id ? { ...body, id: part.id } : body];
    const withMetadata = part.metadata ? { ...body, metadata: part.metadata } : body;
    return part.instructions
      ? [{ text: part.instructions, resume: false }, withMetadata]
      : [withMetadata];
  };

  const ensureSyntheticIds = async (item: QueuedItem, count: number) => {
    if (item.syntheticIds?.length === count) return;
    const firstAt = now() - count + 1;
    item.syntheticIds = Array.from({ length: count }, (_, index) => createMessageId(firstAt + index));
    try {
      await persist();
    } catch (error) {
      delete item.syntheticIds;
      throw error;
    }
  };

  const sendItem = async (sessionId: string, directory: string, item: QueuedItem): Promise<{ admittedEarlier: boolean } | undefined> => {
    requireQueueProvider(item.sendConfig.providerID);
    if (item.action) return dispatchQueuedCompact({ item, sessionId, now, persist, request: (route, body) => openCodeFetch(route, body ? { directory, method: 'POST', body } : { directory }) });
    const command = await resolveSlashCommand(item.text, directory);
    const guarded = Boolean(item.goal || command) || /^\/compact(?:\s|$)/iu.test(item.text);
    const destination = queueDestination(openCodeFetch, sessionId, directory, guarded);
    if (guarded) await destination.read();
    const { providerID, modelID, variant } = item.sendConfig;
    let agent = item.sendConfig.agent;
    let model: QueueModel = { id: modelID, providerID };
    if (variant) model.variant = variant;
    const promptFiles = item.attachments.map(toPromptFile);
    const synthetics = [
      ...item.context.flatMap(toContextMessages),
      ...(item.goal ? [{ text: buildGoalIntroText(item.goal.tokenBudget), resume: false }] : []),
    ];

    const routed = hasSelectedModel(model) ? await resolveAutoSelection?.({
      sessionId,
      directory,
      model,
      agent,
      requestText: `${item.text}${attachmentHint({ files: promptFiles })}`.trim(),
      checkAgent: isScheduledItem(item) ? (sent) => scheduledSends.check(sessionId, directory, item, sent) : undefined,
    }) : null;
    if (routed) {
      model = routed.model;
      agent = routed.agent ?? agent;
    }
    scheduledSends.assertNotCancelled(item);

    const switching = switchesQueuedModel(item.sendConfig, Boolean(routed), Boolean(item.scheduledTask));
    model = await destination.select(model, switching, Boolean(resolveAutoSelection), promptFiles.length > 0);
    if (agent && (!item.sendConfig.keepSessionAgent || (routed?.agent && routed.agent !== item.sendConfig.agent))) {
      await openCodeFetch(`/api/session/${encodeURIComponent(sessionId)}/agent`, {
        directory,
        method: 'POST',
        body: { agent },
      });
    }

    const verifySelection = async () => { await destination.read(model); };
    if (guarded && agent) await verifySelection();
    const skills = await queuedSkills.prepare(sessionId, directory, item, Boolean(command), () => destination.commitRevert(model));

    if (sessionKnowledgeRuntime) {
      if (guarded) await verifySelection();
      await sessionKnowledgeRuntime.sync(sessionId, directory);
    }

    if (synthetics.length > 0) await ensureSyntheticIds(item, synthetics.length);
    if (synthetics.length > 0) await skills.commitStagedRevert();

    if (item.goal) {
      await createSessionGoal({
        verifySelection,
        persistSessionGoal,
        sessionID: sessionId,
        directory,
        objective: item.goal.objective || item.text,
        tokenBudget: item.goal.tokenBudget,
        providerID: model.providerID,
        modelID: model.id,
        onWarning: (message: string, cause: unknown) => console.warn(`[message-queue] ${message}:`, (hasReadableFields(cause) ? cause.message : undefined) || cause),
      });
    }

    for (const [index, synthetic] of synthetics.entries()) {
      if (!item.syntheticIds) throw new Error('Queued synthetic IDs are missing');
      if (guarded) await verifySelection();
      await openCodeFetch(`/api/session/${encodeURIComponent(sessionId)}/synthetic`, {
        directory,
        method: 'POST',
        body: { id: item.syntheticIds[index], ...synthetic },
      });
    }
    await skills.admitUnresolved();
    if (guarded) await verifySelection();
    scheduledSends.assertNotCancelled(item);

    if (command) {
      const body: CommandBody = { name: command.name, text: command.arguments };
      if (promptFiles.length > 0) body.files = promptFiles;
      await openCodeFetch(`/api/session/${encodeURIComponent(sessionId)}/command`, {
        directory,
        method: 'POST',
        body,
      });
    } else {
      await skills.sendPrompt(item.text, promptFiles, item.agentMention, item.scheduledTask && scheduledPromptMetadata(item.scheduledTask));
    }
  };

  const timers = createDispatchTimers({
    queues, dispatchQuietMs, tick, pendingWrite: () => writePromise, needsWrite: manualHolds.needsWrite,
    available: () => !stopped && isOpenCodeConnected(),
  });
  const { armDispatch, clearTimer } = timers;

  const pendingDrops = new WeakMap<QueuedItem, string>();
  const dropFailedItem = async (sessionId: string, item: QueuedItem, message: string) => {
    if (queues.get(sessionId)?.items[0] !== item || sending.has(sessionId)) return;
    pendingDrops.set(item, message);
    try {
      await change(sessionId, draft => {
        if (draft.items[0] !== item) return false;
        draft.items.shift();
        return true;
      }, message);
    } catch (error) {
      if (queues.get(sessionId)?.items[0] === item) armDispatch(sessionId, failures.firstDelayMs());
      throw error;
    }
  };

  const retryAfterFailure = (sessionId: string, item: QueuedItem, message: string, unconfirmed = false) => {
    const delayMs = failures.record(sessionId, item, message, unconfirmed || Boolean(item.scheduledTask));
    if (delayMs === null) return dropFailedItem(sessionId, item, message);
    reportScheduledResult(item, 'queued', message);
    broadcast(sessionId);
    armDispatch(sessionId, delayMs);
  };

  const pinned = createPinnedDelivery({ managed, manualHolds, change, queues, idle: isSessionIdle, epoch, arm: armDispatch,
    available: id => !stopped && isOpenCodeConnected() && !isDeliveryHeld(id) && !sending.has(id),
    sent: id => onPromptSent?.(id),
  });

  async function tick(sessionId: string) {
    if (stopped || !isOpenCodeConnected()) return;
    const queue = queues.get(sessionId);
    if (!queue || queue.items.length === 0 || sending.has(sessionId) || isDeliveryHeld(sessionId)) return;

    const abortHoldUntil = (abortedAt.get(sessionId) ?? 0) + abortHoldMs;
    if (abortHoldUntil > now()) {
      armDispatch(sessionId, abortHoldUntil - now());
      return;
    }

    const head = queue.items[0];
    if (!head) throw new Error('Message queue head is missing');
    const failure = pendingDrops.get(head);
    if (failure !== undefined) return dropFailedItem(sessionId, head, failure);
    if (isDevin(head)) {
      await deliveryHoldReady;
      if (manualHolds.needsWrite(sessionId, head)) return pinned.hold(sessionId);
      const scope = nativeQueueDirectory(queue.directory);
      if (!isPinned(head) || !options.devin || !sameQueueDirectory(head.pin.directory, scope) || !await options.devin.trusted(scope) || stopped) return;
      return pinned.tick(sessionId, scope, head);
    }
    const backoffMs = failures.backoffMs(sessionId, head.id);
    if (backoffMs > 0) {
      armDispatch(sessionId, backoffMs);
      return;
    }

    const idle = await isSessionIdle(sessionId, queue.directory);
    if (idle === null) {
      if (!head.scheduledTask) return armDispatch(sessionId, failures.firstDelayMs());
      let cause = 'OpenCode did not report the session state';
      try {
        await validateScheduledTaskTarget?.(head.scheduledTask.projectId, sessionId);
      } catch (error) {
        cause = failureMessage(error);
        if (hasReadableFields(error) && (error.statusCode === 404 || error.statusCode === 409)) return dropFailedItem(sessionId, head, cause);
      }
      if (queues.get(sessionId)?.items[0] === head && !sending.has(sessionId) && !pendingDrops.has(head)) return retryAfterFailure(sessionId, head, cause);
      return;
    }
    if (!idle) return;

    while (editing === sessionId) await writePromise;
    const current = queues.get(sessionId);
    const item = current?.items[0];
    if (!current || item !== head || sending.has(sessionId) || pendingDrops.has(head)) return;

    sending.set(sessionId, item.id);
    broadcast(sessionId);
    try {
      if (isScheduledItem(item)) await scheduledSends.checkBeforeRouting(sessionId, current.directory, item);
      const compaction = await sendItem(sessionId, current.directory, item);
      while (editing) await writePromise;
      const after = queues.get(sessionId);
      if (after) setQueueItems(sessionId, after.directory, after.items.filter((entry) => entry.id !== item.id), 'sent');
      if (item.clientKey) receipts[`${sessionId}:${item.clientKey}`] = { status: 'delivered', itemId: item.id };
      failures.clear(sessionId);
      sending.delete(sessionId);
      commit(sessionId);
      if (!item.action) {
        try { onPromptSent?.(sessionId); } catch { void 0; }
      }
      if (compaction?.admittedEarlier) armDispatch(sessionId);
      console.log(`[message-queue] dispatched queued ${item.action ?? 'message'} to ${sessionId}`);
    } catch (error) {
      sending.delete(sessionId);
      if (isScheduledItem(item) && scheduledSends.isFinal(item, error)) return dropFailedItem(sessionId, item, failureMessage(error));
      return retryAfterFailure(sessionId, item, failureMessage(error), error instanceof UnconfirmedCompactError);
    } finally {
      scheduledSends.finish(item);
    }
  }

  const reconcileAll = ({ resetBackoff = false } = {}) => {
    if (stopped || !isOpenCodeConnected()) return;
    if (resetBackoff) failures.clearAll();
    for (const sessionId of queues.keys()) {
      if (resetBackoff || !timers.has(sessionId)) armDispatch(sessionId, dispatchQuietMs);
    }
  };

  const requireSessionId = (sessionId: string | undefined) => {
    if (!isValidSessionId(sessionId)) throw new TypeError('sessionId is invalid');
    return sessionId;
  };

  const edits = createQueueEdits({ now, queues, sending, load, change, requireSessionId, parse: parseQueuedItemInput,
    capture: managed.capture, trusted: async directory => !!options.devin && await options.devin.trusted(directory),
    epoch, pendingHold: manualHolds.has, connected: () => !!options.devin && !stopped && isOpenCodeConnected(),
    revisionValid: (id, value) => value >= (lastChange.get(id) ?? revision) && value <= revision });

  const release = (sessionId: string) => {
    armDispatch(sessionId);
  };

  const holds = new Set<Promise<void>>();
  const pause = (id: string, reason: 'disconnected' | 'stopped') => {
    generations.set(id, epoch(id) + 1);
    const save = pinned.hold(id, reason).catch(() => {
      console.warn('[message-queue] could not save the delivery hold');
    }).finally(() => holds.delete(save));
    holds.add(save);
  };
  const processPayload = z.unknown().transform((value): void => {
    const payload = asRecord(value);
    if (stopped || !payload) return;

    const deletedSessionId = extractDeletedSessionId(payload);
    const moved = extractSessionDirectoryUpdate(payload);
    if (editing && (deletedSessionId || moved?.sessionId === editing)) {
      void writePromise.then(() => processPayload(value));
      return;
    }
    if (deletedSessionId) {
      const queue = queues.get(deletedSessionId);
      if (!queue) return;
      generations.set(deletedSessionId, epoch(deletedSessionId) + 1);
      for (const item of queue.items) {
        if (!item.clientKey) continue;
        const uncertain = claimed(item) || item.id === sending.get(deletedSessionId);
        receipts[`${deletedSessionId}:${item.clientKey}`] = { status: uncertain ? 'unresolved' : 'cancelled', itemId: null };
      }
      setQueueItems(deletedSessionId, directories.get(deletedSessionId), []);
      clearTimer(deletedSessionId);
      failures.clear(deletedSessionId);
      commit(deletedSessionId);
      directories.delete(deletedSessionId);
      return;
    }

    if (moved) {
      const queue = queues.get(moved.sessionId);
      if (queue && queue.directory !== moved.directory) {
        if (queue.items.some(isDevin) && sameQueueDirectory(queue.directory, moved.directory)) return;
        setQueueItems(moved.sessionId, moved.directory, queue.items);
        commit(moved.sessionId);
      }
      return;
    }

    const status = extractSessionStatus(payload);
    if (status) {
      if (!queues.has(status.sessionId)) return;
      if (status.type === 'idle') armDispatch(status.sessionId);
      else clearTimer(status.sessionId);
      return;
    }

    const abortedSessionId = extractAbortedSessionId(payload);
    if (abortedSessionId) {
      if (queues.has(abortedSessionId)) abortedAt.set(abortedSessionId, now());
      pause(abortedSessionId, 'stopped');
      return;
    }

    const assistant = extractAssistantMessageUpdate(payload);
    if (assistant && queues.has(assistant.sessionId)) {
      if (assistant.completed && !timers.has(assistant.sessionId)) armDispatch(assistant.sessionId);
    }
  }).parse;

  let disconnect: (() => void) | undefined;
  const start = () => {
    disconnect?.();
    if (options.devin) disconnect = globalEventHub.subscribeStatus(status => {
      if (status.type === 'disconnect') {
        for (const [id, queue] of queues) if (queue.items.some(isDevin)) pause(id, 'disconnected');
      }
    });
    const unsubscribe = hub.attach(globalEventHub, {
      onPayload: processPayload,
      onConnect: () => reconcileAll({ resetBackoff: true }),
    });
    void load()
      .then(async () => {
        if (queues.size > 0) console.log(`[message-queue] restored queues for ${queues.size} session(s)`);
        await deliveryHoldReady;
        reconcileAll();
      })
      .catch((error) => {
        console.warn('[message-queue] failed to load queue file:', error?.message ?? error);
      });
    return () => { disconnect?.(); unsubscribe(); };
  };

  const stop = () => {
    stopped = true;
    disconnect?.();
    hub.stop();
    timers.stop();
  };

  const cancelScheduledTask = async (projectId: string, taskId: ScheduledTaskInput['id']) => {
    await load();
    for (const sessionId of queues.keys()) {
      await change(sessionId, draft => {
        const before = draft.items.length;
        draft.items = draft.items.filter(item => item.scheduledTask?.projectId !== projectId || item.scheduledTask.taskId !== taskId || scheduledSends.cancelIfSending(item, sending.get(sessionId)));
        return draft.items.length !== before;
      });
    }
  };

  return {
    load,
    snapshot,
    sessionSnapshot,
    ...edits,
    cancelScheduledTask,
    release,
    processPayload,
    start,
    stop, hasLiveWork: () => sending.size > 0 || timers.size > 0 || Array.from(queues.values()).some((queue) => queue.items.length > 0),
    flush: async () => { await Promise.all(holds); await writePromise; },
  };
}
