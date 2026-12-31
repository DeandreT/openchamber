import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { claimed, conflict, devinInput, isDevin, nativeQueueDirectory, publicPin, sameQueueDirectory, type createDevinQueue, type Pin } from './devin-queue.js';
import { parseClientKey } from './enqueue-cancels.js';
import { requireQueueProvider } from './send-config.js';
import type { QueuedItem, QueuedItemInput, QueueSubmission, SessionQueue, MessageQueueSessionSnapshot } from './runtime.js';

const key = (sessionID: string, clientKey: string) => `${sessionID}:${clientKey}`;
export const receiptsSchema = z.record(z.string(), z.object({
  status: z.enum(['delivered', 'cancelled', 'taken', 'unresolved']), itemId: z.string().nullable(), fingerprint: z.string().optional(),
}));
export type Receipts = z.output<typeof receiptsSchema>;
export type Draft = {
  directory: string | undefined;
  items: QueuedItem[];
  receipts: Readonly<Receipts>;
  record(handle: string, receipt: Receipts[string]): void;
};
export type Change = (sessionID: string, edit: (draft: Draft) => boolean) => Promise<{ revision: number; session: MessageQueueSessionSnapshot }>;
interface Options {
  now: () => number;
  queues: Map<string, SessionQueue>;
  sending: Map<string, string>;
  load: () => Promise<void>;
  change: Change;
  requireSessionId: (input: string | undefined) => string;
  parse: (input: QueueSubmission) => QueuedItemInput;
  capture: ReturnType<typeof createDevinQueue>['capture'];
  trusted: (directory: string) => Promise<boolean>;
  epoch: (sessionID: string) => number;
  pendingHold: (sessionID: string, item: QueuedItem) => boolean;
  revisionValid: (sessionID: string, revision: number) => boolean;
  connected: () => boolean;
}

export function settle(draft: Draft, sessionID: string, item: QueuedItem, status: Receipts[string]['status']) {
  if (!item.clientKey || !isDevin(item)) return;
  draft.record(key(sessionID, item.clientKey), { status, itemId: status === 'cancelled' ? null : item.id,
    ...(item.pin && { fingerprint: item.pin.fingerprint }) });
}

const locked = (item: QueuedItem, sending?: string) => item.id === sending || claimed(item);
const ensureFree = (item: QueuedItem, sending?: string) => {
  if (locked(item, sending)) throw conflict('message is being sent');
};
const notFound = () => Object.assign(new Error('queued message not found'), { status: 404 });
export const queueOrder = z.array(z.string().min(1));
export const manualSend = z.strictObject({ clientKey: z.string(), revision: z.int().nonnegative() });
const limit = () => conflict('message queue is full');

