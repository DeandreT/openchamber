export type DevinScope = Readonly<{
  machineID: string;
  accountID: string;
  organizationID: string;
  projectID: string;
  runtime: string;
}>;

export type DevinRoute = Readonly<{ providerID: string; modelID: string; variant?: string }>;
export type DevinConfig = Readonly<{
  modelID: string;
  effortID?: string;
  options: Readonly<Record<string, string>>;
}>;

export type DevinChoice = Readonly<{
  route: DevinRoute;
  config: DevinConfig;
  name: string;
  aliases?: readonly string[];
  effortName?: string;
  effortAliases?: readonly string[];
}>;
export type DevinCatalog = Readonly<{
  scope: DevinScope;
  revision: string;
  choices: readonly DevinChoice[];
}>;
export type DevinBinding = Readonly<{
  scope: DevinScope;
  revision: string;
  route: DevinRoute;
  config: DevinConfig;
}>;
export type DevinRequest = DevinRoute | { readonly text: string };
export type DevinAuthorization = (binding: DevinBinding) => boolean;
type Failure = {
  ok: false;
  reason: 'ambiguous' | 'unavailable' | 'unsupported-effort' | 'denied' | 'stale' | 'invalid-catalog' | 'invalid-request';
  alternatives: readonly DevinChoice[];
};
export type DevinResolution = { ok: true; binding: DevinBinding } | Failure;

function snapshot({ scope, revision, route, config }: DevinBinding): DevinBinding {
  const { machineID, accountID, organizationID, projectID, runtime } = scope;
  const { providerID, modelID, variant } = route;
  const { modelID: actualModelID, effortID, options } = config;
  return Object.freeze({
    scope: Object.freeze({ machineID, accountID, organizationID, projectID, runtime }),
    revision,
    route: Object.freeze({ providerID, modelID, variant }),
    config: Object.freeze({ modelID: actualModelID, effortID, options: Object.freeze(Object.fromEntries(Object.entries(options))) }),
  });
}

function sameRoute(a: DevinRoute, b: DevinRoute): boolean {
  return a.providerID === b.providerID && a.modelID === b.modelID && a.variant === b.variant;
}

function sameScope(a: DevinScope, b: DevinScope): boolean {
  return a.machineID === b.machineID && a.accountID === b.accountID && a.organizationID === b.organizationID
    && a.projectID === b.projectID && a.runtime === b.runtime;
}

function sameConfig(a: DevinConfig, b: DevinConfig): boolean {
  return a.modelID === b.modelID && a.effortID === b.effortID
    && Object.keys(a.options).length === Object.keys(b.options).length
    && Object.entries(a.options).every(([key, value]) => Object.hasOwn(b.options, key) && b.options[key] === value);
}

function validID(id: string): boolean {
  return id.length > 0 && id === id.trim();
}

function validCatalog({ scope, revision, choices }: DevinCatalog): boolean {
  const routes = new Set<string>();
  return [scope.machineID, scope.accountID, scope.organizationID, scope.projectID, scope.runtime, revision].every(validID)
    && choices.every(({ route, config, name, effortName, effortAliases }) => {
      const key = JSON.stringify([route.providerID, route.modelID, route.variant]);
      if (routes.has(key)) return false;
      routes.add(key);
      return [route.providerID, route.modelID, name, config.modelID].every(validID)
        && (route.variant === undefined || validID(route.variant))
        && (config.effortID === undefined ? effortName === undefined && !effortAliases?.length : validID(config.effortID))
        && Object.entries(config.options).every(([id, value]) => validID(id) && validID(value));
    });
}

const normalize = (value: string) => value.toLowerCase().trim().replace(/\s+/gu, ' ');

