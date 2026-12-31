import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callContext } from '../agent-tool/call-context.js';
import { createOwnedWorkers } from '../openchamber-sessions/owned-workers.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createDevinTurnStore } from '../watch/devin-turn-store.js';
import { readDevinTurns } from '../watch/devin-turn.js';
import { createOpenChamberControlService } from './service.js';

const owner = 'ses_owner';
const child = 'ses_child';
const selection = { agent: 'build', modelID: `local-${'a'.repeat(64)}`, revision: 'b'.repeat(64) };
const pin = { ...selection, owner, origin: 'msg_user', directory: '/repo', projectID: 'global', providerID: 'devin', variant: 'default', mark: 1 };
const worker = { ...selection, version: 1, ownerID: owner, directory: pin.directory, workerID: 'one', bindingID: 'c'.repeat(64), label: 'Neon', denies: [] };
let dataDir;
let db;
let watch;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'worker-return-'));
  db = openOrchestrator(dataDir);
  watch = createDevinTurnStore(db);
});
afterEach(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }); });
const turn = () => readDevinTurns(db, owner).value?.[0];

function setup({ status = 'active', change = {}, lead = true, callID = 'devin_abc', enabled = true } = {}) {
  const session = { ...selection, location: { directory: pin.directory }, projectID: pin.projectID, model: { id: selection.modelID, providerID: 'devin' } };
  const parent = { ...session, id: owner, metadata: lead ? { openchamber: { lead: { at: pin.mark } } } : {} };
  const assigned = { ...session, id: child, metadata: { openchamber: { kind: 'operator-child', parentID: owner, devinWorker: true } } };
  const bind = vi.fn(() => turn());
  const prompt = vi.fn(async ({ id }) => ({ id }));
  const register = vi.fn(async () => ({ id: 'dispatch-saved' }));
  const client = {
    session: { get: async ({ sessionID }) => sessionID === child ? assigned : parent, inbox: { list: async () => [] }, active: async () => ({}), prompt },
    rpc: { call: async ({ method }) => {
      if (method === 'leadPin') return { output: { version: 1, status, pin: { ...pin, ...change } } };
      if (method === 'bindWorker') { bind(); return { output: { version: 1, bound: true } }; }
      return { output: { version: 1, selected: { modelID: worker.modelID, label: worker.label }, revision: worker.revision } };
    } },
  };
  const ownedWorkers = createOwnedWorkers(dataDir, () => client);
  const service = createOpenChamberControlService({
    devinWatch: () => enabled ? watch : null, dispatchResults: { register },
    sessionService: {
      ownedWorkers: { claim: async () => worker },
      create: async (_, options) => {
        const sent = await ownedWorkers.prompt(client, options.worker, { sessionID: child, text: 'Check' });
        return { sessionId: child, assignmentId: sent.id, directory: pin.directory, promptDispatched: true };
      },
    },
  });
  const context = callContext('session.create', { callID }, owner, {});
  const run = () => service.execute('session.create', { ownWork: true, prompt: 'Check', workerRef: 'claimed' }, pin.directory, context);
  return { run, register, prompt, bind };
}

it('enrolls before binding, then links only the durable result registration', async () => {
  const { run, bind, prompt, register } = setup();
  const result = await run();
  const assignmentID = result.assignmentId;
  const member = { ...selection, assignmentID, child, workerID: worker.workerID, bindingID: worker.bindingID };
  expect(bind.mock.results[0].value).toMatchObject({ pin, members: [member] });
  expect(prompt.mock.calls[0][0]).toEqual({ sessionID: child, text: 'Check', id: assignmentID });
  expect(register.mock.calls[0][0].devinAssignmentID).toBe(assignmentID);
  expect(turn().members).toEqual([{ ...member, registrationID: 'dispatch-saved' }]);
  expect(JSON.stringify(result)).not.toContain('bindingID');
  await expect(run()).rejects.toThrow();
  expect(prompt).toHaveBeenCalledTimes(1);
});

it.each([{ status: 'complete' }, { change: { owner: 'ses_other' } }, { change: { mark: 2 } }, { change: { revision: '0'.repeat(64) } }])('refuses a stale Lead before bind or prompt %j', async options => {
  const { run, bind, prompt } = setup(options);
  await expect(run()).rejects.toThrow();
  expect(bind).not.toHaveBeenCalled();
  expect(prompt).not.toHaveBeenCalled();
});

it.each([{ lead: false }, { callID: 'ordinary' }, { enabled: false }])('keeps ordinary result delivery %j', async options => {
  const { run, register } = setup(options);
  expect((await run()).resultDelivery.status).toBe('pending');
  expect(register.mock.calls[0][0]).not.toHaveProperty('devinAssignmentID');
  expect(turn()).toBeUndefined();
});

it('leaves a lost prompt acknowledgment unregistered', async () => {
  const { run, register, prompt } = setup();
  prompt.mockResolvedValueOnce({ id: 'wrong' });
  await expect(run()).rejects.toThrow();
  expect(register).not.toHaveBeenCalled();
  expect(turn().members[0]).not.toHaveProperty('registrationID');
});

it('keeps the obligation when the result store refuses registration', async () => {
  const { run, register } = setup();
  register.mockRejectedValueOnce(new Error('capacity'));
  expect((await run()).resultDelivery.status).toBe('not-scheduled');
  expect(turn().members[0]).not.toHaveProperty('registrationID');
});

it('does not undo the ordinary subscription when writing the private link fails', async () => {
  const { run } = setup();
  watch.registered = () => { throw new Error('write failed'); };
  expect((await run()).resultDelivery.status).toBe('pending');
  expect(turn().members[0]).not.toHaveProperty('registrationID');
});
