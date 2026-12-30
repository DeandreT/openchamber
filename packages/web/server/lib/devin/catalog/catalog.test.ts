import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { resolveDevinSelection, revalidateDevinSelection, type DevinBinding } from '@openchamber/sdk/devin';
import { describe, expect, it } from 'vitest';
import { confirmDevinConfig, loadDevinCatalog, readDevinCatalog } from './index.js';

const signedIn = 'Logged in (via Devin).\nUser:\n  Email: fixture@example.invalid\nAccount:\n  Team ID: fixture-team';
const neon = {
  model_uid: 'variant-xh', label: 'Gemini 4 Neon XHigh', max_context_tokens: 100000,
  max_output_tokens: 8000, cost_summary: '$1.25 / MTok In · $5 / MTok Out',
};
const low = { model_uid: 'MODEL_PRIVATE_2', label: 'Gemini 4 Neon Low', cost_summary: '10 ACUs' };
const family = { family_label: 'Gemini 4 Neon', family_uid: 'gemini-4-neon', aliases: ['gemini'] };
const listing = (variants: readonly object[]) => JSON.stringify({ families: [{ ...family, variants }] });
const text = listing([neon, low]);
const discover = (json = text, status = signedIn, cwd = 'project') => readDevinCatalog(cwd, 'cli', async (op) => op === 'auth' ? status : json);
const allow = () => true;

function select(id: string, currentValue: string, options: string[], category = id): SessionConfigOption {
  return { id, name: id, currentValue, category, type: 'select', options: options.map((value) => ({ value, name: value })) };
}
const model = (id = neon.model_uid) => select('model', id, [neon.model_uid, low.model_uid]);
const mode = (id = 'ask') => select('mode', id, ['ask', 'bypass']);
const effort = (id: string) => select('thinking', id, ['med', 'high'], 'thought_level');
const speed = (id: string) => select('fast', id, ['off', 'on'], 'speed');
const sidekick = (id: string) => select('sidekick', id, ['one', 'two'], 'model_config');
const noChange = async (): Promise<SessionConfigOption[]> => { throw new Error('Unexpected setter'); };

async function requested(): Promise<DevinBinding> {
  const catalog = await discover();
  const result = resolveDevinSelection(catalog, { text: 'use gemini neon xhigh subagents' }, allow);
  if (!result.ok) throw new Error(result.reason);
  return result.binding;
}

