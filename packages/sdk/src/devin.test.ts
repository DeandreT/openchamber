import { describe, expect, test } from 'bun:test';
import {
  confirmDevinSelection, resolveDevinSelection, resolveDevinWorkers, revalidateDevinSelection,
  type DevinBinding, type DevinCatalog, type DevinChoice,
} from './devin.ts';

const scope = { machineID: 'host', accountID: 'account', organizationID: 'org', projectID: 'project', runtime: 'local-acp' };
const neon = {
  name: 'Gemini 4 Neon', aliases: ['Neon Four'], effortName: 'XHigh', effortAliases: ['Extra High'],
  route: { providerID: 'devin', modelID: 'route-7', variant: 'binding-123' },
  config: { modelID: 'actual-42', effortID: 'level-5', options: { fast: 'off', lead: 'a' } },
};
const low = {
  ...neon, effortName: 'Low', effortAliases: [], route: { ...neon.route, variant: 'binding-456' },
  config: { ...neon.config, effortID: 'level-1' },
};
const reviewer = {
  name: 'Other', route: { providerID: 'devin', modelID: 'route-9' },
  config: { modelID: 'actual-99', options: {} },
};
const catalog: DevinCatalog = { scope, revision: '1', choices: [neon, low, reviewer] };
const phrase = { text: 'use gemini neon xhigh subagents' };
const allow = () => true;
const expected: DevinBinding = { scope, revision: '1', route: neon.route, config: neon.config };

