import { realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readDevinCatalog } from './catalog/index.js';
import { pickerRPC } from './display.js';
import { confirmationID, journalOwner, saveBinding } from './journal.js';
import { createDevinPicker, type DevinHost } from './picker.js';

const directory = realpathSync(process.cwd());
const context = { signal: new AbortController().signal };
const request = { version: 1 as const, ownerID: 'lead', inherited: 'use gemini neon xhigh subagents',
  workers: ['first', 'second'].map(id => ({ id, role: 'researcher', agent: 'build' })) };

async function fixture(ambiguous = false) {
  const variants = [{ model_uid: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh' }, { model_uid: 'other', label: 'Other' }];
  if (ambiguous) variants.push({ model_uid: 'gemini-5-neon-xhigh', label: 'Gemini 5 Neon XHigh' });
  const listing = JSON.stringify({ families: [{ family_uid: 'gemini', family_label: 'Gemini', variants }] });
  const catalog = await readDevinCatalog(directory, 'fixture', async operation => operation === 'models' ? listing : 'Logged in\nEmail: example@example.invalid');
  const choice = catalog.choices[0];
  if (!choice) throw new Error('Missing fixture');
  const location = { directory };
  const projectID = 'project';
  const modelID = choice.route.modelID;
  const provider = { id: 'devin', package: 'aisdk:openchamber-devin', activation: 'enabled' } as const;
  const models = catalog.choices.map(({ route, name }) => ({ id: route.modelID, providerID: 'devin', modelID: route.modelID,
    enabled: true, package: provider.package, variants: [], name }));
  const parent = { id: 'lead', projectID, location, agent: 'lead', model: { providerID: 'other', id: 'unchanged' } };
  const children = request.workers.map(({ id }) => ({ id, projectID, location, agent: 'build', model: { providerID: 'devin', id: modelID },
    metadata: { openchamber: { kind: 'operator-child', parentID: 'lead', devinWorker: true } } }));
  const storage = new Map<string, Parameters<DevinHost['storage']['set']>[1]>();
  const host: DevinHost = {
    directory, projectID, workspaceID: undefined, active: () => true,
    async provider() { return { location, data: provider }; }, async models() { return { location, data: models }; },
    async session(id) { return children.find(item => item.id === id) ?? parent; }, async check() {},
    storage: { async get(key) { return storage.get(key); }, async set(key, value) { storage.set(key, structuredClone(value)); } },
  };
  const rpc = createDevinPicker(catalog, host);
  const resolve = () => rpc.resolveWorkers(pickerRPC.methods.resolveWorkers.input.parse(request), context);
  async function plans() {
    const result = pickerRPC.methods.resolveWorkers.output.parse(await resolve());
    if (!result.ok) throw new Error(result.reason);
    return result.workers.map(row => ({ version: 1 as const, ownerID: parent.id, workerID: row.id, sessionID: row.id, agent: 'build',
      modelID: row.modelID, revision: row.revision, bindingID: row.bindingID, messageID: `msg_${row.id}` }));
  }
  return { rpc, resolve, plans, storage, catalog, choice, parent, children, models, host, modelID };
}

describe('managed worker pins', () => {
  it('resolves both children without changing the Lead and proves only submitted turns', async () => {
    const { rpc, plans, catalog, choice, storage, parent, children, modelID } = await fixture();
    const assignments = await plans();
    expect(assignments.map(plan => plan.modelID)).toEqual([modelID, modelID]);
    expect(storage.size).toBe(0);
    for (const plan of assignments) {
      const child = children.find(item => item.id === plan.sessionID);
      if (!child) throw new Error('Missing child');
      await expect(rpc.identity(child, context.signal)).rejects.toThrow();
      await rpc.bindWorker(plan, context);
      const identity = await rpc.identity(child, context.signal, [plan.messageID]);
      const owner = journalOwner(directory, child.id, identity, child.agent, catalog.scope);
      const query = { version: 1 as const, sessionID: child.id, messageID: plan.messageID };
      expect((await rpc.confirmed(query, context)).confirmed).toBeNull();
      storage.set(`devin-v1/${child.id}`, { owner, messageID: plan.messageID, acp: 'acp', status: 'pending', history: [], calls: [], reply: null,
        ...saveBinding({ ...choice, scope: catalog.scope, revision: catalog.revision }),
        confirmations: [confirmationID(owner, catalog.revision, modelID, plan.messageID)],
        selectors: [{ id: 'model', category: null, value: choice.config.modelID, label: choice.label }, { id: 'mode', category: null, value: 'ask', label: 'Ask' }] });
      expect((await rpc.confirmed(query, context)).confirmed).toEqual({ modelID, label: choice.name });
      expect((await rpc.confirmed({ ...query, messageID: 'other' }, context)).confirmed).toBeNull();
    }
    expect(parent.model).toEqual({ providerID: 'other', id: 'unchanged' });
  });

  it('applies role and worker overrides before the inherited phrase', async () => {
    const { rpc, catalog, modelID } = await fixture();
    const alternate = catalog.choices[1]?.route.modelID;
    const result = await rpc.resolveWorkers({ ...request, roles: { researcher: `devin/${alternate}` },
      workers: request.workers.map(row => row.id === 'first' ? { ...row, override: request.inherited } : row) }, context);
    expect(result).toMatchObject({ ok: true, workers: [{ modelID }, { modelID: alternate }] });
  });

  it('refuses ambiguity among enabled rows, denied owners and disabled rows', async () => {
    const ambiguous = await fixture(true);
    expect(await ambiguous.resolve()).toMatchObject({ ok: false, reason: 'ambiguous' });
    for (const row of ambiguous.models) row.enabled = row.id === ambiguous.modelID;
    expect(await ambiguous.resolve()).toMatchObject({ ok: true });
    const { host, models, resolve, storage } = await fixture();
    host.check = async input => { if (input.sessionID === 'lead') throw new Error('denied'); };
    expect(await resolve()).toMatchObject({ ok: false, reason: 'denied', alternatives: [] });
    host.check = async () => {};
    for (const model of models) model.enabled = false;
    expect(await resolve()).toMatchObject({ ok: false, reason: 'denied' });
    expect(storage.size).toBe(0);
  });

  it('checks the current Squad fence on bind, reuse and execution', async () => {
    const { rpc, plans, host, children } = await fixture();
    const [plan] = await plans();
    const [child] = children;
    if (!plan || !child) throw new Error('Missing child');
    const metadata = { openchamber: { ...child.metadata.openchamber, kind: 'workflow-agent', poolId: 'pool_1', poolFence: 'fence1' } };
    const squad = { ...child, metadata };
    const session = host.session;
    host.session = async id => id === child.id ? squad : session(id);
    await expect(rpc.bindWorker(plan, context)).rejects.toThrow();
    await rpc.bindWorker({ ...plan, fence: 'fence1' }, context);
    let approved = true;
    host.squadPolicy = input => {
      if (!approved || input.bindingID !== plan.bindingID || input.poolFence !== metadata.openchamber.poolFence) throw new Error('Revoked');
    };
    const owner = await rpc.identity(squad, context.signal, [plan.messageID]);
    approved = false;
    await expect(rpc.identity(squad, context.signal, [plan.messageID])).rejects.toThrow('Revoked');
    approved = true;
    metadata.openchamber.poolFence = 'fence2';
    await expect(rpc.identity(squad, context.signal, [plan.messageID])).rejects.toThrow();
    await rpc.bindWorker({ ...plan, messageID: 'msg_next', fence: 'fence2' }, context);
    expect(await rpc.identity(squad, context.signal, ['msg_next'])).toBe(owner);
    await expect(rpc.identity(squad, context.signal, [plan.messageID])).rejects.toThrow();
  });

  it('rejects stale revision, owner changes, revoked rules and switched providers before execution', async () => {
    const { rpc, plans, children, host, catalog } = await fixture();
    const [plan, other] = await plans();
    const [child] = children;
    if (!plan || !other || !child) throw new Error('Missing children');
    await expect(rpc.bindWorker({ ...plan, bindingID: other.bindingID }, context)).rejects.toThrow();
    await expect(rpc.bindWorker({ ...plan, revision: '0'.repeat(64) }, context)).rejects.toThrow();
    await rpc.bindWorker(plan, context);
    const check = () => rpc.identity(child, context.signal, [plan.messageID]);
    await expect(rpc.identity(child, context.signal, ['msg_other'])).rejects.toThrow();
    await expect(createDevinPicker({ ...catalog, revision: '0'.repeat(64) }, host).identity(child, context.signal)).rejects.toThrow();
    child.metadata.openchamber.parentID = 'different';
    await expect(check()).rejects.toThrow();
    child.metadata.openchamber.parentID = 'lead';
    child.model.providerID = 'other';
    await expect(check()).rejects.toThrow();
    child.model.providerID = 'devin';
    host.check = async input => { if (input.sessionID === 'lead' && input.action === 'provider.use') throw new Error('denied'); };
    await expect(check()).rejects.toThrow();
  });
});