describe('local Devin discovery', () => {
  it('uses only status and JSON listing in a fixture CLI, without sending a prompt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devin-catalog-'));
    try {
      await writeFile(join(directory, 'auth'), `if (process.argv.slice(2).join(' ') !== 'status') process.exit(2); console.log(${JSON.stringify(signedIn)});`);
      await writeFile(join(directory, 'models'), `if (process.argv.slice(2).join(' ') !== 'list --format json') process.exit(2); console.log(${JSON.stringify(text)});`);
      const controller = new AbortController();
      const launch = { directory, cliPath: process.execPath, signal: controller.signal };
      const catalog = await loadDevinCatalog(launch);
      expect(catalog.choices.map(({ config }) => config.modelID)).toEqual([neon.model_uid, low.model_uid]);
      expect(JSON.stringify(catalog)).not.toContain('fixture');
      await writeFile(join(directory, 'auth'), `console.log('Not logged in'); process.exit(0);`);
      await writeFile(join(directory, 'models'), `require('node:fs').writeFileSync('listed', 'yes');`);
      await expect(loadDevinCatalog(launch)).rejects.toThrow(/^Cannot read the local Devin catalog/);
      expect(await readdir(directory)).not.toContain('listed');
      await writeFile(join(directory, 'auth'), `console.error('private fixture message'); process.exit(1);`);
      await expect(loadDevinCatalog(launch)).rejects.toThrow(/^Cannot read the local Devin catalog/);
      controller.abort();
      await expect(loadDevinCatalog(launch)).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('routes listed variants unchanged and preserves only known token rates', async () => {
    const catalog = await discover(listing([neon, low, { model_uid: 'blocked', label: 'Unavailable', disabled: true }]));
    expect(catalog.choices).toHaveLength(2);
    const [high, other] = catalog.choices;
    if (!high || !other) throw new Error('Expected both listed variants');
    expect(high).toMatchObject({ label: neon.label, context: 100000, output: 8000, cost: { input: 1.25, output: 5 } });
    expect(other.cost).toBeUndefined();
    expect(high.route.modelID).not.toBe(other.route.modelID);
    expect((await requested()).config).toEqual({ modelID: neon.model_uid, options: {} });
    expect(resolveDevinSelection(catalog, { text: 'gemini low' }, allow)).toMatchObject({ ok: true, binding: { route: other.route } });
    expect(resolveDevinSelection(catalog, { text: 'Gemini Neon High' }, allow).ok).toBe(false);
  });

  it('keeps family metadata and separate lead and sidekick rates on exact CLI variants', async () => {
    const summary = '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output';
    const gemini = { model_uid: 'gemini-4-neon-xhigh', label: neon.label, cost_summary: summary };
    const fusion = {
      model_uid: 'fusion-gemini-4-neon-xhigh-sidekick-swe-2-1-medium', label: 'Fusion (Gemini 4 Neon XHigh + SWE-2.1 Medium)',
      cost_summary: `${summary} · $0.5 / 1M Sidekick input · $0.05 / 1M Sidekick cached input · $2.5 / 1M Sidekick output`,
    };
    const fast = {
      model_uid: 'fixture-fast', label: 'Claude Opus 5.5 XHigh Fast',
      cost_summary: '$8 / 1M Input · $0.4 / 1M Cached input · $40 / 1M Output',
    };
    const catalog = await discover(JSON.stringify({ families: [
      { ...family, slug: 'neon', variants: [gemini] },
      { family_uid: 'fusion', family_label: 'Fusion', variants: [fusion] },
      { family_uid: 'opus', family_label: 'Claude Opus 5.5', variants: [fast] },
      { family_uid: 'Adaptive', family_label: 'Adaptive', variants: [{ model_uid: 'adaptive', label: 'Adaptive' }] },
    ] }));
    const lead = { input: 3, cachedInput: 0.15, output: 15 };
    expect(catalog.choices.map(({ cost }) => cost)).toEqual([
      lead, { ...lead, sidekick: { input: 0.5, cachedInput: 0.05, output: 2.5 } },
      { input: 8, cachedInput: 0.4, output: 40 }, undefined,
    ]);
    expect(catalog.choices[0]?.family).toEqual({ id: family.family_uid, label: family.family_label, slug: 'neon', aliases: ['gemini'] });
    expect(catalog.choices[1]?.config).toEqual({ modelID: fusion.model_uid, options: {} });
    expect(catalog.choices[3]?.family?.id).toBe('Adaptive');
    for (const key of ['context', 'output', 'cost']) expect(catalog.choices[3]).not.toHaveProperty(key);
    expect(resolveDevinSelection(catalog, { text: 'use gemini neon xhigh subagents' }, allow))
      .toMatchObject({ ok: true, binding: { config: { modelID: gemini.model_uid } } });
    const repriced = await discover(listing([{ ...gemini, cost_summary: '$0 / 1M Input · $0 / 1M Cached input · $1 / 1M Output' }]));
    expect(repriced.choices[0]?.route).toEqual(catalog.choices[0]?.route);
    expect(repriced.choices[0]?.cost).toEqual({ input: 0, cachedInput: 0, output: 1 });
  });

  it('leaves unrecognized or incomplete price summaries unpriced', async () => {
    const lead = '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output';
    for (const cost_summary of [
      '$3 / 1M Input · $15 / 1M Output', lead.replace('Cached input', 'Cached write'), lead.replace('1M', '1K'),
      `${lead} · $0.5 / 1M Sidekick input`, `${lead} · ${lead}`, `${lead} · 2 ACUs`,
    ]) {
      const catalog = await discover(listing([{ ...neon, cost_summary }]));
      expect(catalog.choices[0]).not.toHaveProperty('cost');
    }
  });

  it('keeps bindings valid when family aliases reorder but rejects renamed aliases', async () => {
    const withAliases = (aliases: string[]) => discover(JSON.stringify({ families: [{ ...family, aliases, variants: [neon, low] }] }));
    const original = await withAliases(['nova', 'aurora']);
    const reordered = await withAliases(['aurora', 'nova']);
    expect(reordered.revision).toBe(original.revision);
    const selected = resolveDevinSelection(original, { text: 'nova XHigh' }, allow);
    if (!selected.ok) throw new Error(selected.reason);
    expect(selected.binding.config.modelID).toBe(neon.model_uid);
    expect(resolveDevinSelection(reordered, { text: 'aurora XHigh' }, allow)).toMatchObject({ ok: true, binding: selected.binding });
    expect(revalidateDevinSelection(reordered, selected.binding, allow).ok).toBe(true);
    const renamed = await withAliases(['aurora', 'luna']);
    expect(revalidateDevinSelection(renamed, selected.binding, allow)).toMatchObject({ ok: false, reason: 'stale' });
  });

  it('preserves route order independence and rejects changed scopes or catalog mappings', async () => {
    const binding = await requested();
    const reordered = await discover(listing([low, neon]));
    expect(revalidateDevinSelection(reordered, binding, allow).ok).toBe(true);
    for (const changed of [
      await discover(listing([low])), await discover(listing([{ ...neon, label: 'Replacement' }, low])),
      await discover(text, signedIn.replace('fixture@', 'other@')), await discover(text, signedIn.replace('fixture-team', 'other-team')),
      await discover(text, signedIn, 'other project'),
    ]) {
      expect(revalidateDevinSelection(changed, binding, allow)).toMatchObject({ ok: false, reason: 'stale' });
      expect(changed.choices.some((choice) => choice.route.modelID === binding.route.modelID)).toBe(false);
    }
  });

  it('rejects malformed or duplicate models, signed out status and mid-list account switches', async () => {
    for (const json of ['{}', listing([neon, neon]), listing([{ label: 'No ID' }])]) await expect(discover(json)).rejects.toThrow();
    await expect(discover(text, 'Not logged in')).rejects.toThrow();
    const replies = [signedIn, text, signedIn.replace('fixture@', 'other@')];
    await expect(readDevinCatalog('project', 'cli', async () => replies.shift() ?? '')).rejects.toThrow('account changed');
  });
});

