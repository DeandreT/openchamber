import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ContentBlock, RequestPermissionResponse, SessionConfigOption } from '@agentclientprotocol/sdk';
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider';
import type { DevinCatalog } from '@openchamber/sdk/devin';
import { confirmDevinConfig } from './catalog/index.js';
import { devinInputs, devinPrompt, languageModel, matchesDevinModel } from './model.js';
import { DevinRuntime } from './runtime.js';
import { hasConfirmation, journalOwner } from './journal.js';

type Services = ConstructorParameters<typeof DevinRuntime>[0];
const modelID = 'local-neon';
function confirmed(services: Services, messageID: string) {
  const { directory, catalog, storage } = services;
  const owner = journalOwner(directory, 'session', 'parent', 'lead', catalog.scope);
  const choice = catalog.choices[0];
  if (!choice) throw new Error('Missing fixture choice');
  const { scope, revision } = catalog;
  return storage.get('devin-v1/session').then(saved => hasConfirmation(saved, owner, { ...choice, scope, revision }, messageID));
}
const catalog: DevinCatalog = {
  scope: { machineID: 'machine', accountID: 'account', organizationID: 'organization', projectID: 'project', runtime: 'local-acp' },
  revision: 'one', choices: [{ name: 'Gemini 4 Neon', effortName: 'XHigh', route: { providerID: 'devin', modelID },
    config: { modelID: 'neon', effortID: 'xhigh', options: {} } }],
};
function settings(model: string, effort: string): SessionConfigOption[] {
  return [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }] },
    { id: 'model', name: 'Model', type: 'select', currentValue: model, options: [{ value: 'default', name: 'Default' }, { value: 'neon', name: 'Neon' }] },
    { id: 'effort', name: 'Effort', type: 'select', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'XHigh' }] },
  ];
}

const family = { id: 'gemini-4-neon', label: 'Gemini 4 Neon', aliases: [] };
const packed = `${family.id}-xhigh`;
const splitCatalog = {
  ...catalog, choices: [{ name: 'Gemini 4 Neon XHigh', family, route: { providerID: 'devin', modelID }, config: { modelID: packed, options: {} } }],
};
function splitSettings(model: string, effort: string, mode = 'ask'): SessionConfigOption[] {
  return [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
      options: ['accept-edits', 'smart', 'ask', 'plan', 'bypass'].map(value => ({ name: value, value })) },
    { id: 'model', name: 'Model', type: 'select', currentValue: model,
      options: [{ value: 'default', name: 'Default' }, { value: family.id, name: family.label }] },
    { id: 'thought_level', name: 'Effort', type: 'select', currentValue: effort,
      options: ['Low', 'Medium', 'High', 'XHigh'].map(name => ({ name, value: name.toLowerCase() })) },
  ];
}

