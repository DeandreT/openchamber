import type { createAutoReviewRuntime } from '../auto-review/runtime.js';
import type { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import type { createLaterPages } from '../openchamber-control/later-pages.js';
import type { createScheduledTasksRuntime } from '../scheduled-tasks/runtime.js';
import type { createWatchServer } from '../watch/server.js';
import { trustedQueueDirectory, type QueueHost } from './devin-queue.js';
import { createMessageQueueRuntime, type MessageQueueOptions } from './runtime.js';

interface Host extends MessageQueueOptions {
  host: (directory: string) => QueueHost;
  isTrusted: (directory: string) => Promise<boolean>;
  active: (id: string) => Promise<boolean>;
  pending: (id: string) => boolean;
  publication: () => {
    pages: ReturnType<typeof createLaterPages>;
    dispatch: ReturnType<typeof createDispatchResultsRuntime>;
    watch: ReturnType<typeof createWatchServer>;
  };
  review: ReturnType<typeof createAutoReviewRuntime>;
  scheduled: () => ReturnType<typeof createScheduledTasksRuntime>;
}

export function createHostMessageQueue({ host, isTrusted, active, pending, publication, review, scheduled, ...options }: Host) {
  return createMessageQueueRuntime({
    ...options,
    devin: {
      trusted: directory => trustedQueueDirectory(directory, () => host(directory), isTrusted),
      blocked: async id => {
        if (!await active(id)) return true;
        const { pages, dispatch, watch } = publication();
        await Promise.all([pages.load(), dispatch.load()]);
        return pending(id) || pages.snapshot(id).pages.some(page => page.status === 'open' || page.undelivered)
          || dispatch.pending().some(entry => !entry.remoteOwner && entry.parentSessionId === id)
          || Boolean(watch.reports.pendingChildren(id).length);
      },
    },
    isDeliveryHeld: id => review.holdsDelivery(id),
    deliveryHoldReady: review.startupLoad,
    beforeScheduledTaskSend: (...args) => scheduled().beforeScheduledTaskSend(...args),
    validateScheduledTaskTarget: (...args) => scheduled().validateTarget(...args),
    onScheduledTaskResult: (...args) => scheduled().onScheduledTaskResult(...args),
  });
}