export function createQueueEdits({ now, queues, sending, load, change, requireSessionId, parse, capture, trusted, epoch, pendingHold, revisionValid, connected }: Options) {
  const receipt = async (session: string | undefined, input: string) => {
    const id = requireSessionId(session);
    const clientKey = parseClientKey(input);
    let status: string = 'missing';
    let itemId: string | null = null;
    const result = await change(id, draft => {
      const row = draft.items.find(item => item.clientKey === clientKey);
      const done = draft.receipts[key(id, clientKey)];
      status = row ? 'queued' : !done || done.status === 'unresolved' ? 'missing' : done.status;
      itemId = row?.id ?? done?.itemId ?? null;
      return false;
    });
    return { ...result, clientKey, status, itemId };
  };

  const enqueue = async (session: string | undefined, directoryInput: string, raw: QueueSubmission, clientKeyInput?: string) => {
    const id = requireSessionId(session);
    const directory = z.string().trim().catch('').parse(directoryInput);
    if (!directory) throw new TypeError('directory is required');
    const parsed = parse(raw);
    const clientKey = clientKeyInput === undefined ? undefined : parseClientKey(clientKeyInput);
    const scope = nativeQueueDirectory(directory);
    const intent = parsed.sendConfig.providerID === 'devin' ? devinInput(raw, scope, id, clientKey) : null;
    if (!intent) requireQueueProvider(parsed.sendConfig.providerID);
    const generation = epoch(id);
    await load();
    let itemId: string | null = null;
    let status: string = 'queued';
    let pin: Pin | undefined;
    const save = (draft: Draft) => {
      if (clientKey) {
        const done = draft.receipts[key(id, clientKey)];
        const row = draft.items.find(entry => entry.clientKey === clientKey);
        if (done?.status === 'unresolved') throw conflict('Delivery is unknown for this deleted session.');
        if (done || row) {
          const fingerprint = row?.pin?.fingerprint ?? done?.fingerprint;
          if ((row || fingerprint) && fingerprint !== intent?.fingerprint) {
            const original = row?.pin?.directory ?? directory;
            if (!intent || !sameQueueDirectory(scope, original) || original === scope
              || devinInput(raw, original, id, clientKey).fingerprint !== fingerprint) throw conflict('This enqueue key belongs to another message.');
          }
          itemId = row?.id ?? done?.itemId ?? null;
          status = done?.status ?? 'queued';
          return false;
        }
      }
      if (draft.items.length >= 20 || (!queues.has(id) && queues.size >= 50)) throw limit();
      const pinned = intent || draft.items.some(isDevin);
      if (pinned && draft.directory && !sameQueueDirectory(draft.directory, directory)) throw conflict('The queued session moved.');
      if (intent && !pin) return false;
      if (intent && (generation !== epoch(id) || !connected())) throw conflict('Queue capture was interrupted.');
      const task = parsed.scheduledTask;
      if (task) {
        for (const queue of queues.values()) {
          if (queue.items.some(entry => entry.scheduledTask?.projectId === task.projectId && entry.scheduledTask.taskId === task.taskId)) throw conflict('task is already queued');
        }
      }
      itemId = `queued-${randomUUID()}`;
      if (!pinned || !draft.directory) draft.directory = directory;
      draft.items.push({ id: itemId, createdAt: now(), ...parsed, ...(clientKey && { clientKey }), ...(pin && { pin }) });
      return true;
    };
    let result = await change(id, save);
    if (intent && status === 'queued' && !itemId) {
      if (!connected()) throw conflict('OpenCode is offline.');
      try { pin = await capture(id, scope, intent); }
      catch { throw conflict('The queued Devin selection is unavailable. Check the session and model.'); }
      result = await change(id, save);
    }
    return { ...result, itemId, status };
  };

  const cancelEnqueue = (session: string | undefined, input: string) => {
    const id = requireSessionId(session);
    const clientKey = parseClientKey(input);
    return change(id, draft => {
      const handle = key(id, clientKey);
      const prior = draft.receipts[handle];
      if (prior?.status === 'cancelled') return false;
      if (prior) throw conflict('message was already sent');
      const row = draft.items.find(item => item.clientKey === clientKey);
      if (row) {
        ensureFree(row, sending.get(id));
        draft.items = draft.items.filter(entry => entry !== row);
      }
      draft.record(handle, { status: 'cancelled', itemId: null });
      return true;
    });
  };
  const remove = (session: string | undefined, itemId: string | undefined) => {
    const id = requireSessionId(session);
    return change(id, draft => {
      const row = draft.items.find(item => item.id === itemId);
      if (!row) return false;
      ensureFree(row, sending.get(id));
      settle(draft, id, row, 'cancelled');
      draft.items = draft.items.filter(entry => entry !== row);
      return true;
    });
  };
  const take = async (session: string | undefined, itemId: string | undefined, clientKey?: string) => {
    const id = requireSessionId(session);
    let item: Omit<QueuedItem, 'pin'> & { devin?: ReturnType<typeof publicPin> } | undefined;
    const result = await change(id, draft => {
      const row = draft.items.find(entry => entry.id === itemId);
      if (!row) throw notFound();
      ensureFree(row, sending.get(id));
      if (row.scheduledTask || row.action || (row.pin && row.clientKey !== clientKey)) throw conflict('queued actions cannot be taken');
      settle(draft, id, row, 'taken');
      draft.items = draft.items.filter(entry => entry !== row);
      const payload = { ...row };
      delete payload.pin;
      item = isDevin(row) ? { ...payload, devin: publicPin(row, false) } : payload;
      return true;
    });
    return { ...result, item };
  };
  const takeAll = async (session: string | undefined) => {
    const id = requireSessionId(session);
    let items: QueuedItem[] = [];
    const result = await change(id, draft => {
      if (draft.items.some(isDevin)) throw conflict('Edit or send a Devin message individually.');
      items = draft.items.filter(item => !locked(item, sending.get(id)) && !item.action && !item.scheduledTask);
      draft.items = draft.items.filter(item => !items.includes(item));
      return items.length > 0;
    });
    return { ...result, items };
  };
  const clear = (session: string | undefined) => {
    const id = requireSessionId(session);
    return change(id, draft => {
      draft.items = draft.items.filter(item => {
        if (locked(item, sending.get(id))) return true;
        settle(draft, id, item, 'cancelled');
        return false;
      });
      return true;
    });
  };
  const reorder = (session: string | undefined, ids: string[]) => {
    const id = requireSessionId(session);
    return change(id, draft => {
      const order = queueOrder.safeParse(ids);
      const rows = new Map(draft.items.map(item => [item.id, item]));
      if (!order.success || order.data.length !== rows.size || new Set(order.data).size !== rows.size) throw new TypeError('itemIds must list every queued message exactly once');
      draft.items = order.data.map((itemID, index) => {
        const row = rows.get(itemID);
        if (!row) throw new TypeError('Queued message is missing');
        if (locked(row, sending.get(id)) && row !== draft.items[index]) throw conflict('message is being sent');
        return row;
      });
      return true;
    });
  };
  const send = async (session: string | undefined, itemId: string | undefined, body: z.output<typeof manualSend> | undefined) => {
    const id = requireSessionId(session);
    const request = manualSend.safeParse(body);
    const generation = epoch(id);
    await load();
    const queue = queues.get(id);
    const row = queue?.items.find(item => item.id === itemId);
    const pin = row?.pin;
    if (!row || !pin || !sameQueueDirectory(pin.directory, queue?.directory) || !request.success || request.data.clientKey !== row.clientKey
      || generation !== epoch(id) || pendingHold(id, row) || !connected()
      || !await trusted(nativeQueueDirectory(pin.directory)).catch(() => false)) throw conflict('Refresh the queue before sending.');
    const result = await change(id, draft => {
      if (generation !== epoch(id) || pendingHold(id, row) || !draft.items.includes(row)
        || !sameQueueDirectory(pin.directory, draft.directory) || !revisionValid(id, request.data.revision)
        || !connected() || sending.has(id) || draft.items.some(claimed) || pin.state.holdReason === 'waiting-publication') throw conflict('Refresh the queue before sending.');
      const fresh = pin.state.holdReason === 'stopped' || pin.state.holdReason === 'admission-refused';
      const messageID = fresh ? `msg_${randomUUID().replaceAll('-', '')}` : pin.messageID;
      draft.items = [{ ...row, pin: { ...pin, messageID, state: { phase: 'queued', leadMark: pin.state.leadMark } } }, ...draft.items.filter(entry => entry !== row)];
      return true;
    });
    if (generation !== epoch(id)) throw conflict('Refresh the queue before sending.');
    return result;
  };
  return { enqueue, receipt, remove, take, takeAll, clear, cancelEnqueue, reorder, send };
}