function fixture() {
  const prompts: ContentBlock[][] = [];
  const journal = new Map<string, Parameters<Services['storage']['set']>[1]>();
  const events: string[] = [];
  const permissions: RequestPermissionResponse[] = [];
  let trigger: (() => void) | undefined;
  const control = { refusal: '', empty: '', denied: false, block: false, mismatch: false, tool: false, owner: 'parent', cancelled: false, limited: false };
  let startPrompt!: () => void;
  const entered = new Promise<void>((resolve) => { startPrompt = resolve; });
  const services: Services = {
    catalog, directory: process.cwd(), cliPath: '/fixture/devin', confirm: confirmDevinConfig,
    async discover() { return catalog; },
    storage: { async get(key) { return journal.get(key); }, async set(key, value) { journal.set(key, structuredClone(value)); } },
    async authorize(_turn, action) {
      if (control.denied || action === 'read') throw new Error('Denied by host');
      return control.owner;
    },
    async recheck() { return control.owner; },
    async tools({ emit, tools }) {
      events.push(`tools:${Object.keys(tools).join()}`);
      trigger = () => emit({ toolCallId: 'host-call', toolName: 'read', input: '{}' });
      return {
        mcpServers: [{ type: 'http', name: 'openchamber', url: 'http://127.0.0.1/mcp', headers: [] }],
        activate() { events.push('active'); }, async close() { events.push('revoked'); },
      };
    },
    async open({ sessionID, mcpServers, update, signal, permission }) {
      events.push(`${sessionID ?? 'new'}:${mcpServers[0]?.name}`);
      return {
        sessionID: 'acp1', configOptions: settings('default', 'low'), promptCapabilities: {},
        async setOption(id, value) {
          events.push(`${id}:${value}`);
          return settings('neon', id === 'effort' && !control.mismatch ? value : 'low');
        },
        async close() { events.push('closed'); }, async cancel() { throw new Error('Abort via signal'); },
        async prompt(blocks) {
          prompts.push(blocks);
          startPrompt();
          if (control.block) return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('uncertain')), { once: true }));
          if (control.empty === 'max_turn_requests') return { stopReason: 'max_turn_requests' };
          if (control.cancelled) return { stopReason: 'cancelled' };
          if (control.limited) return { stopReason: 'max_tokens' };
          if (control.refusal && !control.tool) {
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: control.refusal } });
            return { stopReason: 'refusal' };
          }
          if (control.empty === 'end_turn' || control.empty === 'refusal' || control.empty === 'max_tokens') return { stopReason: control.empty };
          permissions.push(await permission({ sessionId: 'acp1', options: [{ kind: 'allow_once', name: 'Once', optionId: 'once' }],
            toolCall: { toolCallId: 'call', kind: 'read', rawInput: { path: 'package.json' } } }));
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
          update({ sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Read', kind: 'read', status: 'pending' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'failed' });
          if (control.tool) trigger?.();
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
          return { stopReason: control.refusal ? 'refusal' : 'end_turn' };
        },
      };
    },
  };
  return { services, events, prompts, permissions, control, entered, journal };
}

const user = { role: 'user', content: [{ type: 'text', text: 'Question' }] } as const;
const firstUser = { ...user, id: 'msg1', content: [...user.content] };
const reply = { role: 'assistant' as const, id: 'reply1', content: [{ type: 'text' as const, text: 'Done' }] };
const secondUser = { ...firstUser, id: 'msg2', content: [{ type: 'text' as const, text: 'Next' }] };
const next = [firstUser, reply, secondUser];
function options(runtime: DevinRuntime, messages: LanguageModelV3CallOptions['prompt'] = [firstUser], agent = 'lead'): LanguageModelV3CallOptions {
  const requestID = runtime.prepare({ sessionID: 'session', agent, modelID, ...devinInputs(messages),
    tools: { read: { description: 'Read', input: {} }, shell: { description: 'Shell', input: {} } } });
  return {
    headers: { 'x-openchamber-devin-session': 'session', 'x-openchamber-devin-kind': 'primary' },
    providerOptions: { devin: { requestID } }, abortSignal: new AbortController().signal,
    prompt: [{ role: 'system', content: 'Host context' }, ...messages],
    tools: [{ type: 'function', name: 'read', inputSchema: { type: 'object' } }],
  };
}
async function run(runtime: DevinRuntime, request = options(runtime)) {
  const { stream } = await languageModel(modelID, runtime).doStream(request);
  const parts: LanguageModelV3StreamPart[] = [];
  await stream.pipeTo(new WritableStream({ write(part) { parts.push(part); } }));
  return parts;
}

