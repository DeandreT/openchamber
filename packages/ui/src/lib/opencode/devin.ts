import { z } from 'zod';
import { isVSCodeRuntime } from '@/lib/desktop';
import { isSpaceDirectoryStopped } from '@/lib/spaces/spaces-store';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { opencodeClient } from './client';
import type { Model, Provider } from './model';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const route = z.string().regex(/^local-[0-9a-f]{64}$/);
const label = z.string().min(1).max(256).refine(text => text.trim() === text && !/\p{Cc}/u.test(text));
const price = z.number().nonnegative();
const rates = z.strictObject({ input: price, cachedInput: price, output: price });
const display = z.strictObject({ modelID: route, label });
export const retryBinding = z.strictObject({
  version: z.literal(1), sessionID: z.string(), messageID: z.string(), modelID: route, agent: z.string(), revision: digest,
});
const choice = display.extend({
  family: z.strictObject({ id: digest, label }).optional(),
  context: z.int().positive().optional(),
  output: z.int().positive().optional(),
  cost: rates.extend({ cachedInput: price.optional(), sidekick: rates.optional() }).optional(),
});
const picker = z.strictObject({ version: z.literal(1), revision: digest, choices: z.array(choice) });
const confirmation = z.strictObject({ version: z.literal(1), confirmed: display.nullable() });
const managedPackage = 'aisdk:openchamber-devin';

export type DevinPickerChoice = z.infer<typeof choice>;
type DevinDisplay = z.infer<typeof display>;
type ReadResult<T> = { status: 'ready'; data: T } | { status: 'unavailable' };

async function readDisplay<T>(directory: string, method: 'picker' | 'confirmed' | 'selected' | 'queueIntent', input: Record<string, string>, schema: z.ZodType<T>): Promise<T | null> {
  if (!directory.trim() || isVSCodeRuntime() || isSpaceDirectoryStopped(directory)) return null;
  const current = captureRuntimeInstance();
  const client = opencodeClient.getScopedSdkClient(directory);
  try {
    const result = await client.rpc.call({ rpcID: 'openchamber.devin', method, input: { version: 1, ...input } }, { signal: AbortSignal.timeout(5000) });
    if (!current() || isSpaceDirectoryStopped(directory) || client !== opencodeClient.getScopedSdkClient(directory)) return null;
    return schema.parse(result.output);
  } catch {
    return null;
  }
}

const selected = z.strictObject({ version: z.literal(1), revision: digest, selected: display });

export function readDevinQueueIntent(directory: string, sessionID: string, agent: string, modelID: string, revision: string) {
  return readDisplay(directory, 'queueIntent', { sessionID, agent, modelID, revision }, selected);
}

export function readSelectedDevinModel(directory: string, sessionID: string) {
  return readDisplay(directory, 'selected', { sessionID }, selected);
}

export async function readDevinPicker(directory: string, provider: Provider, models: readonly Model[]) {
  const unavailable = { status: 'unavailable' } as const;
  if (provider.id !== 'devin' || provider.activation !== 'enabled' || provider.package !== managedPackage) return unavailable;
  const offered = models.filter(model => model.enabled && model.providerID === provider.id && model.type !== 'image'
    && model.package === managedPackage && model.id === model.modelID && route.safeParse(model.id).success && !model.variants.length);
  if (!offered.length || new Set(offered.map(model => model.id)).size !== offered.length) return unavailable;
  const result = await readDisplay(directory, 'picker', {}, picker);
  if (!result) return unavailable;
  const choices = new Map(result.choices.map(item => [item.modelID, item]));
  if (choices.size !== result.choices.length) return unavailable;
  const data = offered.flatMap(model => {
    const devin = choices.get(model.id);
    return devin && devin.label === model.name ? [{ ...model, devin }] : [];
  });
  return { status: 'ready' as const, revision: result.revision, data };
}

export async function readConfirmedDevinTurn(directory: string, sessionID: string, userMessageID: string, activeChoice: () => DevinPickerChoice | undefined): Promise<ReadResult<DevinDisplay | null>> {
  const requested = activeChoice();
  if (!requested) return { status: 'unavailable' };
  const result = await readDisplay(directory, 'confirmed', { sessionID, messageID: userMessageID }, confirmation);
  if (!result || activeChoice() !== requested) return { status: 'unavailable' };
  const { confirmed } = result;
  if (confirmed && (confirmed.modelID !== requested.modelID || confirmed.label !== requested.label)) return { status: 'unavailable' };
  return { status: 'ready', data: confirmed };
}
