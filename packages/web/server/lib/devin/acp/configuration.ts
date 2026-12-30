import type { LoadSessionResponse, NewSessionResponse, SessionConfigOption, SetSessionConfigOptionResponse } from '@agentclientprotocol/sdk';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const identifier = z.string().min(1);
const legacyModes = z.object({ currentModeId: identifier, availableModes: z.array(z.object({ id: identifier })) });
const value = z.object({ value: identifier, name: identifier });
const option = z.object({
  id: identifier, type: z.literal('select'), category: identifier.nullish(), currentValue: identifier,
  options: z.union([z.array(value), z.array(z.object({ group: identifier, options: z.array(value) }))]),
});
const selectors = z.array(option);

function invalid(): never {
  throw new Error('Devin did not confirm Ask mode and the session configuration.');
}

function read(options: SessionConfigOption[]) {
  const parsed = selectors.safeParse(options);
  if (!parsed.success) invalid();
  const fields = new Map<string, { category: string; selected: string; choices: Map<string, string> }>();
  let mode: string | undefined;
  let model: string | undefined;
  for (const field of parsed.data) {
    const category = field.category ?? field.id;
    if (fields.has(field.id) || (['mode', 'model'].includes(field.id) && category !== field.id)) invalid();
    const values = field.options.flatMap((item) => 'group' in item ? item.options : [item]);
    const choices = new Map(values.map((item) => [item.value, item.name]));
    if (choices.size !== values.length || !choices.has(field.currentValue)) invalid();
    if (category === 'mode') {
      if (mode || !choices.has('ask') || !['ask', 'accept-edits'].includes(field.currentValue)) invalid();
      mode = field.id;
    }
    if (category === 'model') {
      if (model) invalid();
      model = field.id;
    }
    fields.set(field.id, { category, selected: field.currentValue, choices });
  }
  if (!mode || !model) invalid();
  return { mode, model, fields };
}

type Snapshot = ReturnType<typeof read>;

function checkLegacy(response: NewSessionResponse | LoadSessionResponse | SetSessionConfigOptionResponse, expected: string) {
  if (!('modes' in response) || response.modes == null) return;
  const parsed = legacyModes.safeParse(response.modes);
  if (!parsed.success) invalid();
  const legacy = parsed.data;
  const ids = new Set(legacy.availableModes.map(item => item.id));
  if (legacy.currentModeId !== expected || ids.size !== legacy.availableModes.length || !ids.has('ask') || !ids.has(expected)) invalid();
}

export class SessionConfiguration {
  private confirmed?: Snapshot;
  private observed: Snapshot | undefined;
  private openingMode?: string;
  private pending: { id: string; value: string } | undefined;

  open(response: NewSessionResponse | LoadSessionResponse) {
    const initial = read(response.configOptions ?? []);
    const current = initial.fields.get(initial.mode)?.selected;
    if (!current) invalid();
    checkLegacy(response, current);
    if (this.openingMode && this.openingMode !== current) invalid();
    if (this.observed && !isDeepStrictEqual(this.observed, initial)) invalid();
    this.confirmed = initial;
    this.observed = undefined;
    return current === 'ask' ? undefined : initial.mode;
  }

  modeUpdate(mode: string) {
    if (this.confirmed) {
      if (mode !== 'ask') invalid();
    } else {
      if (!['ask', 'accept-edits'].includes(mode) || (this.openingMode && this.openingMode !== mode)) invalid();
      this.openingMode = mode;
    }
  }

  update(options: SessionConfigOption[]) {
    const next = read(options);
    if (this.confirmed) {
      if (next.mode !== this.confirmed.mode || next.fields.get(next.mode)?.selected !== 'ask') invalid();
      if (isDeepStrictEqual(next, this.confirmed) && !this.observed) return;
      if (!this.pending || next.fields.get(this.pending.id)?.selected !== this.pending.value) invalid();
    }
    if (this.observed && !isDeepStrictEqual(next, this.observed)) invalid();
    this.observed = next;
  }

  begin(id: string, value: string) {
    const current = this.confirmed;
    if (!current || this.pending || !current.fields.get(id)?.choices.has(value)) invalid();
    if (id === current.mode && value !== 'ask') invalid();
    this.pending = { id, value };
  }

  acknowledge(response: SetSessionConfigOptionResponse) {
    const next = read(response?.configOptions);
    checkLegacy(response, 'ask');
    const previous = this.confirmed;
    const pending = this.pending;
    if (!previous || !pending || next.mode !== previous.mode || next.model !== previous.model
      || next.fields.get(next.mode)?.selected !== 'ask' || next.fields.get(pending.id)?.selected !== pending.value) invalid();
    if (this.observed && !isDeepStrictEqual(this.observed, next)) invalid();
    if (pending.id === previous.mode) {
      if (next.fields.size !== previous.fields.size) invalid();
      for (const [id, field] of previous.fields) {
        if (id !== previous.mode && !isDeepStrictEqual(next.fields.get(id), field)) invalid();
      }
    }
    this.pending = undefined;
    this.observed = undefined;
    this.confirmed = next;
  }
}
