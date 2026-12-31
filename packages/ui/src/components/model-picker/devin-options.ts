import type { DevinPickerChoice } from '@/lib/opencode/devin';
import { matchesRankQuery } from '@/lib/search/fuzzySearch';

type Group = {
  key: string;
  label: string;
  choices: readonly DevinPickerChoice[];
};

type Facets = {
  base: string;
  effort?: string;
  thinking: boolean;
  fast: boolean;
  sidekick?: string;
};

function facets({ label, family }: DevinPickerChoice): Facets | undefined {
  if (!family) return;
  const pair = /^Fusion \(([^()]+) \+ ([^()]+)\)$/u.exec(label);
  if (pair && label.split(' + ').length !== 2) return;
  const lead = pair?.[1] ?? label;
  const sidekick = pair?.[2];
  const match = /^(.+?) (Low|Medium|High|XHigh)( Thinking)?( Fast)?$/u.exec(lead);
  const fast = lead.endsWith(' Fast');
  const base = match?.[1] ?? (fast ? lead.slice(0, -5) : lead);
  if (!pair && base !== family.label) return;
  return { base, effort: match?.[2], thinking: Boolean(match?.[3]), fast, sidekick };
}

function optionKeys({ base, effort, thinking, fast, sidekick }: Facets) {
  return {
    effort: effort && JSON.stringify(['effort', base, thinking, fast, sidekick]),
    fast: JSON.stringify(['fast', base, effort, thinking, sidekick]),
    lead: sidekick && JSON.stringify(['lead', effort, thinking, fast, sidekick]),
    sidekick: sidekick && JSON.stringify(['sidekick', base, effort, thinking, fast]),
  };
}

function indexOptions(choices: readonly DevinPickerChoice[]) {
  const labels = new Set<string>();
  const collisions = new Set<string>();
  for (const { label } of choices) {
    if (labels.has(label)) collisions.add(label);
    labels.add(label);
  }
  const buckets = new Map<string, DevinPickerChoice[]>();
  const byID = new Map<string, Facets>();
  for (const choice of choices) {
    if (collisions.has(choice.label)) continue;
    const fields = facets(choice);
    if (!fields) continue;
    byID.set(choice.modelID, fields);
    for (const key of Object.values(optionKeys(fields))) {
      if (!key) continue;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(choice);
      else buckets.set(key, [choice]);
    }
  }
  function alternatives(key?: string): readonly DevinPickerChoice[] {
    const bucket = key && buckets.get(key);
    return bucket && bucket.length > 1 ? bucket : [];
  }
  return (modelID: string) => {
    const fields = byID.get(modelID);
    if (!fields) return;
    const keys = optionKeys(fields);
    return {
      fields,
      effort: alternatives(keys.effort),
      fast: alternatives(keys.fast).find((choice) => choice.modelID !== modelID),
      lead: alternatives(keys.lead),
      sidekick: alternatives(keys.sidekick),
    };
  };
}

export function buildDevinPicker(choices: readonly DevinPickerChoice[]) {
  const byID = new Map<string, DevinPickerChoice>();
  const families = new Map<string, DevinPickerChoice[]>();
  for (const choice of choices) {
    if (byID.has(choice.modelID)) throw new Error('Duplicate Devin picker route');
    byID.set(choice.modelID, choice);
    const key = choice.family ? `family:${choice.family.id}` : `route:${choice.modelID}`;
    const family = families.get(key);
    if (family) family.push(choice);
    else families.set(key, [choice]);
  }
  const groups: Group[] = [];
  const options = new Map<string, ReturnType<typeof indexOptions>>();
  for (const [key, members] of families) {
    const first = members[0];
    groups.push({ key, label: first.family?.label ?? first.label, choices: members });
    const lookup = indexOptions(members);
    for (const member of members) options.set(member.modelID, lookup);
  }

  function sections(query: string, favorites: readonly string[], recents: readonly string[]) {
    const matches = ({ modelID, label, family }: DevinPickerChoice) =>
      !query || matchesRankQuery([label, family?.label, modelID, 'Devin'], query);
    const seen = new Set<string>();
    function take(ids: readonly string[]) {
      const rows: DevinPickerChoice[] = [];
      for (const id of ids) {
        const choice = byID.get(id);
        if (!choice || seen.has(id) || !matches(choice)) continue;
        seen.add(id);
        rows.push(choice);
      }
      return rows;
    }
    const filtered = query ? groups.flatMap((group) => {
      const results = group.choices.filter(matches);
      return results.length ? [{ ...group, choices: results }] : [];
    }) : groups;
    return { groups: filtered, favorites: take(favorites), recents: take(recents) };
  }

  function browse(results: readonly Group[]) {
    return results.flatMap((group) => {
      const leads = new Map<string, DevinPickerChoice[]>();
      for (const choice of group.choices) {
        const pair = facets(choice);
        const label = pair?.sidekick ? `Fusion · ${pair.base}` : group.label;
        const rows = leads.get(label);
        if (rows) rows.push(choice);
        else leads.set(label, [choice]);
      }
      return Array.from(leads, ([label, rows]) => ({ key: JSON.stringify([group.key, label]), label, choices: rows }));
    });
  }

  return {
    browse,
    sections,
    choice: (modelID: string) => byID.get(modelID),
    options: (modelID: string) => options.get(modelID)?.(modelID),
  };
}