describe('ACP configuration acknowledgment', () => {
  it('accepts grouped model options and the exact packed variant without an effort guess', async () => {
    const binding = await requested();
    const field: SessionConfigOption = {
      id: 'model', name: 'Model', type: 'select', currentValue: neon.model_uid,
      options: [{ group: 'group', name: 'Family', options: [{ value: neon.model_uid, name: neon.label }] }],
    };
    expect(await confirmDevinConfig(binding, [mode(), field], noChange)).toEqual(binding);
  });

  it('sets model first and checks the fresh effort, sidekick and speed readbacks', async () => {
    const binding = await requested();
    const explicit = { ...binding, config: { ...binding.config, effortID: 'high', options: { sidekick: 'two', fast: 'on' } } };
    const calls: string[][] = [];
    const replies = [
      [mode(), model(), effort('med'), sidekick('one')], [mode(), model(), effort('high'), sidekick('one')],
      [mode(), model(), effort('high'), sidekick('two'), speed('off')], [mode(), model(), effort('high'), sidekick('two'), speed('on')],
    ];
    const actual = await confirmDevinConfig(explicit, [mode(), model(low.model_uid)], async (id, value) => {
      calls.push([id, value]);
      return replies.shift() ?? [];
    });
    expect(actual).toEqual(explicit);
    expect(calls).toEqual([['model', neon.model_uid], ['thinking', 'high'], ['sidekick', 'two'], ['fast', 'on']]);
  });

  it('blocks missing evidence, substituted models, unbound settings and unsafe modes', async () => {
    const binding = await requested();
    for (const options of [[], [mode(), model(), model()], [model(), mode('bypass')], [mode(), model(), effort('med')], [mode(), model(), speed('on')]]) {
      await expect(confirmDevinConfig(binding, options, noChange)).rejects.toThrow('did not confirm');
    }
    for (const response of [[model(low.model_uid)], [model(), mode('bypass')], [model()], []]) {
      await expect(confirmDevinConfig(binding, [model(low.model_uid), mode()], async () => response)).rejects.toThrow('did not confirm');
    }
    const denied = { ...binding, config: { ...binding.config, options: { mode: 'bypass' } } };
    await expect(confirmDevinConfig(denied, [mode(), model()], noChange)).rejects.toThrow('did not confirm');
    const fast = { ...binding, config: { ...binding.config, options: { fast: 'on' } } };
    await expect(confirmDevinConfig(fast, [mode(), model(), speed('off')], async () => [mode(), model(), speed('off')])).rejects.toThrow('did not confirm');
    await expect(confirmDevinConfig(fast, [mode(), model(), speed('off')], async () => [mode(), model(low.model_uid), speed('on')])).rejects.toThrow('did not confirm');
  });
});
