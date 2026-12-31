import type { createAutoReviewRuntime } from '../auto-review/runtime.js';
import type { createScheduledTasksRuntime } from '../scheduled-tasks/runtime.js';
import { trustedQueueDirectory, type QueueHost } from './devin-queue.js';
import { createMessageQueueRuntime, type MessageQueueOptions } from './runtime.js';
import { createWakeRelease, type PublicationChecks } from './wake-release.js';

interface Host extends MessageQueueOptions, PublicationChecks {
  host: (directory: string) => QueueHost;
  isTrusted: (directory: string) => Promise<boolean>;
  review: ReturnType<typeof createAutoReviewRuntime>;
  scheduled: () => ReturnType<typeof createScheduledTasksRuntime>;
}

export function createHostMessageQueue(input: Host) {
  const { host, isTrusted, wake, review, scheduled } = input;
  const trusted = (directory: string) => trustedQueueDirectory(directory, () => host(directory), isTrusted);
  const { confirmPublication, blocked } = createWakeRelease(input, trusted, owner => queue.release(owner));
  const queue = createMessageQueueRuntime({
    ...input,
    devin: { trusted, blocked, generation: () => wake?.target()?.generation },
    isDeliveryHeld: id => review.holdsDelivery(id),
    deliveryHoldReady: review.startupLoad,
    beforeScheduledTaskSend: (...args) => scheduled().beforeScheduledTaskSend(...args),
    validateScheduledTaskTarget: (...args) => scheduled().validateTarget(...args),
    onScheduledTaskResult: (...args) => scheduled().onScheduledTaskResult(...args),
  });
  return { ...queue, confirmPublication };
}