describe('Devin model selection', () => {
  test('picker, delegation and catalog aliases resolve the same executable IDs', () => {
    for (const request of [neon.route, phrase, { text: '  Neon   FOUR extra high ' }, { text: 'Gemini 4 Neon level-5' }]) {
      expect(resolveDevinSelection(catalog, request, allow)).toEqual({ ok: true, binding: expected });
    }
    const alternate = { ...neon, name: 'Atlas 2.1 Spark', effortName: 'Full' };
    expect(resolveDevinSelection({ ...catalog, choices: [alternate] }, { text: 'use atlas spark full subagents' }, allow))
      .toEqual({ ok: true, binding: expected });
  });

  test('getter-backed variant and effort cannot become the default sibling on dispatch', () => {
    class Route {
      providerID = neon.route.providerID;
      modelID = neon.route.modelID;
      get variant() { return neon.route.variant; }
    }
    class Config {
      modelID = neon.config.modelID;
      get effortID() { return neon.config.effortID; }
      get options() { return neon.config.options; }
    }
    const high = { ...neon, route: new Route(), config: new Config() };
    const sibling = {
      name: neon.name, route: { providerID: neon.route.providerID, modelID: neon.route.modelID },
      config: { modelID: neon.config.modelID, options: neon.config.options },
    };
    const source = { ...catalog, choices: [high, sibling] };
    const result = resolveDevinSelection(source, phrase, allow);
    if (!result.ok) throw Error(result.reason);
    const checked = revalidateDevinSelection(source, result.binding, allow);
    if (!checked.ok) throw Error(checked.reason);
    expect(confirmDevinSelection(checked.binding, { ...expected, route: sibling.route, config: sibling.config }).ok).toBe(false);
    expect(checked.binding).toEqual(expected);
    expect(confirmDevinSelection(expected, { ...expected, route: high.route, config: high.config }).actual).toEqual(expected);
  });

  test('only declared fields survive selection, including scope getters and option values', () => {
    class Scope {
      machineID = scope.machineID;
      organizationID = scope.organizationID;
      projectID = scope.projectID;
      runtime = scope.runtime;
      get accountID() { return scope.accountID; }
    }
    const decorated = {
      ...neon, route: { ...neon.route, label: 'Neon' },
      config: { ...neon.config, label: 'Fast mode', options: { get fast() { return 'off'; }, lead: 'a' } },
    };
    for (const current of [scope, new Scope()]) {
      const result = resolveDevinSelection({ ...catalog, scope: current, choices: [decorated] }, neon.route, allow);
      if (!result.ok) throw Error(result.reason);
      expect(revalidateDevinSelection(catalog, result.binding, allow)).toEqual({ ok: true, binding: expected });
      expect(result.binding).toEqual(expected);
    }
  });

  test('whole phrase aliases and effort interpretations compete without double counting a route', () => {
    const high = { ...neon, effortName: 'High' };
    const request = { text: 'use gemini neon high subagents' };
    const atlas = { ...reviewer, name: 'Atlas', aliases: ['Use Gemini Neon High Subagents'] };
    const collision = { ...low, aliases: ['Use Gemini Neon'], effortAliases: ['High Subagents'] };
    for (const other of [atlas, collision, { ...atlas, aliases: ['Gemini Neon High'] }]) {
      expect(resolveDevinSelection({ ...catalog, choices: [high, other] }, request, allow))
        .toEqual({ ok: false, reason: 'ambiguous', alternatives: [high, other] });
    }
    const same = { ...high, aliases: atlas.aliases };
    expect(resolveDevinSelection({ ...catalog, choices: [same] }, request, allow)).toEqual({ ok: true, binding: expected });
    expect(resolveDevinSelection({ ...catalog, choices: [atlas] }, request, allow))
      .toMatchObject({ ok: true, binding: { route: atlas.route } });
  });

  test('a missing or unknown variant never selects the other effort', () => {
    for (const variant of [undefined, '', 'other']) {
      expect(resolveDevinSelection(catalog, { ...neon.route, variant }, allow)).toMatchObject({ ok: false, reason: 'unavailable' });
    }
    expect(resolveDevinSelection(catalog, { ...neon.route, providerID: 'other' }, allow)).toMatchObject({ ok: false });
  });

  test('never ignores a supplied variant or additional option in a text request', () => {
    for (const request of [{ ...phrase, ...low.route }, { ...phrase, options: { fast: 'on' } }]) {
      expect(resolveDevinSelection(catalog, request, allow)).toEqual({ ok: false, reason: 'invalid-request', alternatives: [] });
    }
  });

  test('requires a unique match without using approval to break ties', () => {
    const next = { ...neon, name: 'Gemini 5 Neon', route: { ...neon.route, modelID: 'new' } };
    const expanded = { ...catalog, choices: [...catalog.choices, next] };
    expect(resolveDevinSelection(expanded, phrase, (b) => b.route.modelID === neon.route.modelID))
      .toEqual({ ok: false, reason: 'ambiguous', alternatives: [neon] });
    expect(resolveDevinSelection(catalog, { text: 'Gemini Neon' }, allow))
      .toEqual({ ok: false, reason: 'ambiguous', alternatives: [neon, low] });
  });

  test('unsupported effort, fragments and incidental mentions cannot launch a substitute', () => {
    expect(resolveDevinSelection(catalog, { text: 'use Gemini Neon ultra subagents' }, allow))
      .toEqual({ ok: false, reason: 'unsupported-effort', alternatives: [neon, low] });
    for (const text of ['Neon XHigh', 'Gemini 3 Neon XHigh', 'Do not use Gemini Neon XHigh subagents', `${phrase.text} and proceed`]) {
      expect(resolveDevinSelection(catalog, { text }, allow).ok).toBe(false);
    }
    expect(resolveDevinSelection(catalog, phrase, (b) => b.config.effortID !== 'level-5'))
      .toEqual({ ok: false, reason: 'denied', alternatives: [low] });
  });

  test('rejects colliding references or missing option IDs', () => {
    for (const invalid of [{ ...low, route: neon.route }, { ...low, config: { ...low.config, options: { fast: '' } } }]) {
      expect(resolveDevinSelection({ ...catalog, choices: [neon, invalid] }, phrase, allow))
        .toEqual({ ok: false, reason: 'invalid-catalog', alternatives: [] });
    }
  });

  test('snapshots cannot change with the catalog and survive queue serialization', () => {
    const source = structuredClone({ ...catalog, choices: [neon] });
    const result = resolveDevinSelection(source, phrase, allow);
    if (!result.ok) throw Error(result.reason);
    const { binding } = result;
    source.choices[0].config.options.fast = 'on';
    source.choices[0].route.variant = 'other';
    source.scope.projectID = 'new';
    expect(binding).toEqual(expected);
    for (const part of [binding, binding.scope, binding.config, binding.route, binding.config.options]) expect(Object.isFrozen(part)).toBe(true);
    const restored = revalidateDevinSelection(catalog, JSON.parse(JSON.stringify(binding)), allow);
    expect(restored).toEqual(result);
    if (restored.ok) expect(Object.isFrozen(restored.binding.config.options)).toBe(true);
  });

  test('rechecks scope, revision, availability, option mapping and authorization', () => {
    const remapped: DevinChoice = { ...neon, config: low.config };
    for (const changed of [
      ...Object.keys(scope).map((key) => ({ ...catalog, scope: { ...scope, [key]: 'different' } })),
      { ...catalog, revision: '2' }, { ...catalog, choices: [low] }, { ...catalog, choices: [remapped] },
    ]) {
      expect(revalidateDevinSelection(changed, expected, allow)).toMatchObject({ ok: false, reason: 'stale' });
    }
    expect(revalidateDevinSelection(catalog, expected, () => false)).toMatchObject({ ok: false, reason: 'denied', alternatives: [] });
  });

  test('separates actual settings and refuses missing or changed acknowledgments', () => {
    const { config, route } = expected;
    for (const actual of [
      null, { ...expected, scope: { ...scope, accountID: 'elsewhere' } },
      { ...expected, route: { ...route, variant: undefined } }, { ...expected, route: reviewer.route },
      { ...expected, config: { ...config, modelID: 'other' } }, { ...expected, config: low.config },
      { ...expected, config: { ...config, options: {} } }, { ...expected, config: { ...config, options: { ...config.options, fast: 'on' } } },
    ]) expect(confirmDevinSelection(expected, actual)).toEqual({ ok: false, requested: expected, actual });
    expect(confirmDevinSelection(expected, { ...expected, config: { ...config, options: { lead: 'a', fast: 'off' } } }).ok).toBe(true);
  });
});

