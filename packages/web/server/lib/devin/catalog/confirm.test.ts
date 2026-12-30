import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { resolveDevinSelection, revalidateDevinSelection } from '@openchamber/sdk/devin';
import { describe, expect, it } from 'vitest';
import { confirmDevinConfig, readDevinCatalog } from './index.js';

const family = { family_uid: 'gemini-4-neon', family_label: 'Gemini 4 Neon', slug: 'gemini-4-neon', aliases: ['neon'] };
const variant = { model_uid: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh' };
const base = { value: family.family_uid, name: family.family_label };
const fallback = { value: 'default', name: 'Default' };
const levels = ['Low', 'Medium', 'High', 'XHigh'].map((name) => ({ value: name.toLowerCase(), name }));
const denied = 'did not confirm';
const noSetter = async (): Promise<SessionConfigOption[]> => { throw new Error('Unexpected setter'); };

async function fixture(item = variant) {
  const json = JSON.stringify({ families: [{ ...family, variants: [item] }] });
  const catalog = await readDevinCatalog('project', 'fixture-cli', async (op) => op === 'auth' ? 'Logged in\nEmail: test@example.invalid' : json);
  const result = resolveDevinSelection(catalog, { text: item.label }, () => true);
  if (!result.ok) throw new Error(result.reason);
  return { catalog, binding: result.binding };
}

function select(id: string, currentValue: string, options: { value: string; name: string }[]): SessionConfigOption {
  return { type: 'select', id, category: id, name: id, options, currentValue };
}
const mode = (value = 'ask') => select('mode', value, ['accept-edits', 'smart', 'ask', 'plan', 'bypass'].map((id) => ({ value: id, name: id })));
const model = (value = base.value, options = [fallback, base]) => select('model', value, options);
const thought = (value = 'xhigh', options = levels) => select('thought_level', value, options);
const readback = (level = 'xhigh') => [mode(), model(), thought(level)];

const representative = { value: 'gemini-4-neon-high', name: family.family_label };
const represented = (level = 'xhigh', current = representative.value) => [
  mode(), model(current, [fallback, representative]), thought(level),
];

async function siblings(request = variant.label) {
  const variants = levels.map(({ name, value }) => ({
    model_uid: `${family.family_uid}-${value}`, label: `${family.family_label} ${name}`,
    cost_summary: value === 'xhigh' ? '$3 / 1M Input · $0.15 / 1M Cached input · $15 / 1M Output' : '$1 / MTok In · $5 / MTok Out',
  }));
  const json = JSON.stringify({ families: [{ ...family, variants }] });
  const catalog = await readDevinCatalog('project', 'fixture-cli', async (op) => op === 'auth' ? 'Logged in\nEmail: test@example.invalid' : json);
  const result = resolveDevinSelection(catalog, { text: request }, () => true);
  if (!result.ok) throw new Error(result.reason);
  return { catalog, binding: result.binding };
}

describe('ACP family representative', () => {
  it('confirms XHigh through the High selector and preserves the XHigh route and price on resume', async () => {
    const { catalog, binding } = await siblings();
    const actual = await confirmDevinConfig(binding, represented(), noSetter, catalog);
    expect(actual).toEqual(binding);
    expect(actual.config.modelID).toBe(variant.model_uid);
    expect(catalog.choices.find(choice => choice.route.modelID === actual.route.modelID)?.cost).toEqual({ input: 3, cachedInput: 0.15, output: 15 });
    const fresh = await siblings();
    expect(revalidateDevinSelection(fresh.catalog, actual, () => true).ok).toBe(true);
    expect(await confirmDevinConfig(actual, represented(), noSetter, fresh.catalog)).toEqual(binding);
  });

  it('requires High effort even when the selector ID already equals the High request', async () => {
    const { catalog, binding } = await siblings('Gemini 4 Neon High');
    const actual = await confirmDevinConfig(binding, represented(), async (id, value) => {
      expect([id, value]).toEqual(['thought_level', 'high']);
      return represented('high');
    }, catalog);
    expect(actual).toEqual(binding);
    await expect(confirmDevinConfig(binding, represented(), async () => represented(), catalog)).rejects.toThrow(denied);
  });

  it('selects the representative from another model then requires fresh effort and model evidence', async () => {
    const { catalog, binding } = await siblings();
    const calls: string[][] = [];
    const actual = await confirmDevinConfig(binding, represented('low', 'default'), async (id, value) => {
      calls.push([id, value]);
      return represented(id === 'model' ? 'high' : value);
    }, catalog);
    expect(calls).toEqual([['model', representative.value], ['thought_level', 'xhigh']]);
    expect(actual).toEqual(binding);
    for (const reply of [represented('high'), represented('xhigh', 'default'), [mode(), model(representative.value, [representative]), thought('xhigh', levels.filter(l => l.value !== 'high'))]]) {
      await expect(confirmDevinConfig(binding, represented('medium'), async () => reply, catalog)).rejects.toThrow(denied);
    }
  });

  it('excludes disabled siblings and refuses lost Fast, Fusion or Sidekick attributes', async () => {
    const disabled = { model_uid: representative.value, label: 'Gemini 4 Neon High', disabled: true };
    const json = JSON.stringify({ families: [{ ...family, variants: [variant, disabled] }] });
    const catalog = await readDevinCatalog('project', 'fixture-cli', async (op) => op === 'auth' ? 'Logged in\nEmail: test@example.invalid' : json);
    const selected = resolveDevinSelection(catalog, { text: variant.label }, () => true);
    if (!selected.ok) throw new Error(selected.reason);
    await expect(confirmDevinConfig(selected.binding, represented(), noSetter, catalog)).rejects.toThrow(denied);
    const full = await siblings();
    for (const attribute of ['Fast', 'Fusion', 'Sidekick']) {
      const choices = full.catalog.choices.map(item => item.config.modelID === variant.model_uid ? { ...item, name: `${item.name} ${attribute}` } : item);
      await expect(confirmDevinConfig(full.binding, represented(), noSetter, { ...full.catalog, choices })).rejects.toThrow(denied);
    }
  });

  it('rejects missing, cross-family, ambiguous or modified representative evidence', async () => {
    const { catalog, binding } = await siblings();
    const sibling = catalog.choices.find(choice => choice.config.modelID === representative.value);
    if (!sibling?.family) throw new Error('Missing representative fixture');
    const others = catalog.choices.filter(choice => choice !== sibling);
    for (const choices of [
      others, [...others, sibling, sibling], [...others, { ...sibling, family: { ...sibling.family, id: 'other' } }],
      [...others, { ...sibling, name: `${sibling.name} Fast` }], [...others, { ...sibling, config: { ...sibling.config, options: { speed: 'fast' } } }],
    ]) await expect(confirmDevinConfig(binding, represented(), noSetter, { ...catalog, choices })).rejects.toThrow(denied);
    const selector = model(representative.value, [representative]);
    for (const fields of [
      [mode(), selector], [mode(), selector, thought('high', levels.slice(0, 3))],
      [mode(), model(representative.value, [representative, base]), thought()],
      [mode(), model('unknown', [{ ...representative, value: 'unknown' }]), thought()],
      [mode(), selector, thought('xhigh', levels.map(l => l.value === 'high' ? { ...l, name: 'Other' } : l))],
    ]) await expect(confirmDevinConfig(binding, fields, noSetter, catalog)).rejects.toThrow(denied);
  });
});

describe('reversible ACP model and thought level', () => {
  it('changes model before effort and recovers the exact immutable packed binding on resume', async () => {
    const { catalog, binding } = await fixture();
    const calls: string[][] = [];
    const actual = await confirmDevinConfig(binding, [mode(), model('default'), thought('medium')], async (id, value) => {
      calls.push([id, value]);
      return readback(id === 'model' ? 'medium' : value);
    }, catalog);
    expect(calls).toEqual([['model', base.value], ['thought_level', 'xhigh']]);
    expect(actual).toEqual(binding);
    expect(actual.config).toEqual({ modelID: variant.model_uid, options: {} });
    expect(Object.isFrozen(actual.config)).toBe(true);
    expect(await confirmDevinConfig(actual, readback(), noSetter, catalog)).toEqual(binding);
    await expect(confirmDevinConfig(actual, readback(), noSetter, { ...catalog, revision: 'changed' })).rejects.toThrow(denied);
  });

  it('retains literal model support and refuses unknown or ambiguous structured evidence', async () => {
    const { catalog, binding } = await fixture();
    const literal = model(variant.model_uid, [{ value: variant.model_uid, name: variant.label }]);
    expect(await confirmDevinConfig(binding, [mode(), literal], noSetter, catalog)).toEqual(binding);
    const unknown = { ...base, value: 'opaque' };
    for (const fields of [
      [mode(), model(unknown.value, [unknown]), thought()], [mode(), model(base.value, [base, unknown]), thought()],
      [mode(), model(base.value, [base, base]), thought()], [mode(), model(base.value, [{ ...base, name: 'Other' }]), thought()],
      [mode(), model(), thought('xhigh', [...levels, { value: 'extra', name: 'XHigh' }])],
      [mode(), model(), thought('xhigh', [{ value: 'xhigh', name: 'High' }])],
      [mode(), model(), thought('high', levels.slice(0, 3))], [mode(), model()], [model(), thought()],
      [mode('accept-edits'), model(), thought()], [mode(), literal, thought()],
      [...readback(), select('speed', 'fast', [{ value: 'fast', name: 'Fast' }])],
    ]) await expect(confirmDevinConfig(binding, fields, noSetter, catalog)).rejects.toThrow(denied);
    await expect(confirmDevinConfig(binding, readback(), noSetter)).rejects.toThrow(denied);
    await expect(confirmDevinConfig(binding, readback(), noSetter, { ...catalog, choices: [...catalog.choices, ...catalog.choices] })).rejects.toThrow(denied);
  });

  it('blocks changed mode, missing effort, incorrect effort, label drift and model substitution after setting effort', async () => {
    const { catalog, binding } = await fixture();
    for (const reply of [
      [], [model(), thought()], [mode('bypass'), model(), thought()], [mode(), model()], readback('high'),
      [mode(), model('default'), thought()], [mode(), model(), thought('xhigh', [{ value: 'xhigh', name: 'Low' }])],
      [mode(), model(base.value, [{ ...base, name: 'Fallback' }]), thought()],
    ]) {
      await expect(confirmDevinConfig(binding, readback('medium'), async () => reply, catalog)).rejects.toThrow(denied);
    }
  });

  it('stops before setting effort if the model setter returns an unbound setting or an altered label', async () => {
    const { catalog, binding } = await fixture();
    for (const reply of [
      [mode(), model(base.value, [{ ...base, name: 'Other' }]), thought('medium')],
      [...readback('medium'), select('speed', 'fast', [{ value: 'fast', name: 'Fast' }])],
    ]) {
      const calls: string[] = [];
      await expect(confirmDevinConfig(binding, [mode(), model('default')], async (id) => {
        calls.push(id);
        return id === 'model' ? reply : readback();
      }, catalog)).rejects.toThrow(denied);
      expect(calls).toEqual(['model']);
    }
  });

  it('never drops Fast, Sidekick or Fusion attributes to fit a base selector', async () => {
    for (const item of [
      { model_uid: `${variant.model_uid}-fast`, label: `${variant.label} Fast` },
      { model_uid: variant.model_uid, label: `${variant.label} Fast` },
      { model_uid: `${variant.model_uid}-sidekick-swe-2-1-medium`, label: variant.label },
      { model_uid: `fusion-${variant.model_uid}-sidekick-swe-2-1-medium`, label: `Fusion (${variant.label} + SWE-2.1 Medium)` },
    ]) {
      const { catalog, binding } = await fixture(item);
      await expect(confirmDevinConfig(binding, readback(), noSetter, catalog)).rejects.toThrow(denied);
    }
  });
});
