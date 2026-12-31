import { isPinned, sameQueueDirectory, type createDevinQueue, type Pin, type Pinned } from './devin-queue.js';
import { settle, type Change } from './queue-edits.js';
import type { SessionQueue } from './runtime.js';
import { manualOnly, type createManualHolds } from './manual-holds.js';

interface Options {
  managed: ReturnType<typeof createDevinQueue>;
  manualHolds: ReturnType<typeof createManualHolds>;
  change: Change;
  queues: Map<string, SessionQueue>;
  idle: (id: string, directory: string, strict: boolean) => Promise<boolean | null>;
  available: (id: string) => boolean;
  epoch: (id: string) => number;
  arm: (id: string, delay?: number) => void;
  sent: (id: string) => void;
}

const withState = (item: Pinned, state: Pin['state']): Pinned => ({
  ...item, pin: { ...item.pin, state: { leadMark: item.pin.state.leadMark, ...state } },
});

export function createPinnedDelivery({ managed, manualHolds, change, queues, idle, available, epoch, arm, sent }: Options) {
  const checking = new Set<string>();
  const again = new Set<string>();
  const delays = new WeakMap<Pinned, number>();
  const recheck = (id: string, head: Pinned, current: Pinned) => {
    if (!available(id) || queues.get(id)?.items[0] !== current) return;
    const delay = Math.min(60_000, (delays.get(head) ?? 1_000) * 2);
    delays.set(current, delay);
    again.delete(id);
    arm(id, delay);
  };
  const hold = async (id: string, reason?: 'stopped' | 'disconnected') => {
    try {
      await change(id, draft => {
        let modified = false;
        draft.items = draft.items.map(item => {
          if (!isPinned(item) || item.pin.state.phase === 'claimed') return item;
          if (reason === 'stopped') manualHolds.requireHold(id, item, reason);
          if (manualHolds.has(id, item)) modified = true;
          else if (reason === 'disconnected' && !item.pin.state.holdReason) {
            modified = true;
            return withState(item, { phase: 'queued', holdReason: reason });
          }
          return item;
        });
        return modified;
      });
    } catch (error) {
      const head = queues.get(id)?.items[0];
      if (head && isPinned(head) && manualHolds.needsWrite(id, head)) recheck(id, head, head);
      throw error;
    }
  };
  type Transition = Pinned | 'delivered';
  const pending = new WeakMap<Pinned, { next: Transition; generation: number }>();
  const persist = async (id: string, head: Pinned, next: Transition, valid = () => true) => {
    const generation = epoch(id);
    let applied = false;
    try {
      await change(id, draft => {
        if (!valid() || draft.items[0] !== head || manualHolds.has(id, head)) return false;
        if (next === 'delivered') {
          settle(draft, id, head, 'delivered');
          draft.items.shift();
        } else draft.items[0] = next;
        applied = true;
        return true;
      });
    } catch (error) {
      if (next === 'delivered' || head.pin.state.phase === 'claimed' || next.pin.state.phase === 'queued') {
        pending.set(head, { next, generation });
      }
      recheck(id, head, head);
      throw error;
    }
    pending.delete(head);
    if (applied && next === 'delivered') sent(id);
  };
  const replace = async (id: string, head: Pinned, state: Pin['state'], valid = () => true) => {
    const next = withState(head, state);
    await persist(id, head, next, valid);
    return next;
  };
  const reconcile = async (id: string, directory: string, head: Pinned) => {
    const outcome = await managed.reconcile(id, directory, head).catch(() => 'outcome-unknown' as const);
    if (!available(id)) return;
    if (outcome === 'delivered') {
      await persist(id, head, 'delivered');
    } else if (outcome === 'stopped' || outcome === 'admission-refused') {
      await replace(id, head, { phase: 'queued', holdReason: outcome });
    } else {
      const current = head.pin.state.holdReason === outcome ? head : await replace(id, head, { phase: 'claimed', holdReason: outcome });
      recheck(id, head, current);
    }
  };
  const run = async (id: string, directory: string, head: Pinned) => {
    if (manualHolds.has(id, head)) return hold(id);
    const retry = pending.get(head);
    if (retry) {
      const { next, generation } = retry;
      if (next === 'delivered') return persist(id, head, next);
      const reason = next.pin.state.holdReason;
      if (reason === 'waiting-publication' && generation !== epoch(id)) {
        await replace(id, head, { phase: 'queued', holdReason: 'stopped' });
        return;
      }
      await persist(id, head, next);
      if (!available(id) || queues.get(id)?.items[0] !== next) return;
      if (next.pin.refusedID !== head.pin.refusedID) {
        return reconcile(id, directory, next);
      }
      if (next.pin.state.phase === 'claimed' || reason === 'waiting-publication' || reason === 'disconnected') recheck(id, head, next);
      return;
    }
    const state = head.pin.state;
    if (state.phase === 'claimed') return reconcile(id, directory, head);
    if (manualOnly(head)) return;
    const start = epoch(id);
    const valid = () => available(id) && start === epoch(id) && sameQueueDirectory(queues.get(id)?.directory, directory);
    const ready = await idle(id, directory, true);
    if (!valid() || queues.get(id)?.items[0] !== head) return;
    if (ready === false) return;
    const dispatch = ready === null ? 'disconnected' : await managed.prepare(id, directory, head).catch(() => 'selection-changed' as const);
    if (!valid() || dispatch === 'busy') return;
    if (dispatch === 'selection-changed' || dispatch === 'admission-refused') {
      if (queues.get(id)?.items.includes(head)) {
        manualHolds.requireHold(id, head, dispatch);
        await hold(id);
      }
      return;
    }
    if (dispatch === 'disconnected' || dispatch === 'waiting-publication') {
      const current = state.holdReason === dispatch ? head : await replace(id, head, { phase: 'queued', holdReason: dispatch }, valid);
      if (valid()) recheck(id, head, current);
      return;
    }
    const claim = await replace(id, head, { phase: 'claimed', holdReason: 'checking-admission' }, valid);
    if (queues.get(id)?.items[0] !== claim) return;
    const blocked = await dispatch.blocked().catch(() => true);
    if (queues.get(id)?.items[0] !== claim) return;
    if (!valid() || blocked) {
      const current = await replace(id, claim, { phase: 'queued', holdReason: valid() ? 'waiting-publication' : 'stopped' });
      if (valid() && blocked) recheck(id, head, current);
      return;
    }
    if (await dispatch.send()) {
      const refused = { ...claim, pin: { ...claim.pin, refusedID: claim.pin.messageID } };
      await persist(id, claim, refused);
      if (available(id) && queues.get(id)?.items[0] === refused) await reconcile(id, directory, refused);
    } else if (available(id)) await reconcile(id, directory, claim);
  };
  const tick = async (id: string, directory: string, head: Pinned) => {
    if (checking.has(id)) {
      again.add(id);
      return;
    }
    checking.add(id);
    try { await run(id, directory, head); }
    finally {
      checking.delete(id);
      if (again.delete(id)) arm(id);
    }
  };
  return { tick, hold };
}
