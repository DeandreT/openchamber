import { describe, expect, test } from 'bun:test';
import type { DevinPickerChoice } from '@/lib/opencode/devin';
import { buildDevinPicker } from './devin-options';

const neon = { id: 'n', label: 'Gemini 4 Neon' };
const fusion = { id: 'f', label: 'Fusion' };
const route = (modelID: string, label: string, family = neon): DevinPickerChoice => ({ modelID, label, family });
const ids = (rows?: readonly DevinPickerChoice[]) => rows?.map((row) => row.modelID);

describe('Devin picker', () => {
  test('keeps exact selections across search, favorites and recents without selecting a family default', () => {
    const low = route('a', 'Gemini 4 Neon Low');
    const high = route('b', 'Gemini 4 Neon XHigh');
    const adaptive = { modelID: 'c', label: 'Adaptive' };
    const picker = buildDevinPicker([low, high, adaptive]);
    const all = picker.sections('', ['missing', 'b', 'b'], ['b', 'c', 'a']);
    expect(all.favorites).toEqual([high]);
    expect(all.recents).toEqual([adaptive, low]);
    expect(all.groups.map((group) => group.choices)).toEqual([[low, high], [adaptive]]);
    expect(picker.choice('c')).toEqual(adaptive);
    expect(picker.choice('Gemini 4 Neon XHigh')).toBeUndefined();
    expect(picker.choice('missing')).toBeUndefined();
    for (const query of ['gemini neon xhigh', 'XHigh']) {
      const filtered = picker.sections(query, ['a'], ['b']);
      expect(filtered.favorites).toEqual([]);
      expect(filtered.recents).toEqual([high]);
      expect(filtered.groups.map((group) => group.choices)).toEqual([[high]]);
      expect(picker.choice('a')).toBe(low);
    }
    expect(buildDevinPicker([low]).choice('b')).toBeUndefined();
  });

  test('changes one available option and preserves Thinking, effort and speed', () => {
    const family = { id: 'g', label: 'GPT-5.5' };
    const picker = buildDevinPicker(['Low', 'High', 'High Thinking', 'XHigh Thinking', 'XHigh Thinking Fast', 'Turbo'].map(
      (suffix, i) => route(String(i), `GPT-5.5 ${suffix}`, family),
    ));
    expect(ids(picker.options('0')?.effort)).toEqual(['0', '1']);
    expect(picker.options('1')?.fast).toBeUndefined();
    expect(ids(picker.options('2')?.effort)).toEqual(['2', '3']);
    expect(picker.options('3')?.fast).toBe(picker.choice('4'));
    expect(picker.options('4')?.fast).toBe(picker.choice('3'));
    expect(picker.options('4')?.effort).toEqual([]);
    expect(picker.options('5')).toBeUndefined();
    expect(picker.choice('5')?.label).toBe('GPT-5.5 Turbo');
  });

  test('isolates identical family names and leaves conflicting labels as explicit rows only', () => {
    const choices = [route('1', 'Gemini 4 Neon High'), route('2', 'Gemini 4 Neon High'),
      route('3', 'Gemini 4 Neon Low'), route('4', 'Gemini 4 Neon Low', { ...neon, id: 'other' })];
    const picker = buildDevinPicker(choices);
    expect(picker.sections('neon', [], []).groups.map((group) => ids(group.choices))).toEqual([['1', '2', '3'], ['4']]);
    expect(picker.choice('2')).toBe(choices[1]);
    expect(picker.options('1')).toBeUndefined();
    expect(picker.options('3')?.effort).toEqual([]);
    expect(() => buildDevinPicker([...choices, route('3', 'Other')])).toThrow();
  });

  test('keeps Fusion pairs intact and exposes the selected route’s own rates and limits', () => {
    const cost = { input: 3, cachedInput: 0.15, output: 15, sidekick: { input: 0.5, cachedInput: 0.05, output: 2.5 } };
    const chosen = { ...route('a', 'Fusion (Gemini 4 Neon XHigh + SWE-2.1 Medium)', fusion), cost, context: 100000, output: 8000 };
    const picker = buildDevinPicker([
      chosen,
      route('b', 'Fusion (Gemini 4 Neon XHigh + SWE-2.1 Low)', fusion),
      route('c', 'Fusion (Opus XHigh + SWE-2.1 Medium)', fusion),
      route('d', 'Fusion (Opus XHigh Fast + SWE-2.1 Medium)', fusion),
      route('e', 'Fusion (Gemini 4 Neon High + SWE-2.1 Medium)', fusion),
      route('f', 'Fusion (Other + Extra + SWE-2.1 Medium)', fusion),
    ]);
    expect(picker.choice('a')).toEqual(chosen);
    expect(ids(picker.options('a')?.lead)).toEqual(['a', 'c']);
    expect(ids(picker.options('a')?.sidekick)).toEqual(['a', 'b']);
    expect(ids(picker.options('a')?.effort)).toEqual(['a', 'e']);
    expect(picker.options('a')?.fast).toBeUndefined();
    expect(picker.options('c')?.fast?.modelID).toBe('d');
    expect(picker.options('b')?.lead).toEqual([]);
    expect(picker.options('b')?.sidekick[0].cost).toEqual(cost);
    expect(picker.choice('b')?.cost).toBeUndefined();
    expect(picker.options('f')).toBeUndefined();
  });

  test('round trips 1,445 routes in 59 families with 1,122 Fusion pairs and 602 Fast choices', () => {
    const choices = Array.from({ length: 1445 }, (_, i) => {
      const fast = i < 602 ? ' Fast' : '';
      const lead = `Model ${i % 17} High${fast}`;
      if (i < 1122) return route(`id-${i}`, `Fusion (${lead} + Helper ${Math.floor(i / 17) % 36})`, fusion);
      const family = { id: `f${i % 58}`, label: `Other ${i % 58}` };
      return route(`id-${i}`, `${family.label} Variant ${i}`, family);
    });
    const picker = buildDevinPicker(choices);
    const { groups } = picker.sections('', [], []);
    expect(groups).toHaveLength(59);
    const browse = picker.browse(groups);
    expect(browse).toHaveLength(75);
    expect(new Set(browse.flatMap((group) => ids(group.choices))).size).toBe(1445);
    expect(groups.flatMap((group) => group.choices)).toHaveLength(1445);
    expect(picker.sections('fast', [], []).groups[0].choices).toHaveLength(602);
    for (const choice of choices) expect(picker.choice(choice.modelID)).toBe(choice);
  });
});
