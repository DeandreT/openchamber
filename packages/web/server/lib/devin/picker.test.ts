import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { devinInputs } from './context.js';
import { describe, expect, it } from 'vitest';
import { devinCliPath } from '../opencode/devin-policy.js';
import { readDevinCatalog } from './catalog/index.js';
import { checkpoint as checkpointSchema, confirmationID, journalOwner, saveBinding } from './journal.js';
import { createDevinPicker } from './picker.js';
import { pickerRPC } from './display.js';

const directory = realpathSync(process.cwd());
const request = { version: 1 as const };
const query = { ...request, sessionID: 'ses_one', messageID: 'msg_one' };
const context = { signal: new AbortController().signal };
const provider = { id: 'devin', package: 'aisdk:openchamber-devin', activation: 'enabled' } as const;
const lead = '$1 / 1M input · $0.1 / 1M cached input · $3 / 1M output';
const sidekick = '$0.5 / 1M Sidekick input · $0.05 / 1M Sidekick cached input · $2 / 1M Sidekick output';

async function fixture() {
  const listing = { families: [{
    family_uid: 'private-family', family_label: 'Fusion', aliases: ['private-alias'], slug: 'private-slug', variants: [
      { model_uid: 'private-id', label: 'Fusion XHigh', max_context_tokens: 1000, max_output_tokens: 500, cost_summary: `${lead} · ${sidekick}` },
      { model_uid: 'second-id', label: 'Fusion Low' }, { model_uid: 'third-id', label: 'Hidden', disabled: true },
    ],
  }] };
  const catalog = await readDevinCatalog(directory, 'fixture', async operation => operation === 'models'
    ? JSON.stringify(listing) : 'Logged in\nEmail: private@example.invalid\nTeam ID: private-team');
  const first = catalog.choices[0];
  if (!first) throw new Error('Missing fixture');
  const modelID = first.route.modelID;
  const location = { directory };
  const data = catalog.choices.map(({ route, label }) => ({
    id: route.modelID, modelID: route.modelID, providerID: 'devin', enabled: route.modelID === modelID, name: label, package: provider.package, variants: [],
  }));
  const session = { id: query.sessionID, location: { directory }, projectID: 'project', agent: 'lead', model: { providerID: 'devin', id: modelID } };
  const owner = journalOwner(directory, session.id, JSON.stringify([undefined, session.projectID, undefined]), session.agent, catalog.scope);
  const { revision, scope } = catalog;
  const saved = {
    ...saveBinding({ ...first, revision, scope }), owner, acp: 'private-acp', messageID: query.messageID,
    status: 'pending', history: [], calls: [], reply: null, confirmations: [confirmationID(owner, revision, modelID, query.messageID)],
    selectors: [{ id: 'mode', category: null, label: 'Ask', value: 'ask' }, { id: 'model', category: null, label: first.label, value: first.config.modelID }],
  };
  const env: NodeJS.ProcessEnv = { OPENCHAMBER_DEVIN: '1', OPENCHAMBER_DEVIN_CLI: process.execPath };
  const checks: unknown[] = [];
  const host: Parameters<typeof createDevinPicker>[1] = {
    directory, workspaceID: undefined, projectID: session.projectID,
    active: () => devinCliPath(env) === process.execPath,
    async models() { return { location, data }; }, async provider() { return { location, data: provider }; },
    async session() { return session; }, async check(input) { checks.push(input); },
    storage: { async get(key) { return key === `devin-v1/${session.id}` ? saved : undefined; }, async set() { throw new Error('Unexpected write'); } },
  };
  return { ...createDevinPicker(catalog, host), host, catalog, modelID, env, location, data, session, checks, saved };
}

