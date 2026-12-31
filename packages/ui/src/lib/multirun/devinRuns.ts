import { formatMessage, useI18nStore } from '@/lib/i18n/store';
import { normalizePath } from '@/lib/pathNormalization';
import { requireDevinRoute } from '@/sync/devin-send';

export class DevinRunDirectoryError extends Error {
  constructor() {
    super(formatMessage(useI18nStore.getState().dictionary, 'chat.devin.sameFolder'));
  }
}

export function requireRunDirectory(source: string, destination: string, isolated: boolean) {
  if (isolated || !source || normalizePath(source) !== normalizePath(destination)) throw new DevinRunDirectoryError();
}

export async function checkRunModels(directory: string, models: readonly { providerID: string; modelID: string; variant?: string }[]) {
  const checked = new Set<string>();
  for (const model of models) {
    if (model.providerID !== 'devin') continue;
    const key = JSON.stringify([model.modelID, model.variant]);
    if (checked.has(key)) continue;
    await requireDevinRoute(directory, { providerID: model.providerID, id: model.modelID, variant: model.variant });
    checked.add(key);
  }
}
