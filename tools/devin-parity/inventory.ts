import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ServerDefinitions } from '@opencode/schema/event-manifest';
import { parseSync, Visitor } from 'vite';
import { version, dependencies } from '../../package.json';
import electron from '../../packages/electron/package.json';
import mobile from '../../packages/mobile/package.json';
import vscode from '../../packages/vscode/package.json';
import web from '../../packages/web/package.json';
import { createDynamicAgentToolPluginFragment } from '../../packages/web/server/lib/agent-tool/external-plugin-fragment';
import { pickerRPC } from '../../packages/web/server/lib/devin/display';
import { createAgentShellSetupCode } from '../../packages/web/server/lib/environment/agent-shell';
import { createLimitFailoverSetupCode } from '../../packages/web/server/lib/limit-failover/runtime';
import {
  ACTIONS_BY_TOOL, OPENCHAMBER_ALL_ACTIONS, OPENCHAMBER_USER_ACTIONS,
} from '../../packages/web/server/lib/openchamber-control/actions';
import { reviewSetup } from '../../packages/web/server/lib/opencode/review-plugin';
import { createSessionTitleSetupCode } from '../../packages/web/server/lib/opencode/session-title-plugin';
import { createShellDescriptionHookCode } from '../../packages/web/server/lib/opencode/shell-description-plugin';
import { createPermissionHookSetupCode } from '../../packages/web/server/lib/permission-auto-accept/hook';
import { workerActions, workerPermissions, workerTools } from '../../packages/web/server/lib/pools/worker-policy';
import { reviewTools } from '../../packages/web/server/lib/session-lead/review-contract';
import { isString } from '../../packages/web/server/lib/shared/guards';

const ui = join(import.meta.dir, '../../packages/ui/src');
const controls = new Set(['useDevinPicker', 'DevinDetails', 'devin-options', 'devin', 'ModelSelector', 'ModelControls', 'ModelPickerList', 'ModelMultiSelect', 'useSpaceModelPicker', 'useModelLists', 'GuestModelPicker']);
const scanner = new Bun.Transpiler({ loader: 'tsx', tsconfig: { compilerOptions: { jsx: 'react' } } });

export function pickerImports(path: string, source?: string) {
  if (/\.(?:vitest|test|spec)\.|__tests__|\.d\.ts$/.test(path)) return [];
  return scanner.scanImports(source ?? readFileSync(join(ui, path), 'utf8'), path.endsWith('tsx') ? 'tsx' : 'ts')
    .map(entry => basename(entry.path).replace(/\.[jt]sx?$/, '')).filter(name => controls.has(name));
}

function pickers() {
  const groups: Record<string, string[]> = {};
  for (const file of new Bun.Glob('**/*.{ts,tsx}').scanSync({ cwd: ui })) {
    const path = file.replaceAll('\\', '/');
    for (const name of pickerImports(path)) {
      (groups[`picker/${name}`] ??= []).push(path);
    }
  }
  return groups;
}

export function queueRoutes(source: string) {
  const parsed = parseSync('routes.ts', source);
  if (parsed.errors.length) throw new Error(parsed.errors[0].message);
  const routes: string[] = [];
  new Visitor({
    CallExpression({ callee, arguments: [path] }) {
      if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier' || callee.object.name !== 'app') return;
      if (callee.computed || callee.property.type !== 'Identifier' || path?.type !== 'Literal' || !isString(path.value)
        || !path.value.startsWith('/api/message-queue')) throw new Error('Unknown message queue registration');
      routes.push(`${callee.property.name.toUpperCase()}:${path.value}`);
    },
  }).visit(parsed.program);
  return routes;
}