it('issues only an exact live or successfully completed original Lead pin', async () => {
  const { host, session, saved, modelID, catalog, leadPin } = await fixture();
  const { revision } = catalog;
  const input = { version: 1 as const, sessionID: session.id };
  const batch = { users: [query.messageID], agent: session.agent, modelID, revision, assignmentID: null, leadMark: 7 };
  let successful = false;
  host.session = async () => ({ ...session, metadata: { openchamber: { lead: { at: 7 } } } });
  host.storage = { ...host.storage, async get(key) {
    if (key === `devin-v1/${session.id}`) return successful ? { ...saved, status: 'complete', reply: 'e'.repeat(64) } : saved;
    if (key === `devin-batch/${session.id}`) return successful ? { ...batch, successful } : batch;
    return undefined;
  } };
  await expect(leadPin(input, context)).rejects.toThrow();
  host.activePrompt = () => query.messageID;
  expect(await leadPin(input, context)).toMatchObject({ status: 'active', pin: { origin: query.messageID, owner: session.id, mark: 7, revision } });
  host.activePrompt = () => undefined;
  successful = true;
  expect(pickerRPC.methods.leadPin.output.parse(await leadPin(input, context)).status).toBe('complete');
  batch.leadMark++;
  await expect(leadPin(input, context)).rejects.toThrow();
});

it('recovers an exact pre-Watch batch without accepting absent evidence, mutations or a stale activation', async () => {
  const { host, session, saved, modelID, catalog, leadHistory, leadPin } = await fixture();
  const { revision } = catalog;
  const { agent, id: sessionID } = session;
  const input = { ...request, sessionID };
  const original = { ...session, metadata: { openchamber: { lead: { at: 7 } } } };
  host.session = async () => original;
  const batch = { users: [query.messageID], agent, modelID, revision, assignmentID: null };
  const messages = ['msg_old', query.messageID].flatMap(id => [
    { role: 'user', id, content: [{ type: 'text', text: 'Ask' }] },
    { role: 'assistant', id: `${id}_answer`, content: [{ type: 'text', text: 'Done' }] },
  ]);
  const rows = ['msg_old', query.messageID].flatMap(id => [
    { type: 'user', id, text: 'Ask', time: { created: 8 }, metadata: { openchamberDevin: { ...input, messageID: id, agent, modelID, revision, assignmentID: null } } },
    { type: 'assistant', id: `${id}_answer`, agent, content: [{ type: 'text', text: 'Done' }], model: session.model,
      time: { completed: 10 }, finish: 'stop', rawFinish: 'openchamber-devin:end_turn' },
    { type: 'idle', id: `${id}_answer_idle`, outcome: 'succeeded' },
  ]).reverse();
  const checkpoint = checkpointSchema.parse({ ...saved, status: 'complete', history: devinInputs(messages.slice(0, -1)).history,
    reply: createHash('sha256').update('Done').digest('hex'), confirmations: [confirmationID(saved.owner, revision, modelID, 'msg_old'), ...saved.confirmations] });
  host.storage = { ...host.storage, get: async key => {
    if (key === `devin-v1/${sessionID}`) return checkpoint;
    if (key === `devin-batch/${sessionID}`) return batch;
    return undefined;
  } };
  const snapshot = { checkpoint, batch, messages: rows, context: messages, outcomes: [], worker: undefined, squad: undefined };
  host.history = async () => snapshot;
  const read = () => leadHistory(input, context);
  expect(await read()).toMatchObject({ idleID: `${query.messageID}_answer_idle`, publication: null });
  await expect(leadPin(input, context)).rejects.toThrow();
  for (const change of [{ stopped: ['msg_old'] }, { held: [query.messageID] }, { cancelled: [query.messageID] }, { batch: { ...batch, leadMark: 7 } },
    { batch: { ...batch, leadMark: 8, successful: true } }, { messages: rows.slice(0, 3), context: messages.slice(2) }]) {
    host.history = async () => ({ ...snapshot, ...change });
    await expect(read()).rejects.toThrow();
  }
  host.history = async () => snapshot;
  checkpoint.confirmations.shift();
  await expect(read()).rejects.toThrow();
  checkpoint.confirmations.unshift(confirmationID(saved.owner, revision, modelID, 'msg_old'));
  const first = messages[0]?.content[0];
  if (!first) throw new Error('Missing fixture input');
  first.text = 'Changed';
  await expect(read()).rejects.toThrow();
  first.text = 'Ask';
  original.metadata.openchamber.lead.at = 9;
  await expect(read()).rejects.toThrow();
  original.metadata.openchamber.lead.at = 7;
  host.history = async () => { host.active = () => false; return snapshot; };
  await expect(read()).rejects.toThrow();
});

