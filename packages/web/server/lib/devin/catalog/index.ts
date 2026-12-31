import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { realpathSync } from 'node:fs';
import type { DevinCatalog, DevinChoice, DevinScope } from '@openchamber/sdk/devin';
import { z } from 'zod';
import { devinLaunch } from '../acp/launch.js';

export { confirmDevinConfig } from './confirm.js';

type TokenRates = { input: number; cachedInput: number; output: number };
export type LocalDevinCost = {
  input: number;
  cachedInput?: number;
  output: number;
  sidekick?: TokenRates;
};
export type LocalDevinFamily = { id: string; label: string; slug?: string; aliases: readonly string[] };
export type LocalDevinChoice = DevinChoice & {
  label: string;
  family?: LocalDevinFamily;
  context?: number;
  output?: number;
  cost?: LocalDevinCost;
};
export type LocalDevinCatalog = Omit<DevinCatalog, 'choices'> & { choices: readonly LocalDevinChoice[] };

type Discovery = { directory: string; cliPath: string; signal: AbortSignal };
const label = z.string().min(1).max(256).refine((text) => text === text.trim() && !/\p{Cc}/u.test(text));
const availability = z.object({ disabled: z.boolean().optional(), is_disabled: z.boolean().optional() });
const limit = z.number().int().positive().nullish();
const variant = availability.extend({
  model_uid: label, label, max_context_tokens: limit, max_output_tokens: limit,
  cost_summary: z.string().max(512).nullish(),
});
const listing = z.object({ families: z.array(availability.extend({
  family_uid: label, family_label: label, slug: label.nullish(), aliases: z.array(label).nullish(), variants: z.array(variant),
})) });

function digest(...values: string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function matchesDevinDirectory(directory: string, scope: DevinScope) {
  return scope.projectID === digest(realpathSync(directory));
}

function tokenRates(parts: readonly string[], sidekick: boolean): TokenRates | undefined {
  const start = sidekick ? 3 : 0;
  const rate = (offset: number, kind: string) => {
    const match = /^\$(\d+(?:\.\d+)?)\s*\/\s*1M (.+)$/iu.exec(parts[start + offset] ?? '');
    if (match?.[2]?.toLowerCase() !== (sidekick ? `sidekick ${kind}` : kind)) return;
    const price = Number(match[1]);
    if (Number.isFinite(price)) return price;
  };
  const input = rate(0, 'input');
  const cachedInput = rate(1, 'cached input');
  const output = rate(2, 'output');
  if (input !== undefined && cachedInput !== undefined && output !== undefined) return { input, cachedInput, output };
}

function rates(summary: string | null | undefined): LocalDevinCost | undefined {
  if (!summary) return;
  const parts = summary.split(/\s*[·•]\s*/u);
  if (parts.length === 2) {
    const match = /^\$(\d+(?:\.\d+)?)\s*\/\s*MTok In\s*[·•]\s*\$(\d+(?:\.\d+)?)\s*\/\s*MTok Out$/iu.exec(summary);
    if (!match) return;
    const input = Number(match[1]);
    const output = Number(match[2]);
    if (Number.isFinite(input) && Number.isFinite(output)) return { input, output };
  }
  if (parts.length !== 3 && parts.length !== 6) return;
  const lead = tokenRates(parts, false);
  if (!lead || parts.length === 3) return lead;
  const sidekick = tokenRates(parts, true);
  if (sidekick) return { ...lead, sidekick };
}

function parseCatalog(text: string, scope: DevinScope): LocalDevinCatalog {
  const result = listing.safeParse(JSON.parse(text));
  if (!result.success) throw new Error('Unsupported Devin model catalog.');
  const seen = new Set<string>();
  const choices: LocalDevinChoice[] = [];
  for (const family of result.data.families) {
    const group: LocalDevinFamily = { id: family.family_uid, label: family.family_label, aliases: family.aliases?.toSorted() ?? [] };
    if (family.slug) group.slug = family.slug;
    for (const item of family.variants) {
      const modelID = item.model_uid;
      if (seen.has(modelID)) throw new Error('Duplicate Devin model.');
      seen.add(modelID);
      if (family.disabled || family.is_disabled || item.disabled || item.is_disabled) continue;
      const suffix = item.label.slice(family.family_label.length);
      const aliases = item.label === family.family_label || item.label.startsWith(`${family.family_label} `)
        ? group.aliases.map((alias) => alias + suffix) : [];
      const choice: LocalDevinChoice = {
        name: item.label, label: item.label, aliases: [modelID, ...aliases], family: group,
        route: { providerID: 'devin', modelID: `local-${digest(JSON.stringify(scope), modelID, item.label)}` },
        config: { modelID, options: {} },
      };
      if (item.max_context_tokens != null) choice.context = item.max_context_tokens;
      if (item.max_output_tokens != null) choice.output = item.max_output_tokens;
      const cost = rates(item.cost_summary);
      if (cost) choice.cost = cost;
      choices.push(choice);
    }
  }
  return { scope, choices, revision: digest(...choices.map((choice) => JSON.stringify(choice)).sort()) };
}

function account(status: string) {
  const lines = status.split(/\r?\n/u).map((line) => line.trim());
  const emails = lines.filter((line) => line.startsWith('Email:'));
  const teams = lines.filter((line) => line.startsWith('Team ID:'));
  const email = emails[0]?.slice('Email:'.length).trim();
  const team = teams[0]?.slice('Team ID:'.length).trim();
  if (!lines.some((line) => /^Logged in\b/u.test(line)) || emails.length !== 1 || !email || teams.length > 1 || (teams.length && !team)) {
    throw new Error('Cannot identify the signed-in Devin account.');
  }
  return { accountID: digest(email), organizationID: team ? digest('team', team) : digest('personal', email) };
}

type Command = 'auth' | 'models';
export async function readDevinCatalog(directory: string, command: string, run: (operation: Command) => Promise<string>) {
  const before = account(await run('auth'));
  const text = await run('models');
  const after = account(await run('auth'));
  if (before.accountID !== after.accountID || before.organizationID !== after.organizationID) {
    throw new Error('Devin account changed during discovery.');
  }
  return parseCatalog(text, {
    ...before, machineID: digest(hostname(), command), projectID: digest(directory), runtime: 'local-acp',
  });
}

export async function loadDevinCatalog({ directory, cliPath, signal }: Discovery): Promise<LocalDevinCatalog> {
  const { command, env } = devinLaunch(cliPath, directory);
  try {
    return await readDevinCatalog(realpathSync(directory), command, (operation) => {
      signal.throwIfAborted();
      const args = operation === 'auth' ? ['auth', 'status'] : ['models', 'list', '--format', 'json'];
      return new Promise<string>((resolve, reject) => {
        const child = execFile(command, args, {
          cwd: directory, env, signal, windowsHide: true, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 21, encoding: 'utf8',
        }, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin?.end();
      });
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('Cannot read the local Devin catalog. Check CLI sign-in and version.');
  }
}
