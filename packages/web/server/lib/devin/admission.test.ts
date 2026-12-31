import { describe, expect, it } from 'vitest';
import { guardPrompt, settleBatch, verifyBatch } from './admission.js';
import { checkBatch, sealPrompt } from './managed.js';
import type { DevinHost } from './picker.js';

const modelID = `local-${'a'.repeat(64)}`;
const revision = 'b'.repeat(64);
const model = { providerID: 'devin', id: modelID, variant: 'default' };
const ordinary = { providerID: 'ordinary', id: 'one', variant: 'default' };
const session = { id: 'ses_one', agent: 'build', model, projectID: 'project', location: { directory: '/fixture' } };
const input = (messageID: string) => ({ version: 1 as const, sessionID: session.id, messageID, agent: session.agent, revision, modelID });
const row = (id: string) => ({ id, type: 'user' as const, metadata: { openchamberDevin: { ...input(id), assignmentID: null } } });
const first = row('msg_first');
const second = row('msg_second');
const loaded = { session, model: { ref: model }, agent: { id: session.agent }, messages: [first, second] };
const store = () => {
  const map = new Map<string, Parameters<DevinHost['storage']['set']>[1]>();
  const storage: DevinHost['storage'] = { async get(key) { return map.get(key); }, async set(key, value) { map.set(key, value); } };
  return storage;
};