describe('managed Devin picker RPC', () => {
  it('exposes only offered scoped rows, independent rates and supplied limits', async () => {
    const { picker, modelID, data, checks, catalog } = await fixture();
    const output = pickerRPC.methods.picker.output.parse(await picker(request, context));
    expect(output).toEqual({ version: 1, revision: catalog.revision, choices: [{
      modelID, label: 'Fusion XHigh', family: { id: expect.stringMatching(/^[a-f0-9]{64}$/u), label: 'Fusion' }, context: 1000, output: 500,
      cost: { input: 1, cachedInput: 0.1, output: 3, sidekick: { input: 0.5, cachedInput: 0.05, output: 2 } },
    }] });
    for (const value of ['private', directory, ...Object.values(catalog.scope)]) expect(JSON.stringify(output)).not.toContain(value);
    for (const model of data) model.enabled = true;
    expect((await picker(request, context)).choices[1]).not.toHaveProperty('cost');
    expect(checks).toEqual([]);
    for (const model of data) model.enabled = false;
    expect((await picker(request, context)).choices).toEqual([]);
  });

  it('refuses unsupported inputs and changes to service, provider, directory or enterprise policy', async () => {
    expect(pickerRPC.methods.picker.input.safeParse({ version: 2 }).success).toBe(false);
    expect(pickerRPC.methods.picker.input.safeParse({ ...request, directory }).success).toBe(false);
    expect(pickerRPC.methods.confirmed.input.safeParse({ ...query, sessionID: '../other' }).success).toBe(false);
    const { picker, host, location, env } = await fixture();
    const fail = () => expect(picker(request, context)).rejects.toThrow('Devin metadata is unavailable.');
    location.directory = 'elsewhere';
    await fail();
    location.directory = directory;
    env.OPENCHAMBER_DEVIN = '0';
    await fail();
    env.OPENCHAMBER_DEVIN = '1';
    env.OPENCHAMBER_ENTERPRISE_MODE = '1';
    await fail();
    delete env.OPENCHAMBER_ENTERPRISE_MODE;
    host.provider = async () => ({ location, data: { ...provider, activation: 'disabled' } });
    await fail();
    host.provider = async () => { throw new Error('private provider.use denial'); };
    await fail();
    host.provider = async () => {
      env.OPENCHAMBER_DEVIN = '0';
      return { location, data: provider };
    };
    await fail();
  });

  it('refuses pending or incompatible checkpoints and accepts the original route on resume', async () => {
    const { selected, modelID, host, catalog, data, saved, session } = await fixture();
    const read = () => selected({ version: 1, sessionID: query.sessionID }, context);
    await expect(read()).rejects.toThrow();
    saved.status = 'complete';
    for (const model of data) model.enabled = true;
    session.model.id = data[1]?.id ?? '';
    await expect(read()).rejects.toThrow();
    session.model.id = modelID;
    expect(pickerRPC.methods.selected.output.parse(await read())).toEqual({
      version: 1, revision: catalog.revision, selected: { modelID, label: 'Fusion XHigh' },
    });
    for (const model of data) model.enabled = false;
    await expect(read()).rejects.toThrow();
    for (const model of data) model.enabled = true;
    host.check = async () => { throw new Error('deny'); };
    await expect(read()).rejects.toThrow();
  });

  it('captures only the current explicit queue route during live work or after settlement', async () => {
    const { queueIntent, host, modelID, saved, catalog, session, selected } = await fixture();
    const pin = { ...request, sessionID: session.id, modelID, revision: catalog.revision, agent: session.agent };
    const read = () => queueIntent(pin, context);
    await expect(read()).rejects.toThrow();
    host.activePrompt = () => 'different';
    await expect(read()).rejects.toThrow();
    host.activePrompt = () => saved.messageID;
    expect((await read()).selected).toEqual({ modelID, label: 'Fusion XHigh' });
    await expect(selected({ ...request, sessionID: session.id }, context)).rejects.toThrow();
    saved.status = 'complete';
    expect((await read()).revision).toBe(pin.revision);
    for (const invalid of [{ revision: 'a'.repeat(64) }, { modelID: 'other' }, { agent: 'other' }]) {
      await expect(queueIntent({ ...pin, ...invalid }, context)).rejects.toThrow();
    }
    for (const change of [{ parentID: 'parent' }, { metadata: { openchamber: { kind: 'operator-child' } } }, { location: { directory, workspaceID: 'other' } }]) {
      host.session = async () => ({ ...session, ...change });
      await expect(read()).rejects.toThrow();
    }
    host.session = async () => session;
    host.workspaceID = 'other';
    await expect(read()).rejects.toThrow();
    host.workspaceID = undefined;
    host.check = async () => { throw new Error('denied'); };
    await expect(read()).rejects.toThrow();
  });

  it('requires exact durable settlement, independent of confirmation, later turns or restart', async () => {
    const { host, modelID, saved, catalog, session } = await fixture();
    const pin = { ...query, agent: session.agent, revision: catalog.revision, modelID };
    const read = async (messageID = pin.messageID) => (await createDevinPicker(catalog, host).queueOutcome({ ...pin, messageID }, context)).status;
    expect(await read()).toBe('unknown');
    saved.status = 'complete';
    expect(await read()).toBe('unknown');
    const confirmation = confirmationID(saved.owner, pin.revision, modelID, pin.messageID);
    const receipt = { confirmation, status: 'refusal' };
    host.storage = {
      ...host.storage,
      async get(key) {
        if (key === `devin-v1/${session.id}`) return saved;
        if (key === `devin-outcome/${session.id}/${pin.messageID}`) return receipt;
        if (key === `devin-cancelled/${session.id}`) return ['msg_stopped'];
        return undefined;
      },
    };
    saved.messageID = 'msg_next';
    expect(await read()).toBe('refusal');
    expect(await read('msg_next')).toBe('unknown');
    expect(await read('msg_stopped')).toBe('stopped');
    receipt.confirmation = '0'.repeat(64);
    expect(await read()).toBe('unknown');
    session.model.id = 'changed';
    await expect(read()).rejects.toThrow();
  });

  it('requires host evidence for the exact session and message, including permission and current model', async () => {
    const { confirmed, modelID, host, session, saved, checks } = await fixture();
    const read = () => confirmed(query, context);
    expect(pickerRPC.methods.confirmed.output.parse(await read())).toEqual({ version: 1, confirmed: { modelID, label: 'Fusion XHigh' } });
    const check = { action: 'provider.use', resources: ['devin'], sessionID: query.sessionID, agent: 'lead' };
    expect(checks).toEqual([check, check]);
    expect((await confirmed({ ...query, messageID: 'msg_other' }, context)).confirmed).toBeNull();
    await expect(confirmed({ ...query, sessionID: 'ses_other' }, context)).rejects.toThrow();
    const originalCheck = host.check;
    const originalSession = host.session;
    host.session = async sessionID => ({ ...await originalSession(sessionID), model: { ...session.model, variant: 'xhigh' } });
    await expect(read()).rejects.toThrow();
    host.session = originalSession;
    host.check = async () => { session.agent = 'different'; };
    await expect(read()).rejects.toThrow();
    host.check = originalCheck;
    session.agent = 'lead';
    saved.owner = 'wrong';
    expect((await read()).confirmed).toBeNull();
    session.location.directory = 'elsewhere';
    await expect(read()).rejects.toThrow();
    session.location.directory = directory;
    session.model.id = 'changed';
    await expect(read()).rejects.toThrow();
    session.model.id = modelID;
    host.check = async () => { throw new Error('private denial'); };
    await expect(read()).rejects.toThrow('Devin metadata is unavailable.');
  });
});
