import { z } from 'zod';
import { devinUnavailable } from '@/lib/opencode/devin-unavailable';
import type { QueuedMessage } from './messageQueueItem';

const prefix = 'openchamber.devin.queue.v1:';
const operation = z.object({
    runtimeKey: z.string().min(1), directory: z.string().min(1), sessionId: z.string().min(1),
    clientKey: z.string().min(1), createdAt: z.number(), text: z.string().min(1), label: z.string().min(1),
    modelID: z.string().regex(/^local-[0-9a-f]{64}$/), agent: z.string().min(1), devinRevision: z.string().regex(/^[0-9a-f]{64}$/),
    variant: z.literal('default').optional(),
});
export type QueueOperation = z.infer<typeof operation>;

export function unresolvedOperations(runtimeKey: string) {
    const entries: QueueOperation[] = [];
    if (!globalThis.window) return entries;
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const raw = storage.getItem(key);
        if (!raw) continue;
        const entry = operation.parse(JSON.parse(raw));
        if (entry.runtimeKey === runtimeKey && key === prefix + entry.clientKey) entries.push(entry);
    }
    return entries;
}

export function assertNoPendingQueue(runtimeKey: string, sessionId: string, text: string) {
    if (unresolvedOperations(runtimeKey).some(item => item.sessionId === sessionId && item.text.trim() === text.trim())) throw devinUnavailable();
}

export function beginOperation(entry: QueueOperation) {
    const pending = unresolvedOperations(entry.runtimeKey);
    if (pending.length >= 50 || pending.some(item => item.sessionId === entry.sessionId && item.text.trim() === entry.text.trim())) throw devinUnavailable();
    const value = JSON.stringify(operation.parse(entry));
    const key = prefix + entry.clientKey;
    window.localStorage.setItem(key, value);
    try {
        if (window.localStorage.getItem(key) !== value) throw devinUnavailable();
    } catch (error) {
        window.localStorage.removeItem(key);
        throw error;
    }
}

export function hasOperation(clientKey: string) {
    return window.localStorage.getItem(prefix + clientKey) !== null;
}

export function finishOperation(clientKey: string) {
    window.localStorage.removeItem(prefix + clientKey);
}

export function pendingMessage(entry: QueueOperation, phase: 'pending' | 'unknown'): QueuedMessage {
    const { clientKey, text, label, createdAt, agent, modelID, devinRevision, variant } = entry;
    return {
        id: clientKey, clientKey, text, content: text, createdAt,
        sendConfig: { providerID: 'devin', agent, modelID, devinRevision, variant },
        devin: { label, phase, holdReason: phase === 'pending' ? 'checking-admission' : 'outcome-unknown',
            canEdit: false, canSend: false, canRemove: true, canReorder: false },
    };
}

export const isPendingOperation = (row: QueuedMessage) => row.devin?.phase === 'pending' || row.devin?.phase === 'unknown';

export function unresolvedQueueText(rows: readonly QueuedMessage[], text: string) {
    const draft = text.trim();
    if (!draft) return;
    for (const row of rows) {
        const pin = row.devin;
        if (!pin || row.text.trim() !== draft) continue;
        if (pin.phase === 'unknown' || pin.holdReason === 'outcome-unknown') return 'unknown';
        if (pin.phase === 'pending' || pin.phase === 'claimed' || pin.holdReason === 'checking-admission') return 'checking';
    }
}

export function overlayPending(queue: QueuedMessage[], previous: QueuedMessage[] = [], confirmedKey?: string) {
    const pending = new Map<string, QueuedMessage>();
    for (const row of previous) {
        if (!row.clientKey || row.clientKey === confirmedKey || !isPendingOperation(row) || !row.devin) continue;
        pending.set(row.clientKey, row.devin.canRemove ? row : { ...row, devin: { ...row.devin, canRemove: true,
            holdReason: row.devin.phase === 'pending' ? 'checking-admission' : 'outcome-unknown' } });
    }
    if (!pending.size) return queue;
    const visible = queue.map(row => {
        if (!row.clientKey) return row;
        const operation = pending.get(row.clientKey);
        if (!operation?.devin) return row;
        pending.delete(row.clientKey);
        if (row.devin?.phase !== 'claimed') return operation;
        return { ...operation, devin: { ...operation.devin, canRemove: false, holdReason: row.devin.holdReason } };
    });
    return [...visible, ...pending.values()];
}
