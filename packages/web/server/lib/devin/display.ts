import { z } from 'zod';

const version = z.literal(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const label = z.string().min(1).max(256).refine(text => text.trim() === text && !/\p{Cc}/u.test(text));
export const devinModelID = z.string().regex(/^local-[a-f0-9]{64}$/u);
const display = z.strictObject({ modelID: devinModelID, label });
const rate = z.number().nonnegative();
const rates = z.strictObject({ input: rate, cachedInput: rate, output: rate });
const choice = display.extend({
  family: z.strictObject({ id: digest, label }).optional(),
  context: z.int().positive().optional(), output: z.int().positive().optional(),
  cost: rates.extend({ cachedInput: rate.optional(), sidekick: rates.optional() }).optional(),
});
export type DisplayChoice = z.output<typeof choice>;
const identifier = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_-]+$/u);
const worker = z.strictObject({ id: identifier, role: label, agent: label, override: label.optional() });
const resolvedWorker = display.extend({ id: identifier, revision: digest, bindingID: digest });
export type ResolvedDevinWorker = z.output<typeof resolvedWorker>;
export const workerBinding = z.strictObject({
  version, ownerID: identifier, sessionID: identifier, messageID: identifier, agent: label,
  modelID: devinModelID, revision: digest, workerID: identifier, bindingID: digest, fence: identifier.optional(),
});
export type DevinWorkerBinding = z.output<typeof workerBinding>;
const queueIntent = workerBinding.pick({ version: true, sessionID: true, agent: true, modelID: true, revision: true });
export const queueTerminal = z.enum(['complete', 'empty', 'refusal', 'cancelled']);
export type QueueTerminal = z.output<typeof queueTerminal>;
const selection = z.strictObject({ version, revision: digest, selected: display });
export const pickerRPC = {
  id: 'openchamber.devin', events: {}, methods: {
    resolveWorkers: {
      input: z.strictObject({ version, ownerID: identifier, workers: z.array(worker).min(1).max(200), inherited: label, roles: z.record(label, label).optional() }),
      output: z.discriminatedUnion('ok', [
        z.strictObject({ version, ok: z.literal(true), workers: z.array(resolvedWorker) }),
        z.strictObject({ version, ok: z.literal(false), reason: label, alternatives: z.array(display) }),
      ]),
    },
    bindWorker: { input: workerBinding, output: z.strictObject({ version, bound: z.literal(true) }) },
    picker: {
      input: z.strictObject({ version }),
      output: z.strictObject({ version, revision: digest, choices: z.array(choice) }),
    },
    selected: {
      input: z.strictObject({ version, sessionID: identifier }),
      output: selection,
    },
    queueIntent: { input: queueIntent, output: selection },
    queueOutcome: {
      input: queueIntent.extend({ messageID: identifier }),
      output: z.strictObject({ version, messageID: identifier, status: z.union([queueTerminal, z.enum(['unknown', 'stopped'])]) }),
    },
    confirmed: {
      input: z.strictObject({ version, sessionID: identifier, messageID: identifier }),
      output: z.strictObject({ version, confirmed: display.nullable() }),
    },
  },
};
