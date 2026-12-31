import { expect, test } from 'bun:test';
import { ACTIONS_BY_TOOL, OPENCHAMBER_ALL_ACTIONS } from '../../packages/web/server/lib/openchamber-control/actions';
import { audit, internalActions, inventory, parseRegistrations, pickerImports, queueRoutes } from './inventory';

test('message queue HTTP verbs, paths and dynamic registrations require review', () => {
  const path = '/api/message-queue/sessions/:sessionId/items/:itemId/send';
  const route = `app.post('${path}', send)`;
  expect(queueRoutes(route)).toEqual([`POST:${path}`]);
  expect(() => queueRoutes('app.post(path, send)')).toThrow('Unknown message queue registration');
  expect(() => audit(`host/message-queue ${queueRoutes(route.replace('post', 'put'))[0]}`, `host/message-queue POST:${path}`))
    .toThrow('Unclassified: host/message-queue PUT:');
});

test('discovered host capabilities match the reviewed baseline', () => {
  audit(inventory());
}, 30_000);

test('a newly exposed action and a new picker caller require classification', () => {
  const actions = `openchamber ${ACTIONS_BY_TOOL.openchamber.join(' ')}`;
  const imports = pickerImports('Example.tsx', `
    // import { ModelControls } from './ModelControls';
    import { ModelSelector as Choice } from '@/components/sections/agents/ModelSelector';
    export const Example = () => <Choice />;
  `);
  expect(imports).toEqual(['ModelSelector']);
  const extra = `${actions} session.example\npicker/${imports[0]} Example.tsx`;
  expect(() => audit(extra, actions)).toThrow('Unclassified: openchamber session.example\nUnclassified: picker/ModelSelector Example.tsx');
  expect(() => audit(actions, extra)).toThrow('Removed: openchamber session.example');
});

test('only production picker callers count', () => {
  const source = `import { ModelSelector } from './ModelSelector'; export const Demo = () => <ModelSelector />;`;
  expect(pickerImports('Demo.tsx', source)).toEqual(['ModelSelector']);
  for (const path of ['Demo.vitest.tsx', 'Demo.spec.tsx', 'Demo.test.tsx', '__tests__/Demo.tsx']) {
    expect(pickerImports(path, source)).toEqual([]);
  }
});

test('hook names follow the actual loop and reject unknown iterables', () => {
  const hooks = (iterable: string) => parseRegistrations({
    review: `for (const hookName of ${iterable}) { await ctx.session.hook(hookName, cb) }`,
  });
  expect(hooks(`['context', 'prompt']`)).toEqual({ registered: [], 'hook/review/session': ['context', 'prompt'] });
  expect(() => hooks('dynamicHooks')).toThrow('Unknown review hook');
  expect(() => hooks(`['context', other]`)).toThrow('Unknown review hook');
});

test('a missing Devin registration or subscription is a coverage regression', () => {
  const registrations = (devin: string) => Object.entries(parseRegistrations({ devin }))
    .map(([key, names]) => [key, ...names].join(' ')).join('\n');
  const required = registrations(`
    const name: string = 'Devin';
    await ctx.provider.transform(editor => editor.add(info));
    await ctx.aisdk.hook('sdk', install);
    await ctx.tool.hook('execute.after', finish);
    ctx.event.subscribe({ types: ['permission.asked', 'permission.replied'] });
  `);
  const missing = registrations(`ctx.event.subscribe({ types: ['permission.asked'] });`);
  expect(() => audit(missing, required)).toThrow('Removed: hook/devin/provider add');
  expect(() => audit(missing, required)).toThrow('Removed: hook/devin/provider transform');
  expect(() => audit(missing, required)).toThrow('Removed: hook/devin/aisdk sdk');
  expect(() => audit(missing, required)).toThrow('Removed: hook/devin/tool execute.after');
  expect(() => audit(missing, required)).toThrow('Removed: hook/devin/event permission.replied');
});

test('display RPC additions, missing bindings and unknown registrations require review', () => {
  const source = 'await ctx.rpc.register(pickerRPC, handlers);';
  const group = 'hook/devin/rpc';
  const bindings: Record<string, string[]> = parseRegistrations({ devin: source });
  const methods = bindings[group] ?? [];
  expect(bindings['hook/devin/queue-rpc']?.toSorted()).toEqual(['openchamber.devin/queueIntent', 'openchamber.devin/queueOutcome']);
  expect(bindings['hook/devin/worker-rpc']?.toSorted()).toEqual(['openchamber.devin/bindWorker', 'openchamber.devin/resolveWorkers']);
  const expected = `${group} openchamber.devin/confirmed openchamber.devin/picker openchamber.devin/selected`;
  audit([group, ...methods].join(' '), expected);
  expect(() => audit('', expected)).toThrow('Removed: hook/devin/rpc openchamber.devin/confirmed');
  expect(() => audit(`${expected} openchamber.devin/extra`, expected)).toThrow('Unclassified: hook/devin/rpc');
  expect(() => parseRegistrations({ devin: source.replace('pickerRPC', 'other') })).toThrow('Unknown Devin RPC registration');
  expect(() => parseRegistrations({ devin: source.repeat(2) })).toThrow('Unknown Devin RPC registration');
});

test('a tool cannot keep advertising actions lost from the service registry', () => {
  const browser = ACTIONS_BY_TOOL.openchamber_web;
  const withoutBrowser = OPENCHAMBER_ALL_ACTIONS.filter(name => !browser.includes(name));
  expect(() => internalActions(withoutBrowser)).toThrow(`Missing service actions: ${browser.join(', ')}`);
});
