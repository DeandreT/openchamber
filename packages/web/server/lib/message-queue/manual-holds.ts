import { isPinned, type Pinned } from './devin-queue.js';
import type { QueuedItem } from './runtime.js';

type Reason = 'stopped' | 'selection-changed' | 'admission-refused';

export function manualOnly(item: QueuedItem) {
  const reason = item.pin?.state.holdReason;
  return reason === 'stopped' || reason === 'selection-changed' || reason === 'admission-refused';
}

export function createManualHolds() {
  const sessions = new Map<string, Map<string, Reason>>();
  const has = (id: string, item: QueuedItem) => sessions.get(id)?.has(item.id) ?? false;
  const requireHold = (id: string, item: Pinned, reason: Reason) => {
    if (item.pin.state.phase !== 'queued' || item.pin.state.holdReason === 'stopped') return;
    const rows = sessions.get(id) ?? new Map<string, Reason>();
    if (reason === 'stopped' || !rows.has(item.id)) rows.set(item.id, reason);
    sessions.set(id, rows);
  };
  const apply = (id: string, items: QueuedItem[]) => {
    const rows = sessions.get(id);
    if (!rows) return items;
    return items.map((item): QueuedItem => {
      const holdReason = rows.get(item.id);
      if (!holdReason || !isPinned(item) || item.pin.state.phase !== 'queued') return item;
      return { ...item, pin: { ...item.pin, state: { ...item.pin.state, holdReason } } };
    });
  };
  const reconcile = (id: string, items: QueuedItem[]) => {
    const rows = sessions.get(id);
    if (!rows) return;
    for (const [key, reason] of rows) {
      const item = items.find(row => row.id === key);
      if (!item || item.pin?.state.holdReason === reason) rows.delete(key);
    }
    if (!rows.size) sessions.delete(id);
  };
  const needsWrite = (id: string, head: QueuedItem) => has(id, head) || (manualOnly(head) && sessions.has(id));
  return { has, requireHold, apply, reconcile, needsWrite };
}
