import { expect, test } from 'bun:test';
import { ACTIONS_BY_TOOL, OPENCHAMBER_ALL_ACTIONS } from '../../packages/web/server/lib/openchamber-control/actions';
import { audit, internalActions, inventory, parseRegistrations, pickerImports } from './inventory';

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

test('a tool cannot keep advertising actions lost from the service registry', () => {
  const browser = ACTIONS_BY_TOOL.openchamber_web;
  const withoutBrowser = OPENCHAMBER_ALL_ACTIONS.filter(name => !browser.includes(name));
  expect(() => internalActions(withoutBrowser)).toThrow(`Missing service actions: ${browser.join(', ')}`);
});
