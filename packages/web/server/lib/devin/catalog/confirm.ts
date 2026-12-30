import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { confirmDevinSelection, type DevinBinding, type DevinCatalog, type DevinChoice } from '@openchamber/sdk/devin';
import type { LocalDevinFamily } from './index.js';

type Options = readonly SessionConfigOption[];
type Selector = { id: string; current: string; values: Map<string, string> };

function invalid(): never {
  throw new Error('Devin did not confirm the requested configuration.');
}

function readback(options: Options | undefined) {
  const fields = new Map<string, Selector>();
  let model: Selector | undefined;
  let effort: Selector | undefined;
  let mode: Selector | undefined;
  for (const field of options ?? []) {
    if (field.type !== 'select' || !field.id || fields.has(field.id)) invalid();
    const values = new Map<string, string>();
    for (const item of field.options) {
      for (const { value, name } of 'group' in item ? item.options : [item]) {
        if (!value || !name || values.has(value)) invalid();
        values.set(value, name);
      }
    }
    if (!values.has(field.currentValue)) invalid();
    const selector = { id: field.id, current: field.currentValue, values };
    fields.set(field.id, selector);
    const reserved = field.id === 'effort' || field.id === 'thought_level' ? 'thought_level'
      : field.id === 'model' || field.id === 'mode' ? field.id : undefined;
    if (reserved && field.category && field.category !== reserved) invalid();
    const category = field.category ?? reserved;
    if (category === 'mode') {
      if (mode || field.currentValue !== 'ask') invalid();
      mode = selector;
    } else if (category === 'model') {
      if (model) invalid();
      model = selector;
    } else if (category === 'thought_level') {
      if (effort) invalid();
      effort = selector;
    } else if (category !== 'model_config' && category !== 'speed') invalid();
  }
  if (!model || !mode) invalid();
  fields.delete(model.id);
  fields.delete(mode.id);
  if (effort) fields.delete(effort.id);
  return { model, mode, effort, fields };
}

function catalogChoice(binding: DevinBinding, catalog: DevinCatalog): DevinChoice & { family?: LocalDevinFamily } {
  const matches = catalog.choices.filter(({ route, config }) =>
    route.modelID === binding.route.modelID || config.modelID === binding.config.modelID);
  const [choice] = matches;
  if (matches.length !== 1 || !choice || !confirmDevinSelection(binding, {
    scope: catalog.scope, revision: catalog.revision, route: choice.route, config: choice.config,
  }).ok) invalid();
  return choice;
}

function uniqueLabel(field: Selector, value: string, label: string) {
  if (field.values.get(value) !== label || Array.from(field.values.values()).filter((name) => name === label).length !== 1) invalid();
}

function packedLevel(choice: DevinChoice & { family?: LocalDevinFamily }, family: LocalDevinFamily) {
  const { modelID, effortID, options } = choice.config;
  if (choice.family?.id !== family.id || choice.family.label !== family.label || choice.family.slug !== family.slug
    || choice.route.providerID !== 'devin' || choice.route.variant !== undefined || effortID !== undefined || Object.keys(options).length) invalid();
  const separator = modelID.lastIndexOf('-');
  const base = modelID.slice(0, separator);
  const level = modelID.slice(separator + 1);
  const label = choice.name.slice(family.label.length + 1);
  if (separator < 1 || (base !== family.id && base !== family.slug) || !/^[a-z0-9]+$/u.test(level)
    || label.toLowerCase() !== level || choice.name !== `${family.label} ${label}`) invalid();
  return { base, level, label };
}

function target(binding: DevinBinding, model: Selector, catalog?: DevinCatalog) {
  const { modelID, effortID } = binding.config;
  const choice = catalog && catalogChoice(binding, catalog);
  const family = choice?.family;
  if (model.values.has(modelID) && (!family || model.values.get(modelID) === choice.name)) {
    if (family) uniqueLabel(model, modelID, choice.name);
    return { modelID, effortID };
  }
  if (!catalog || !choice || !family) invalid();
  const [selector] = Array.from(model.values).find(([, name]) => name === family.label) ?? [];
  if (!selector || (model.values.has(modelID) && selector !== modelID)) invalid();
  uniqueLabel(model, selector, family.label);
  const split = packedLevel(choice, family);
  if (selector === split.base) return { modelID: selector, effortID: split.level, split };

  const siblings = catalog.choices.filter(item => item.config.modelID === selector);
  const [sibling] = siblings;
  if (!sibling || siblings.length !== 1 || catalog.choices.some(item =>
    (item !== sibling && item.name === sibling.name) || (item !== choice && item.name === choice.name))) invalid();
  const representative = packedLevel(sibling, family);
  if (representative.base !== split.base) invalid();
  return { modelID: selector, effortID: split.level, split, representative };
}

export async function confirmDevinConfig(
  binding: DevinBinding,
  configOptions: Options | undefined,
  setOption: (id: string, value: string) => Promise<Options>,
  catalog?: DevinCatalog,
): Promise<DevinBinding> {
  let state = readback(configOptions);
  const { model, mode } = state;
  const expected = target(binding, model, catalog);
  const confirmed = new Map<string, string>();
  async function select(field: Selector | undefined, value: string) {
    if (!field || !field.values.has(value)) invalid();
    if (field.current !== value) {
      state = readback(await setOption(field.id, value));
      if (state.mode.id !== mode.id || state.model.id !== model.id || state.model.current !== expected.modelID) invalid();
      const reported = target(binding, state.model, catalog);
      if (reported.modelID !== expected.modelID || reported.effortID !== expected.effortID) invalid();
    }
    for (const id of state.fields.keys()) if (!Object.hasOwn(binding.config.options, id)) invalid();
  }
  await select(model, expected.modelID);
  const effort = state.effort;
  if (expected.effortID !== undefined) {
    if (!effort) invalid();
    if (expected.split) uniqueLabel(effort, expected.effortID, expected.split.label);
    if (expected.representative) uniqueLabel(effort, expected.representative.level, expected.representative.label);
    await select(effort, expected.effortID);
  }
  function verify() {
    if (state.effort?.id !== effort?.id || state.effort?.current !== expected.effortID) invalid();
    for (const [id, value] of confirmed) if (state.fields.get(id)?.current !== value) invalid();
  }
  verify();
  for (const [id, value] of Object.entries(binding.config.options)) {
    await select(state.fields.get(id), value);
    confirmed.set(id, value);
    verify();
  }
  const observed = target(binding, state.model, catalog);
  if (observed.modelID !== state.model.current || observed.effortID !== state.effort?.current) invalid();
  const options = Object.fromEntries(Array.from(state.fields, ([id, field]) => [id, field.current]));
  let modelID = state.model.current;
  if (observed.split && state.effort) {
    uniqueLabel(state.effort, state.effort.current, observed.split.label);
    if (observed.representative) uniqueLabel(state.effort, observed.representative.level, observed.representative.label);
    modelID = `${observed.split.base}-${state.effort.current}`;
  }
  const confirmation = confirmDevinSelection(binding, {
    scope: binding.scope, route: binding.route, revision: binding.revision,
    config: state.effort && !observed.split ? { modelID, options, effortID: state.effort.current } : { modelID, options },
  });
  if (!confirmation.ok || !confirmation.actual) invalid();
  return confirmation.actual;
}