// Parse generated registrations without starting plugins or reading a bridge file.
function registrations() {
  const { hooksSetup, transformBody } = createDynamicAgentToolPluginFragment();
  const offline = { callbackExpr: 'null' };
  return parseRegistrations({
    agent: hooksSetup, tools: transformBody, review: reviewSetup('null'),
    title: createSessionTitleSetupCode(), shell: createAgentShellSetupCode(offline),
    description: createShellDescriptionHookCode(), permission: createPermissionHookSetupCode(offline),
    failover: createLimitFailoverSetupCode(offline),
    devin: readFileSync(join(import.meta.dir, '../../packages/web/server/lib/devin/server.ts'), 'utf8'),
  });
}

export function parseRegistrations(sources: Record<string, string>) {
  const registered: string[] = [];
  const groups: Record<`hook/${string}/${string}`, string[]> = {};
  for (const [origin, source] of Object.entries(sources)) {
    const parsed = parseSync(origin === 'devin' ? 'server.ts' : `${origin}.mjs`, source);
    if (parsed.errors.length) throw new Error(parsed.errors[0].message);
    // Only resolve direct calls inside a literal for-of loop. A nested callback
    // could shadow the loop variable, so an indirect reference must fail closed.
    const loopArguments = new Map<number, string[]>();
    new Visitor({
      ForOfStatement({ left, right, body }) {
        if (left.type !== 'VariableDeclaration' || left.kind !== 'const' || right.type !== 'ArrayExpression') return;
        const binding = left.declarations[0]?.id;
        if (binding?.type !== 'Identifier') return;
        const values: string[] = [];
        for (const element of right.elements) {
          if (element?.type !== 'Literal' || !isString(element.value)) return;
          values.push(element.value);
        }
        for (const statement of body.type === 'BlockStatement' ? body.body : [body]) {
          if (statement.type !== 'ExpressionStatement') continue;
          const { expression } = statement;
          const call = expression.type === 'AwaitExpression' ? expression.argument : expression;
          if (call.type !== 'CallExpression') continue;
          const arg = call.arguments[0];
          if (arg?.type === 'Identifier' && arg.name === binding.name) loopArguments.set(arg.start, values);
        }
      },
      CallExpression({ callee, arguments: [first] }) {
        if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return;
        const { object, property } = callee;
        if (origin === 'devin' && property.name === 'add' && object.type === 'Identifier' && object.name === 'editor') {
          (groups['hook/devin/provider'] ??= []).push('add');
          return;
        }
        if (origin === 'tools' && property.name === 'add' && object.type === 'Identifier' && object.name === 'tools') {
          if (first?.type !== 'ObjectExpression') throw new Error('Unknown tool definition');
          for (const field of first.properties) {
            if (field.type === 'Property' && field.key.type === 'Identifier' && field.key.name === 'name'
              && field.value.type === 'Literal' && isString(field.value.value)) {
              registered.push(field.value.value);
              return;
            }
          }
          throw new Error('Missing tool name');
        }
        if (object.type !== 'MemberExpression' || object.property.type !== 'Identifier') return;
        if (origin === 'devin' && object.property.name === 'rpc' && property.name === 'register') {
          if (first?.type !== 'Identifier' || first.name !== 'pickerRPC' || groups['hook/devin/rpc']) throw new Error('Unknown Devin RPC registration');
          for (const method of Object.keys(pickerRPC.methods)) {
            const group = method === 'bindWorker' || method === 'resolveWorkers' ? 'hook/devin/worker-rpc'
              : method === 'leadPin' || method === 'leadHistory' || method === 'wakeOutcome' ? 'hook/devin/wake-rpc'
              : method === 'queueIntent' || method === 'queueOutcome' ? 'hook/devin/queue-rpc' : 'hook/devin/rpc';
            (groups[group] ??= []).push(`${pickerRPC.id}/${method}`);
          }
          if (Object.keys(pickerRPC.events).length) throw new Error('Unclassified Devin RPC events');
          return;
        }
        if (origin === 'devin' && object.property.name === 'provider' && property.name === 'transform') {
          (groups['hook/devin/provider'] ??= []).push('transform');
          return;
        }
        if (origin === 'devin' && object.property.name === 'event' && property.name === 'subscribe') {
          if (first?.type === 'ObjectExpression') {
            for (const field of first.properties) {
              if (field.type !== 'Property' || field.key.type !== 'Identifier' || field.key.name !== 'types') continue;
              if (field.value.type !== 'ArrayExpression') break;
              for (const type of field.value.elements) {
                if (type?.type !== 'Literal' || !isString(type.value)) throw new Error('Unknown Devin event');
                (groups['hook/devin/event'] ??= []).push(type.value);
              }
              return;
            }
          }
          throw new Error('Unknown Devin subscription');
        }
        if (property.name !== 'hook') return;
        const hooks = groups[`hook/${origin}/${object.property.name}`] ??= [];
        const names = first?.type === 'Literal' && isString(first.value) ? [first.value]
          : first?.type === 'Identifier' ? loopArguments.get(first.start) : undefined;
        if (!names) throw new Error(`Unknown ${origin} hook`);
        hooks.push(...names);
      },
    }).visit(parsed.program);
  }
  return { registered, ...groups };
}