describe('managed prompt admission', () => {
  it('requires a host check on the same event before native materialization', async () => {
    const submitted = input(first.id);
    const event = { sessionID: session.id, messageID: first.id, metadata: { openchamberDevin: submitted } };
    const host = { storage: store(), async session() { return session; } };
    const picker = { async selected() { return { version: 1 as const, revision, selected: { modelID, label: 'Low' } }; } };
    const hook = guardPrompt(host, picker, new AbortController().signal);
    expect(() => sealPrompt(session, first.id, first.metadata, undefined)).toThrow();
    await hook(event);
    const verified = first.metadata.openchamberDevin;
    expect(event).toHaveProperty('messageID', first.id);
    expect(event).toMatchObject({ [Symbol.for('openchamber.devin.admitted')]: verified });
    expect(sealPrompt(session, first.id, first.metadata, verified)).toEqual(first.metadata);
    expect(() => sealPrompt({ ...session, model: ordinary }, first.id, event.metadata, verified)).toThrow();
    expect(() => sealPrompt({ ...session, revert: {} }, first.id, event.metadata, verified)).toThrow();
    await expect(hook({ ...event, metadata: {} })).rejects.toThrow();
    for (const change of [{ revision: 'c'.repeat(64) }, { sessionID: 'other' }, { agent: 'review' }, { messageID: 'msg_other' }, { modelID: `local-${'e'.repeat(64)}` }, { variant: 'low' }]) {
      await expect(hook({ ...event, metadata: { openchamberDevin: { ...submitted, ...change } } })).rejects.toThrow();
    }
    expect(sealPrompt({ ...session, model: ordinary }, first.id, undefined, undefined)).toBeUndefined();
  });

  it('validates every queued and steering ID, including an earlier stale input with a valid last user', () => {
    const items = [first, second];
    expect(checkBatch(loaded, session, items, undefined)?.users).toEqual([first.id, second.id]);
    for (const change of [{ revision: 'expired' }, { agent: 'review' }, { messageID: second.id }, { sessionID: 'other' }, { modelID: 'other' }]) {
      const stale = { ...first, metadata: { openchamberDevin: { ...first.metadata.openchamberDevin, ...change } } };
      expect(() => checkBatch(loaded, session, [stale, second], undefined)).toThrow();
    }
    expect(() => checkBatch(loaded, session, [{ id: first.id, type: 'user' }, second], undefined)).toThrow();
    expect(() => checkBatch(loaded, session, [second, first], undefined)).toThrow();
    for (const current of [{ ...session, agent: 'review' }, { ...session, model: ordinary }, { ...session, model: { ...model, variant: 'low' } }]) {
      expect(() => checkBatch(loaded, current, items, undefined)).toThrow();
      expect(() => checkBatch({ ...loaded, model: { ref: current.model }, agent: { id: current.agent } }, current, items, undefined)).toThrow();
    }
  });

  it('rechecks the exact batch after preparation and releases only delivered IDs', async () => {
    const storage = store();
    const turn = { ...input(second.id), users: [first, second] };
    const binding = checkBatch(loaded, session, turn.users, undefined);
    if (!binding) throw new Error('Missing managed selection');
    await storage.set(`devin-batch/${session.id}`, binding);
    await storage.set(`devin-held/${session.id}`, ['stopped', first.id, second.id]);
    await expect(verifyBatch(storage, 'other', turn)).rejects.toThrow();
    await expect(verifyBatch(storage, revision, { ...turn, users: [row('extra'), first, second] }, true)).rejects.toThrow();
    await expect(verifyBatch(storage, revision, { ...turn, users: [second] })).rejects.toThrow();
    await expect(verifyBatch(storage, revision, { ...turn, users: [first, row('extra'), second] })).rejects.toThrow();
    await settleBatch(storage, revision, turn, { status: 'refusal', confirmation: revision });
    expect(await storage.get(`devin-held/${session.id}`)).toEqual(['stopped']);
    expect(await storage.get(`devin-private/${session.id}`)).toEqual([first.id, second.id]);
  });

  it.each(['complete', 'refusal', 'empty', 'cancelled'] as const)('records %s for one queued ID only', async status => {
    const storage = store();
    const queued = { ...second, metadata: { ...second.metadata, openchamberDevinQueue: true } };
    const turn = { ...input(second.id), users: [first, queued] };
    expect(() => checkBatch(loaded, session, turn.users, undefined)).toThrow();
    const binding = checkBatch(loaded, session, [queued], undefined);
    if (!binding) throw new Error('Missing binding');
    await storage.set(`devin-batch/${session.id}`, binding);
    await storage.set(`devin-held/${session.id}`, [first.id, second.id]);
    await settleBatch(storage, revision, turn, { status: 'unknown', confirmation: revision });
    expect(await storage.get(`devin-held/${session.id}`)).toEqual([first.id, second.id]);
    expect(await storage.get(`devin-outcome/${session.id}/${second.id}`)).toBeUndefined();
    await settleBatch(storage, revision, turn, { status, confirmation: revision });
    expect(await storage.get(`devin-held/${session.id}`)).toEqual([first.id]);
    expect(await storage.get(`devin-outcome/${session.id}/${first.id}`)).toBeUndefined();
    expect(await storage.get(`devin-outcome/${session.id}/${second.id}`)).toEqual({ status, confirmation: revision });
  });

  it('rejects revoked squad wakes and ordinary worker substitutions without a Devin runtime', () => {
    const link = { poolId: 'pool', poolFence: 'fence', poolModel: 'ordinary/one', poolAgent: 'build' };
    const worker = { ...session, model: ordinary, metadata: { openchamber: link } };
    const context = { ...loaded, session: worker, model: { ref: ordinary } };
    const wake = { id: 'wake', type: 'synthetic' as const, metadata: { source: 'openchamber-pool', poolId: 'pool', poolFence: 'fence' } };
    let approved = true;
    const policy = (request: { model: string }) => { if (!approved || request.model !== link.poolModel) throw new Error('Revoked'); };
    const claim = { poolId: link.poolId, model: link.poolModel, agent: link.poolAgent };
    expect(checkBatch(context, worker, [wake], undefined, policy, claim)).toBeUndefined();
    expect(() => checkBatch(context, worker, [wake], undefined, policy)).toThrow();
    const prior = { ...worker, metadata: { openchamber: { kind: 'workflow-agent', poolId: 'pool_existing', poolFence: 'old' } } };
    const unmarked = { ...context, session: prior };
    const check = () => checkBatch(unmarked, prior, [], undefined, policy, undefined, ({ poolId, sessionID }) => {
      if (!approved || poolId !== 'pool_existing' || sessionID !== session.id) throw new Error('Needs guard');
    });
    expect(check()).toBeUndefined();
    approved = false;
    expect(check).toThrow('Needs guard');
    approved = true;
    const detached = { ...worker, metadata: {} };
    expect(() => checkBatch({ ...context, session: detached }, detached, [wake], undefined, policy, claim)).toThrow();
    expect(() => checkBatch(context, worker, [{ ...wake, metadata: { ...wake.metadata, poolFence: 'old' } }], undefined, policy, claim)).toThrow();
    expect(() => checkBatch(context, { ...worker, model }, [wake], undefined, policy, claim)).toThrow();
    approved = false;
    expect(() => checkBatch(context, worker, [wake], undefined, policy, claim)).toThrow('Revoked');
  });
});
