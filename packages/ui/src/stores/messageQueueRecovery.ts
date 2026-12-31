import type { QueuedMessage } from './messageQueueItem';
import { mergeStoredQueue } from './messageQueuePanels';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';

type Rows = Record<string, QueuedMessage[]>;

export function createRecoveryPersistence<S extends { quarantinedLegacyMessages: Rows }>(name: string, read: (stored: string) => S | null) {
    let baseline: Rows = {};
    let writing: Rows = {};
    const storage = createDeferredSafeJSONStorage<S>({
        mergeWithStored(pending, stored) {
            const current = stored === null ? {} : read(stored)?.quarantinedLegacyMessages;
            if (!current) throw new Error('Cannot merge unreadable queue recovery data');
            writing = pending.state.quarantinedLegacyMessages;
            for (const key of new Set([...Object.keys(baseline), ...Object.keys(writing)])) {
                if (baseline[key] !== writing[key]) mergeStoredQueue(current, key, baseline[key], writing[key]);
            }
            return { ...pending, state: { ...pending.state, quarantinedLegacyMessages: current } };
        },
    }, () => {
        const disk = window.localStorage;
        return {
            getItem: key => disk.getItem(key),
            removeItem: key => disk.removeItem(key),
            setItem(key, value) {
                disk.setItem(key, value);
                baseline = writing;
            },
        };
    });
    return {
        storage,
        onRehydrateStorage: () => {
            if (storage?.hasPendingWrite(name)) return;
            return (loaded?: S) => {
                if (loaded) baseline = loaded.quarantinedLegacyMessages;
            };
        },
    };
}

const recoveryId = (id: string) => `recovery:${id}`;
export const isRecoveryId = (id: string) => id.startsWith('recovery:');

export function retainForRecovery(rows: Rows, key: string, message: QueuedMessage) {
    const existing = rows[key] ?? [];
    const id = message.recoveryOnly ? message.id : recoveryId(message.id);
    if (existing.some(row => row.id === id)) return rows;
    const { devin: _status, clientKey: _key, ...draft } = message;
    return { ...rows, [key]: [...existing, { ...draft, id, recoveryOnly: true as const }] };
}

export function restoreRecoveryRows(queued: Rows, held: Rows, serverOwned: boolean) {
    let quarantinedLegacyMessages: Rows = {};
    for (const [key, queue] of Object.entries(held)) {
        for (const message of queue) quarantinedLegacyMessages = retainForRecovery(quarantinedLegacyMessages, key, message);
    }
    const queuedMessages: Rows = {};
    for (const [key, queue] of Object.entries(queued)) {
        const heldIds = new Set(quarantinedLegacyMessages[key]?.map(row => row.id));
        for (const message of queue) {
            if (heldIds.has(recoveryId(message.id))) continue;
            if (message.recoveryOnly || message.devin || message.sendConfig?.providerID === 'devin' || (serverOwned && !message.sendConfig)) {
                quarantinedLegacyMessages = retainForRecovery(quarantinedLegacyMessages, key, message);
            } else {
                (queuedMessages[key] ??= []).push(message);
            }
        }
    }
    return { queuedMessages, quarantinedLegacyMessages };
}

export function removeRecoveryRow(rows: Rows, key: string, id: string) {
    const remaining = rows[key]?.filter(row => row.id !== id);
    if (remaining?.length) return { ...rows, [key]: remaining };
    const next = { ...rows };
    delete next[key];
    return next;
}