function events() {
  const groups: Record<string, string[]> = {};
  for (const { type } of ServerDefinitions) {
    const [domain, topic] = type.split('.');
    const key = domain === 'session' ? `event/session/${topic}` : 'event/other';
    (groups[key] ??= []).push(type);
  }
  return groups;
}

export function internalActions(service: readonly string[]) {
  const exposed = new Set([...Object.values(ACTIONS_BY_TOOL).flat(), ...OPENCHAMBER_USER_ACTIONS]);
  const missing = exposed.difference(new Set(service));
  if (missing.size) throw new Error(`Missing service actions: ${[...missing].join(', ')}`);
  return service.filter(name => !exposed.has(name));
}

export function inventory() {
  const hostOnly = internalActions(OPENCHAMBER_ALL_ACTIONS);
  const groups = {
    pins: [`OpenChamber@${version}`, `schema@${dependencies['@opencode/schema']}`],
    'host/web': [`web@${web.version}`, `server@${web.devDependencies['@opencode/server']}`],
    'host/electron': [`desktop@${electron.version}`, `server@${electron.devDependencies['@opencode/server']}`],
    'host/vscode': [`extension@${vscode.version}`, `client@${vscode.dependencies['@opencode/client']}`],
    'host/mobile': [`mobile@${mobile.version}`],
    ...ACTIONS_BY_TOOL,
    'host/user': OPENCHAMBER_USER_ACTIONS, 'host/internal': hostOnly,
    'host/message-queue': queueRoutes(readFileSync(join(import.meta.dir, '../../packages/web/server/lib/message-queue/routes.ts'), 'utf8')),
    'role/review': reviewTools.map(tool => tool.name),
    'role/squad-allow': workerTools, 'role/squad-control': workerActions,
    'role/squad-deny': workerPermissions([]).filter(rule => rule.effect === 'deny').map(rule => rule.action),
    ...registrations(), ...pickers(), ...events(),
  };
  return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([key, names]) => [key, ...[...new Set(names)].sort()].join(' ')).join('\n');
}

const baseline = join(import.meta.dir, 'baseline.txt');

function rows(text: string) {
  return new Set(text.trim().split(/\r?\n/).flatMap(line => {
    const [group, ...names] = line.split(' ');
    return names.map(name => `${group} ${name}`);
  }));
}

export function audit(actual: string, reviewed = readFileSync(baseline, 'utf8')) {
  const current = rows(actual);
  const expected = rows(reviewed);
  const changes = [
    ...[...current.difference(expected)].map(row => `Unclassified: ${row}`),
    ...[...expected.difference(current)].map(row => `Removed: ${row}`),
  ];
  if (changes.length) throw new Error(changes.join('\n'));
  return `${current.size} reviewed inventory entries. Devin runtime verification pending on all hosts.`;
}

if (import.meta.main) {
  const current = inventory();
  if (process.argv.includes('--update')) await Bun.write(baseline, `${current}\n`);
  else console.log(audit(current));
}
