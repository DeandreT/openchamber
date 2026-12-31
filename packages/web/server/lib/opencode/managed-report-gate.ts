import type { OpenCodeClient } from '@opencode/client';
import path from 'node:path';
import { z } from 'zod';
import { isString } from '../shared/object-guards.js';
import { REPORT_TOOL } from '../openchamber-control/actions.js';
import type { ManagedRule } from './managed-plugin-config.js';

const sources = new Map<string, string | undefined>();

export const reportGate = (rule: ManagedRule) =>
  rule.action === REPORT_TOOL && rule.resource === '*' && rule.effect === 'deny';

export function hasInlineReportDeny(content: string | undefined) {
  const rule = z.object({ action: z.literal(REPORT_TOOL), resource: z.literal('*'), effect: z.literal('deny') });
  const input = z.object({ permissions: z.array(z.unknown()).optional() }).safeParse(JSON.parse(content ?? '{}'));
  return !input.success || input.data.permissions?.some(value => rule.safeParse(value).success);
}

export function registerManagedReportGate(plugin: string, file?: string) {
  const key = path.normalize(plugin);
  sources.set(key, file && path.normalize(file));
  return () => sources.delete(key);
}

export function hasManagedReportGate(config: Awaited<ReturnType<OpenCodeClient['config']['get']>>) {
  const gates = config.filter(entry => entry.type === 'document' && entry.info.permissions?.some(reportGate));
  const entry = gates[0];
  if (gates.length !== 1 || entry?.type !== 'document' || entry.info.permissions?.filter(reportGate).length !== 1) return false;
  const file = entry.path && path.normalize(entry.path);
  return entry.info.plugins?.some(plugin => {
    if (!isString(plugin)) return false;
    const key = path.normalize(plugin);
    return sources.has(key) && sources.get(key) === file;
  }) ?? false;
}