function matchText(choices: readonly DevinChoice[], text: string) {
  const literal = normalize(text);
  const wrapped = /^use (.+) subagents?$/u.exec(literal);
  const phrases = wrapped ? [literal, wrapped[1]] : [literal];
  const models: DevinChoice[] = [];
  const matches: DevinChoice[] = [];
  for (const choice of choices) {
    const label = normalize(choice.name);
    const names = [label, label.replace(/ \d+(?:\.\d+)*(?= )/u, ''), ...(choice.aliases ?? []).map(normalize)];
    const efforts = [choice.effortName, choice.config.effortID, ...choice.effortAliases ?? []];
    let known = false;
    const matched = phrases.some((phrase) => names.some((name) => {
      if (!name || (phrase !== name && !phrase.startsWith(`${name} `))) return false;
      known = true;
      const effort = phrase.slice(name.length).trim();
      return !effort || efforts.some((value) => value && normalize(value) === effort);
    }));
    if (matched) matches.push(choice);
    if (known) models.push(choice);
  }
  return { matches, models };
}

export function resolveDevinSelection(catalog: DevinCatalog, request: DevinRequest, authorize: DevinAuthorization): DevinResolution {
  if (!validCatalog(catalog)) return { ok: false, reason: 'invalid-catalog', alternatives: [] };
  const fields = 'text' in request ? ['text'] : ['providerID', 'modelID', 'variant'];
  if (Object.keys(request).some((key) => !fields.includes(key))) {
    return { ok: false, reason: 'invalid-request', alternatives: [] };
  }
  const { choices, scope, revision } = catalog;
  const { matches, models } = 'text' in request
    ? matchText(choices, request.text)
    : { matches: choices.filter(({ route }) => sameRoute(route, request)), models: [] };
  const bind = ({ route, config }: DevinChoice) => snapshot({ scope, revision, route, config });
  if (matches.length === 1) {
    const binding = bind(matches[0]);
    if (authorize(binding) === true) return { ok: true, binding };
  }
  const alternatives = matches.length > 1 ? matches : models.length ? models : choices;
  return {
    ok: false,
    reason: matches.length > 1 ? 'ambiguous' : matches.length ? 'denied' : models.length ? 'unsupported-effort' : 'unavailable',
    alternatives: alternatives.filter((choice) => authorize(bind(choice)) === true),
  };
}

export function revalidateDevinSelection(catalog: DevinCatalog, saved: DevinBinding, authorize: DevinAuthorization): DevinResolution {
  const stale = { ok: false, reason: 'stale', alternatives: [] } as const;
  if (!sameScope(catalog.scope, saved.scope) || catalog.revision !== saved.revision) return stale;
  const result = resolveDevinSelection(catalog, saved.route, authorize);
  if (!result.ok) return result.reason === 'unavailable' ? stale : result;
  return sameConfig(saved.config, result.binding.config) ? result : stale;
}

export function confirmDevinSelection(requested: DevinBinding, actual: DevinBinding | null) {
  const ok = actual !== null && sameScope(requested.scope, actual.scope) && requested.revision === actual.revision
    && sameRoute(requested.route, actual.route) && sameConfig(requested.config, actual.config);
  return { ok, requested: snapshot(requested), actual: actual && snapshot(actual) };
}

export type DevinWorker = Readonly<{ id: string; role: string; override?: DevinRequest }>;
export type DevinWorkerResolution =
  | { ok: true; workers: readonly Readonly<{ id: string; binding: DevinBinding }>[] }
  | { ok: false; workerID: string; reason: Failure['reason'] | 'invalid-worker'; alternatives: readonly DevinChoice[] };

export function resolveDevinWorkers(
  catalog: DevinCatalog,
  workers: readonly DevinWorker[],
  inherited: DevinRequest,
  roles: Readonly<Record<string, DevinRequest>>,
  authorize: (worker: DevinWorker, binding: DevinBinding) => boolean,
): DevinWorkerResolution {
  const plan = new Map<string, DevinBinding>();
  for (const worker of workers) {
    const { id, role } = worker;
    if (!validID(id) || !validID(role) || plan.has(id)) {
      return { ok: false, workerID: id, reason: 'invalid-worker', alternatives: [] };
    }
    const request = worker.override ?? (Object.hasOwn(roles, role) ? roles[role] : inherited);
    const result = resolveDevinSelection(catalog, request, (binding) => authorize(worker, binding));
    if (!result.ok) return { ...result, workerID: id };
    plan.set(id, result.binding);
  }
  return { ok: true, workers: Object.freeze(Array.from(plan, ([id, binding]) => Object.freeze({ id, binding }))) };
}
