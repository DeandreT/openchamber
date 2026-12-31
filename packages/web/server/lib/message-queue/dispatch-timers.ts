import { isPinned } from './devin-queue.js';
import { manualOnly } from './manual-holds.js';
import type { QueuedItem, SessionQueue } from './runtime.js';

interface Options {
  queues: ReadonlyMap<string, SessionQueue>;
  dispatchQuietMs: number;
  available: () => boolean;
  pendingWrite: () => Promise<void>;
  needsWrite: (id: string, head: QueuedItem) => boolean;
  tick: (sessionId: string) => Promise<void>;
}

export function createDispatchTimers({ queues, dispatchQuietMs, available, pendingWrite, needsWrite, tick }: Options) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearTimer = (sessionId: string) => {
    const existing = timers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      timers.delete(sessionId);
    }
  };
  const armDispatch = (sessionId: string, delayMs = dispatchQuietMs) => {
    const head = queues.get(sessionId)?.items[0];
    if (!head || !available() || (manualOnly(head) && !needsWrite(sessionId, head))) return;
    clearTimer(sessionId);
    const timer = setTimeout(() => pendingWrite().then(() => {
      if (timers.get(sessionId) !== timer) return;
      timers.delete(sessionId);
      return tick(sessionId);
    }).catch(error => {
      console.warn('[message-queue] dispatch tick failed:', error?.message ?? error);
    }), Math.max(0, delayMs));
    timer.unref?.();
    timers.set(sessionId, timer);
  };
  const afterEdit = (id: string, before: SessionQueue | undefined, items: QueuedItem[]) => {
    const head = items[0];
    const previous = before?.items[0];
    if (!head || manualOnly(head)) clearTimer(id);
    else if (head.id !== previous?.id) armDispatch(id);
    else if (isPinned(head)) {
      if (head !== previous && !head.pin.state.holdReason) armDispatch(id);
    } else if (items.length > (before?.items.length ?? 0)) armDispatch(id);
  };
  return {
    armDispatch, clearTimer, afterEdit,
    has: (id: string) => timers.has(id),
    get size() { return timers.size; },
    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
