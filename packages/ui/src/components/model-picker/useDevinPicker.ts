import React from 'react';
import type { DevinPickerChoice } from '@/lib/opencode/devin';
import { buildDevinPicker } from './devin-options';
import type { ModelPickerEntry, ModelPickerProvider } from './ModelPickerList';

export type FamilyAction = { key: string; label: string; expanded: boolean };

type Input = {
  provider?: ModelPickerProvider;
  isHidden: (providerID: string, modelID: string) => boolean;
  isAllowed?: (providerID: string, modelID: string) => boolean;
  selectedID?: string;
  query: string;
  favorites: ModelPickerEntry[];
  recents: ModelPickerEntry[];
};

function devinIDs(entries: ModelPickerEntry[]) {
  return entries.filter((entry) => entry.providerID === 'devin').map((entry) => entry.modelID);
}

export function useDevinPicker({ provider, isHidden, isAllowed, selectedID, query, favorites, recents }: Input) {
  const [expanded, setExpanded] = React.useState(new Map<string, boolean>());
  const [detailsID, setDetailsID] = React.useState<string>();
  const catalog = React.useMemo(() => {
    const entries = new Map<string, ModelPickerEntry>();
    const choices: DevinPickerChoice[] = [];
    for (const model of provider?.models ?? []) {
      const { id, devin } = model;
      if (!id || !devin || devin.modelID !== id || devin.label !== model.name) continue;
      if (isHidden('devin', id) || isAllowed?.('devin', id) === false) continue;
      entries.set(id, { providerID: 'devin', modelID: id, model });
      choices.push(devin);
    }
    return { entries, picker: buildDevinPicker(choices) };
  }, [provider, isHidden, isAllowed]);
  const visible = React.useMemo(() => {
    const { picker, entries } = catalog;
    const sections = picker.sections(query, devinIDs(favorites), devinIDs(recents));
    const rows: (ModelPickerEntry | FamilyAction)[] = [];
    for (const group of picker.browse(sections.groups)) {
      const { choices, key, label } = group;
      if (choices.length > 1 && (!query || choices.length > 8)) {
        const open = expanded.get(key) ?? choices.some((row) => row.modelID === selectedID);
        rows.push({ key, label, expanded: open });
        if (!open) continue;
      }
      for (const choice of choices) {
        const entry = entries.get(choice.modelID);
        if (entry) rows.push(entry);
      }
    }
    const saved = new Map<string, ModelPickerEntry>();
    for (const choice of [...sections.favorites, ...sections.recents]) {
      const entry = entries.get(choice.modelID);
      if (entry) saved.set(choice.modelID, entry);
    }
    return { rows, saved };
  }, [catalog, expanded, favorites, query, recents, selectedID]);
  const toggle = React.useCallback(({ key, expanded }: FamilyAction) => {
    setExpanded((current) => new Map(current).set(key, !expanded));
  }, []);
  return { ...catalog, ...visible, detailsID, setDetailsID, toggle };
}
