import { expect, test } from 'vitest';
import { inheritedDenies } from './owned-workers.js';
import { registerManagedReportGate } from '../opencode/managed-report-gate.js';

const gate = { action: 'openchamber_report', resource: '*', effect: 'deny' };
const shell = { action: 'shell', resource: '*', effect: 'deny' };
const hook = '/instance/permission-hook/openchamber-permission-hook';
const managed = { type: 'document', path: '/instance/opencode.managed.json', info: { plugins: [hook], permissions: [gate] } };

function inherited(config, agent, permissions) {
  return inheritedDenies({
    config: { get: async () => config },
    agent: { get: async () => ({ data: { id: 'build', permissions: agent } }) },
    session: { get: async () => ({ id: 'owner', agent: 'build', location: { directory: '/repo' }, permissions }) },
  }, 'owner', '/repo');
}

test('owned workers can report without losing explicit session or agent restrictions', async ({ onTestFinished }) => {
  expect(await inherited([managed], [gate], [])).toEqual([gate]);
  const release = registerManagedReportGate(hook, managed.path);
  onTestFinished(() => { release(); });
  expect(await inherited([managed], [gate, shell], [])).toEqual([shell]);
  expect(await inherited([managed], [gate], [gate])).toEqual([gate]);
  expect(await inherited([managed], [gate, gate], [])).toEqual([gate]);
  expect(await inherited([{ ...managed, path: '/repo/opencode.json' }], [gate], [])).toEqual([gate]);
});