describe('Devin delegation', () => {
  const workers = [{ id: 'one', role: 'research' }, { id: 'two', role: 'research' }];
  test('binds each worker independently, with worker then role then inherited precedence', () => {
    const result = resolveDevinWorkers(catalog, [
      ...workers, { id: 'three', role: 'review' }, { id: 'four', role: 'review', override: low.route },
    ], phrase, { review: reviewer.route }, allow);
    if (!result.ok) throw Error(result.reason);
    expect(result.workers.map(({ id, binding }) => [id, binding.route])).toEqual([
      ['one', neon.route], ['two', neon.route], ['three', reviewer.route], ['four', low.route],
    ]);
    expect(result.workers[0].binding).not.toBe(result.workers[1].binding);
    expect(Object.isFrozen(result.workers)).toBe(true);
  });

  test('denied, duplicate or unsupported workers produce no partial dispatch plan', () => {
    expect(resolveDevinWorkers(catalog, workers, phrase, {}, (worker) => worker.id === 'one'))
      .toEqual({ ok: false, workerID: 'two', reason: 'denied', alternatives: [] });
    expect(resolveDevinWorkers(catalog, [...workers, workers[0]], phrase, {}, allow))
      .toMatchObject({ ok: false, reason: 'invalid-worker' });
    expect(resolveDevinWorkers(catalog, workers, phrase, { research: { text: 'unavailable' } }, allow))
      .toMatchObject({ ok: false, reason: 'unavailable' });
  });
});