describe('Devin primary stream', () => {
  it('accepts the OpenCode default sentinel only on the matching unvarianted route', () => {
    const model = { providerID: 'devin', id: modelID };
    expect(matchesDevinModel(catalog, model, modelID)).toBe(true);
    expect(matchesDevinModel(catalog, { ...model, variant: 'default' }, modelID)).toBe(true);
    for (const variant of ['Default', 'default ', '', 'xhigh']) {
      expect(matchesDevinModel(catalog, { ...model, variant }, modelID)).toBe(false);
    }
    const variantCatalog = { ...catalog, choices: catalog.choices.map(choice => ({ ...choice, route: { ...choice.route, variant: 'xhigh' } })) };
    expect(matchesDevinModel(variantCatalog, { ...model, variant: 'default' }, modelID)).toBe(false);
    expect(matchesDevinModel(catalog, { ...model, providerID: 'other' }, modelID)).toBe(false);
    expect(matchesDevinModel(catalog, model, 'other')).toBe(false);
    expect(matchesDevinModel(catalog, undefined, modelID)).toBe(false);
  });

  it('requires stable text inputs and preserves the original user ID on a tool continuation', () => {
    const message = { ...user, id: 'msg1' };
    expect(devinInputs([message])).toMatchObject({ messageID: 'msg1', boundary: 0 });
    expect(devinInputs([message, { role: 'tool', content: [] }])).toMatchObject({ messageID: 'msg1', boundary: 2 });
    expect(() => devinInputs([])).toThrow(/user message/);
    for (const part of [null, { type: 'text' }, { type: 'text', text: 4 }, { type: 'media' }]) {
      expect(() => devinInputs([{ ...message, content: [part] }])).toThrow(/text message/);
    }
  });

  it('does not invoke ACP when context preparation is missing', async () => {
    const { services, events } = fixture();
    const request = options(new DevinRuntime(services));
    await expect(run(new DevinRuntime(services), request)).rejects.toThrow(/prepared primary/);
    expect(events).toEqual([]);
  });

  it('confirms exact options before granting tools, denies blocked permissions and resumes the same session', async () => {
    const { services, events, prompts, permissions, journal } = fixture();
    const first = new DevinRuntime(services);
    const parts = await run(first);
    expect(events).toEqual(['tools:read', 'new:openchamber', 'model:neon', 'effort:xhigh', 'active', 'closed', 'revoked']);
    expect(prompts[0]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Question' }]);
    expect(permissions).toEqual([{ outcome: { outcome: 'cancelled' } }]);
    expect(parts.map((part) => part.type)).toEqual(['reasoning-start', 'reasoning-delta', 'reasoning-end', 'tool-call', 'tool-result', 'text-start', 'text-delta', 'text-end', 'finish']);
    expect(parts[3]).toMatchObject({ providerExecuted: true, toolName: 'devin_read' });
    expect(parts[4]).toMatchObject({ isError: true });
    await first.dispose();
    const second = new DevinRuntime(services);
    await expect(run(second)).rejects.toThrow(/already submitted/);
    await expect(run(second, options(second, next, 'worker'))).rejects.toThrow(/resume/);
    await run(second, options(second, next));
    await expect(run(second)).rejects.toThrow(/history changed/);
    expect(events).toContain('acp1:openchamber');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify([...journal])).not.toContain('Question');
    expect(await confirmed(services, 'msg1')).toBe(true);
    expect(await confirmed(services, 'msg2')).toBe(true);
    expect(await confirmed(services, 'reply1')).toBe(false);
  });

  it('blocks rewind, changed text under the same ID, and lost replies before loading ACP', async () => {
    const { services, events, prompts } = fixture();
    await run(new DevinRuntime(services));
    const runtime = new DevinRuntime(services);
    const edited = { ...secondUser, id: firstUser.id };
    const replaced = { ...reply, content: [{ type: 'text' as const, text: 'Unrelated response' }] };
    for (const history of [[secondUser], [edited, reply, secondUser], [firstUser, secondUser], [firstUser, replaced, secondUser]]) {
      await expect(run(runtime, options(runtime, history))).rejects.toThrow(/Start a new session/);
    }
    expect(events).not.toContain('acp1:openchamber');
    await run(runtime, options(runtime, next));
    const third = { ...secondUser, id: 'msg3' };
    await expect(run(runtime, options(runtime, [firstUser, reply, third]))).rejects.toThrow(/history changed/);
    expect(prompts).toHaveLength(2);
  });

  it('never replays a rejected selection when OpenCode retains adjacent user messages', async () => {
    const { services, prompts } = fixture();
    await run(new DevinRuntime(services));
    const changed = { ...catalog, revision: 'changed' };
    const denied = new DevinRuntime({ ...services, catalog: changed, discover: async () => changed });
    const privateInput = { ...secondUser, content: [{ type: 'text' as const, text: 'only for high' }] };
    await expect(run(denied, options(denied, [firstUser, reply, privateInput]))).rejects.toThrow(/saved Devin/);
    const resumed = new DevinRuntime(services);
    const fresh = { ...secondUser, id: 'msg3', content: [{ type: 'text' as const, text: 'only for low' }] };
    await run(resumed, options(resumed, [firstUser, reply, privateInput, fresh]));
    expect(prompts[1]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'only for low' }]);
  });

  it('resumes an older checkpoint without inventing confirmation history', async () => {
    const { services, journal } = fixture();
    await run(new DevinRuntime(services));
    const key = 'devin-v1/session';
    const saved = z.record(z.string(), z.json()).parse(journal.get(key));
    delete saved.confirmations;
    journal.set(key, saved);
    const runtime = new DevinRuntime(services);
    await run(runtime, options(runtime, next));
    expect(await confirmed(services, 'msg1')).toBe(false);
    expect(await confirmed(services, 'msg2')).toBe(true);
  });

  it('checks stored configuration, route and revision against the restarted provider', async () => {
    const { services, journal, events } = fixture();
    await run(new DevinRuntime(services));
    const key = 'devin-v1/session';
    const saved = z.record(z.string(), z.json()).parse(journal.get(key));
    for (const change of [{ route: { providerID: 'devin', modelID: 'other' } }, { revision: 'stale' },
      { config: { modelID: 'neon', effortID: 'low', options: {} } }, { config: { modelID: 'neon', effortID: 'xhigh', options: { fast: 'yes' } } }]) {
      journal.set(key, { ...saved, ...change });
      expect(await confirmed(services, 'msg1')).toBe(false);
      const runtime = new DevinRuntime(services);
      await expect(run(runtime, options(runtime, next))).rejects.toThrow(/saved Devin/);
    }
    journal.set(key, saved);
    const changed = { ...catalog, revision: 'two' };
    const runtime = new DevinRuntime({ ...services, catalog: changed, discover: async () => changed });
    await expect(run(runtime, options(runtime, next))).rejects.toThrow(/saved Devin/);
    expect(events).not.toContain('acp1:openchamber');
  });

  it('confirms split model and thought level on new and load and journals the observed selectors', async () => {
    const { services, prompts, journal } = fixture();
    services.catalog = { ...catalog, choices: splitCatalog.choices.map(({ name, config, route }) => ({ name, config, route })) };
    services.discover = async () => splitCatalog;
    const open = services.open;
    const setters: string[] = [];
    services.open = async request => ({
      ...await open(request), configOptions: splitSettings('default', 'medium'),
      async setOption(id, value) {
        setters.push(`${request.sessionID ?? 'new'}:${id}:${value}`);
        return splitSettings(family.id, id === 'thought_level' ? value : 'medium');
      },
    });
    await run(new DevinRuntime(services));
    const runtime = new DevinRuntime(services);
    await run(runtime, options(runtime, next));
    expect(setters).toEqual(['new:model:gemini-4-neon', 'new:thought_level:xhigh', 'acp1:model:gemini-4-neon', 'acp1:thought_level:xhigh']);
    expect(prompts).toHaveLength(2);
    expect(journal.get('devin-v1/session')).toMatchObject({
      messageID: 'msg2', config: { modelID: packed, effortID: null },
      selectors: [{ id: 'mode', value: 'ask' }, { id: 'model', value: family.id, label: family.label },
        { id: 'thought_level', value: 'xhigh', label: 'XHigh' }],
    });
  });

  it.each(['mode', 'model', 'effort'])('blocks an unproven split %s without prompting', async missing => {
    const { services, prompts, events } = fixture();
    services.catalog = splitCatalog;
    services.discover = async () => splitCatalog;
    const open = services.open;
    services.open = async request => ({
      ...await open(request),
      configOptions: splitSettings(missing === 'model' ? 'opaque' : family.id, 'medium', missing === 'mode' ? 'accept-edits' : 'ask'),
      async setOption() { return splitSettings(family.id, 'high'); },
    });
    await expect(run(new DevinRuntime(services))).rejects.toThrow();
    expect(prompts).toEqual([]);
    expect(events).not.toContain('active');
    expect(events).toContain('revoked');
  });

  it('revokes active host grants immediately when the transport reports drift', async () => {
    const { services, prompts, events } = fixture();
    const open = services.open;
    let revoked = false;
    services.open = async request => ({
      ...await open(request),
      async prompt() {
        request.invalidated?.();
        revoked = request.signal.aborted;
        throw new Error('Configuration changed');
      },
    });
    await expect(run(new DevinRuntime(services))).rejects.toThrow();
    expect(revoked).toBe(true);
    expect(events.slice(-2)).toEqual(['closed', 'revoked']);
    await expect(run(new DevinRuntime(services))).rejects.toThrow(/resume/);
    expect(prompts).toEqual([]);
  });

  it('round-trips a packed model without a separate effort option', async () => {
    const { services, prompts } = fixture();
    services.catalog = { ...catalog, choices: catalog.choices.map(({ route }) => ({ route, name: 'Neon XHigh', config: { modelID: 'neon', options: {} } })) };
    services.discover = async () => services.catalog;
    const open = services.open;
    services.open = async request => ({ ...await open(request), configOptions: settings('neon', 'low').slice(0, 2) });
    await run(new DevinRuntime(services));
    const resumed = new DevinRuntime(services);
    await run(resumed, options(resumed, next));
    expect(prompts).toHaveLength(2);
  });

  it.each(['omitted', 'replayed'])('resumes after a tool-free refusal with its text %s by OpenCode', async replay => {
    const { services, control, events, prompts } = fixture();
    control.refusal = 'I cannot do that.';
    const refusal = { ...reply, content: [{ type: 'text' as const, text: control.refusal }] };
    const parts = await run(new DevinRuntime(services));
    expect(parts.at(-1)).toMatchObject({ finishReason: { unified: 'content-filter', raw: 'refusal' } });
    control.refusal = '';
    const resumed = new DevinRuntime(services);
    await expect(run(resumed)).rejects.toThrow(/already submitted/);
    await expect(run(resumed, options(resumed, [secondUser]))).rejects.toThrow(/history changed/);
    await expect(run(resumed, options(resumed, next))).rejects.toThrow(/history changed/);
    const history = replay === 'omitted' ? [firstUser, secondUser] : [firstUser, refusal, secondUser];
    await run(resumed, options(resumed, history));
    await expect(run(resumed, options(resumed, history))).rejects.toThrow(/already submitted/);
    expect(events.filter(event => event.endsWith(':openchamber'))).toEqual(['new:openchamber', 'acp1:openchamber']);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Next' }]);
  });

  it('still requires the assistant history after a refusal with tools', async () => {
    const { services, control, prompts } = fixture();
    control.tool = true;
    control.refusal = 'Done';
    await run(new DevinRuntime(services));
    const runtime = new DevinRuntime(services);
    await expect(run(runtime, options(runtime, [firstUser, secondUser]))).rejects.toThrow(/history changed/);
    expect(prompts).toHaveLength(1);
  });

  it.each(['end_turn', 'max_tokens', 'refusal'])('accepts adjacent new input after empty %s only once', async empty => {
    const { services, control, events, prompts } = fixture();
    control.empty = empty;
    await run(new DevinRuntime(services));
    control.empty = '';
    const runtime = new DevinRuntime(services);
    await expect(run(runtime)).rejects.toThrow(/already submitted/);
    await expect(run(runtime, options(runtime, next))).rejects.toThrow(/history changed/);
    await run(runtime, options(runtime, [firstUser, secondUser]));
    await expect(run(runtime, options(runtime, [firstUser, secondUser]))).rejects.toThrow(/already submitted/);
    expect(events.filter(event => event.endsWith(':openchamber'))).toEqual(['new:openchamber', 'acp1:openchamber']);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Next' }]);
  });

  it('excludes prepared inputs stopped before the stream starts, even during a pending stop write', async () => {
    const { services, prompts } = fixture();
    const runtime = new DevinRuntime(services);
    options(runtime);
    runtime.interrupt('session');
    await run(runtime, options(runtime, [firstUser, secondUser]));
    expect(prompts[0]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Next' }]);
  });

  it.each([1, 3])('excludes stopped input at authorization %i on initial and resumed turns', async stopAt => {
    for (const resumed of [false, true]) {
      const { services, prompts } = fixture();
      if (resumed) await run(new DevinRuntime(services));
      const runtime = new DevinRuntime(services);
      const input = resumed ? next : [firstUser];
      const authorize = services.authorize;
      let count = 0;
      services.authorize = async (...args) => {
        if (++count === stopAt) queueMicrotask(() => runtime.interrupt('session'));
        return authorize(...args);
      };
      await expect(run(runtime, options(runtime, input))).rejects.toThrow();
      await runtime.dispose();
      services.authorize = authorize;
      const restarted = new DevinRuntime(services);
      await expect(run(restarted, options(restarted, input))).rejects.toThrow(/stopped/);
      const fresh = { ...secondUser, id: 'msg3', content: [{ type: 'text' as const, text: 'Fresh' }] };
      await run(restarted, options(restarted, [...input, fresh]));
      expect(prompts).toHaveLength(resumed ? 2 : 1);
      expect(prompts.at(-1)).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Fresh' }]);
    }
  });

  it('waits for an interrupted turn to save stopped IDs before the next input', async () => {
    const { services, prompts } = fixture();
    const runtime = new DevinRuntime(services);
    const first = expect(run(runtime)).rejects.toThrow();
    runtime.interrupt('session');
    await run(runtime, options(runtime, [firstUser, secondUser]));
    await first;
    expect(prompts).toEqual([[{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Next' }]]);
  });

  it('resumes confirmed cancellation without replaying adjacent consumed inputs', async () => {
    const { services, control, prompts } = fixture();
    control.cancelled = true;
    await expect(run(new DevinRuntime(services))).rejects.toThrow(/stopped/);
    control.cancelled = false;
    const runtime = new DevinRuntime(services);
    await expect(run(runtime)).rejects.toThrow(/already submitted/);
    await run(runtime, options(runtime, [firstUser, secondUser]));
    expect(prompts[1]).toEqual([{ type: 'text', text: 'OpenChamber instructions:\nHost context' }, { type: 'text', text: 'Next' }]);
  });

  it('offers no MCP server and denies internal permissions on the last step', async () => {
    const { services, permissions, events } = fixture();
    const runtime = new DevinRuntime(services);
    const actions: string[] = [];
    services.authorize = async (_turn, action) => { actions.push(action); return 'owner'; };
    const step = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next.";
    await run(runtime, options(runtime, [firstUser, { role: 'assistant', content: [{ type: 'text', text: step }] }]));
    expect(events).toEqual(['new:undefined', 'model:neon', 'effort:xhigh', 'closed']);
    expect(actions).not.toContain('read');
    expect(permissions).toEqual([{ outcome: { outcome: 'cancelled' } }]);
  });

  it.each([false, true])('checks current rules after one approval, revoked=%s', async revoked => {
    const { services, permissions } = fixture();
    const actions: string[] = [];
    services.authorize = async (_turn, action) => { actions.push(action); return 'owner'; };
    let denied = false;
    let release!: () => void;
    let checking!: () => void;
    const paused = new Promise<void>(resolve => { checking = resolve; });
    const providerCheck = new Promise<void>(resolve => { release = resolve; });
    services.recheck = async (_turn, action, resources) => {
      actions.push(`check:${action}:${resources.join()}`);
      checking();
      await providerCheck;
      if (denied) throw new Error('File access revoked');
      return 'owner';
    };
    const result = run(new DevinRuntime(services));
    await paused;
    denied = revoked;
    release();
    await result;
    expect(actions.slice(3)).toEqual(['read', 'check:read:package.json']);
    expect(permissions[0]?.outcome.outcome).toBe(revoked ? 'cancelled' : 'selected');
  });

  it('keeps chronological instructions, anonymous origin and the steps:1 suffix on resume', async () => {
    const { services, prompts, control } = fixture();
    const runtime = new DevinRuntime(services);
    await run(runtime);
    const origin = '[From session ses_123 — respond normally here, do not reply back unless asked]';
    const step = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next.";
    const notice = { role: 'user' as const, content: [{ type: 'text' as const, text: origin }] };
    const limit = { role: 'assistant' as const, content: [{ type: 'text' as const, text: step }] };
    const request = options(runtime, [firstUser, reply, { role: 'system', content: 'Changed' }, notice, secondUser, limit]);
    const update = '<system-update>\nChanged\n</system-update>';
    request.prompt[3] = { role: 'user', content: [{ type: 'text', text: update }] };
    control.limited = true;
    expect((await run(runtime, request)).at(-1)).toMatchObject({ finishReason: { unified: 'length', raw: 'openchamber-devin:max_tokens' } });
    expect(prompts[1]).toEqual(['OpenChamber instructions:\nHost context', update, origin, 'Next', step].map(text => ({ type: 'text', text })));
    expect(() => devinInputs([notice])).toThrow(/ID/);
  });

  it.each(['discovery', 'pending'])('rechecks authorization after %s and restores an unsent turn', async phase => {
    const { services, control, events, prompts } = fixture();
    const set = services.storage.set;
    let checks = 0;
    services.discover = async () => {
      if (++checks === 2 && phase === 'discovery') control.owner = 'changed';
      return catalog;
    };
    services.storage = { ...services.storage, async set(key, value) {
      await set(key, value);
      if (phase === 'pending' && checks === 2 && z.object({ status: z.literal('pending') }).safeParse(value).success) control.denied = true;
    } };
    await expect(run(new DevinRuntime(services))).rejects.toThrow();
    expect(events).not.toContain('active');
    expect(prompts).toEqual([]);
    expect(await confirmed(services, 'msg1')).toBe(false);
    control.owner = 'parent';
    control.denied = false;
    await run(new DevinRuntime(services));
    expect(prompts).toHaveLength(1);
  });

  it('refuses auxiliary, denied, stale and downgraded turns before submission', async () => {
    const { services, control, events, prompts } = fixture();
    const runtime = new DevinRuntime(services);
    await expect(run(runtime, { ...options(runtime), headers: { 'x-openchamber-devin-kind': 'title', 'x-openchamber-devin-session': 'session' } })).rejects.toThrow();
    const unmanaged = options(runtime);
    delete unmanaged.abortSignal;
    await expect(run(runtime, unmanaged)).rejects.toThrow();
    control.denied = true;
    await expect(run(runtime)).rejects.toThrow();
    control.denied = false;
    services.discover = async () => ({ ...catalog, revision: 'two' });
    await expect(run(runtime)).rejects.toThrow(/catalog/);
    expect(events).toEqual([]);
    services.discover = async () => catalog;
    control.mismatch = true;
    await expect(run(runtime)).rejects.toThrow();
    expect(await confirmed(services, 'msg1')).toBe(false);
    expect(events).not.toContain('active');
    expect(events).toContain('revoked');
    expect(prompts).toEqual([]);
  });

  it('revokes a pending approval on host interruption before any session opens', async () => {
    const { services, events, prompts } = fixture();
    let finish!: (owner: string) => void;
    const approvals: AbortSignal[] = [];
    services.authorize = (_turn, _action, _resources, signal) => new Promise((resolve) => {
      approvals.push(signal);
      finish = resolve;
    });
    const runtime = new DevinRuntime(services);
    const result = run(runtime);
    runtime.interrupt('session');
    await expect(result).rejects.toThrow(/permission/);
    expect(approvals[0]?.aborted).toBe(true);
    finish('parent');
    await runtime.dispose();
    expect(events).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('rejects a changed account after configuration and before granting access', async () => {
    const { services, events, prompts } = fixture();
    services.discover = async () => events.includes('effort:xhigh')
      ? { ...catalog, scope: { ...catalog.scope, accountID: 'another' } } : catalog;
    await expect(run(new DevinRuntime(services))).rejects.toThrow(/account/);
    expect(events).not.toContain('active');
    expect(prompts).toEqual([]);
  });

  it('does not report a request limit as a completed queue turn', async () => {
    const { services, control } = fixture();
    const outcomes: string[] = [];
    services.settle = async (_, result) => { outcomes.push(result.status); };
    control.empty = 'max_turn_requests';
    await expect(run(new DevinRuntime(services))).rejects.toThrow();
    expect(outcomes).toEqual(['unknown']);
  });

  it('interrupts a blocked read and never resends an uncertain turn after restart', async () => {
    const { services, entered, prompts, events, control } = fixture();
    control.block = true;
    const runtime = new DevinRuntime(services);
    const controller = new AbortController();
    const result = run(runtime, { ...options(runtime), abortSignal: controller.signal });
    await entered;
    expect(runtime.activePrompt('session')).toBe(firstUser.id);
    expect(new DevinRuntime(services).activePrompt('session')).toBeUndefined();
    controller.abort();
    expect(runtime.activePrompt('session')).toBeUndefined();
    await expect(result).rejects.toThrow();
    expect(events.slice(-2)).toEqual(['closed', 'revoked']);
    await expect(run(new DevinRuntime(services))).rejects.toThrow(/resume/);
    expect(prompts).toHaveLength(1);
  });

  it.each(['failed', 'missing', 'ok'])('requires successful direct tool completion for Lead evidence: %s', async result => {
    const { services, control } = fixture();
    const evidence: boolean[] = [];
    services.settle = async (_, receipt) => { evidence.push(receipt.successful); };
    const open = services.open;
    services.open = input => open({ ...input, update(event) {
      if (event.sessionUpdate === 'tool_call_update') event.status = 'completed';
      input.update(event);
    } });
    const tools = services.tools;
    services.tools = input => tools({ ...input, emit(call) {
      input.emit(call);
      if (result !== 'missing') input.completed?.(call.toolCallId, result === 'ok');
    } });
    control.tool = true;
    await run(new DevinRuntime(services));
    expect(evidence).toEqual([result === 'ok']);
  });

  it('consumes only the matching host tool continuation without another ACP prompt', async () => {
    const { services, control, prompts } = fixture();
    const runtime = new DevinRuntime(services);
    control.tool = true;
    const parts = await run(runtime);
    expect(parts).toContainEqual({ type: 'tool-call', toolName: 'read', toolCallId: 'host-call', input: '{}' });
    const request = options(runtime);
    request.prompt.push({ role: 'tool', content: [{ type: 'tool-result', toolName: 'read', toolCallId: 'host-call', output: { type: 'text', value: 'ok' } }] });
    expect((await run(runtime, request)).map((part) => part.type)).toEqual(['finish']);
    expect(prompts).toHaveLength(1);
  });

  it('preserves attachment bytes and labels transferred history as context', () => {
    const blocks = devinPrompt([{ role: 'assistant', content: [{ type: 'text', text: 'Prior' }] },
      { role: 'user', content: [{ type: 'file', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }] }], false, 1);
    expect(blocks[0]).toMatchObject({ text: expect.stringContaining('context only') });
    expect(blocks[1]).toEqual({ type: 'image', mimeType: 'image/png', data: 'AQID' });
    expect(() => devinPrompt([{ role: 'user', content: [{ type: 'file', data: new URL('file:///local'), mediaType: 'video/mp4' }] }], false, 0)).toThrow();
  });
});
