import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { afterEach, expect, test, vi } from 'vitest';
import { createAgentToolRuntime } from '../../agent-tool/runtime.js';
import { createOpenChamberControlService } from '../../openchamber-control/service.js';
import { createDevinTools } from './index.js';
import { createDevinApprovals } from './approvals.js';

const interrupt = vi.fn();
const host = createDevinTools(interrupt);

const cleanup = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

const sessionID = 'ses_fixture';
const agent = 'build';
const messageID = 'msg_assistant';
const projects = { name: 'openchamber', arguments: { action: 'projects.list', parameters: {} } };
const schema = { type: 'object', properties: { action: { type: 'string', enum: ['projects.list'] } } };

async function fixture(overrides = {}, activation = host) {
  const controller = new AbortController();
  const emit = vi.fn();
  const bridge = await activation.open({
    sessionID, agent, signal: controller.signal, current: async () => true, emit,
    tools: { openchamber: { description: 'Fixture', input: schema } }, ...overrides,
  });
  cleanup.push(bridge.close);
  const [descriptor] = bridge.mcpServers;
  const headers = Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value]));
  const post = (method, params, id, extra) => fetch(descriptor.url, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id }), signal: AbortSignal.timeout(3000),
  });
  const request = async (method, params, id = 1) => (await post(method, params, id)).json();
  return { bridge, controller, emit, post, request, headers };
}

test('discovery and a managed projects.list reach the host control service for the bound caller', async () => {
  const instanceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-devin-tools-'));
  cleanup.push(() => fs.rm(instanceDir, { force: true, recursive: true }));
  let worker = false;
  const readCaller = vi.fn(async () => ({ metadata: worker ? { openchamber: { kind: 'workflow-agent', poolId: 'sq' } } : {} }));
  const control = createOpenChamberControlService({
    readSettingsFromDiskMigrated: async () => ({ projects: [{ id: 'p1', label: 'Fixture', path: instanceDir }] }),
    sanitizeProjects: items => items, poolRuntime: { readCaller },
  });
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  cleanup.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  const runtime = createAgentToolRuntime({
    crypto, path, instanceDir, fsPromises: fs, getActivePort: () => server.address().port, executeAction: control.execute,
  });
  runtime.registerRoutes(app, express);
  const folder = await runtime.materializePlugin({ includeWeb: false, includeMemory: false });
  const env = runtime.createChildEnv();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  for (const key of ['NO_PROXY', 'no_proxy']) vi.stubEnv(key, '127.0.0.1');
  const plugin = await import(pathToFileURL(path.join(folder, 'index.js')).href);
  const tools = {};
  await plugin.default.setup({
    tool: { transform: edit => edit({ add: tool => { tools[tool.name] = tool; }, remove() {}, namespace() {} }) },
    session: { hook() {} },
  });
  const progress = vi.fn();
  const emit = vi.fn(({ toolName, toolCallId, input }) => {
    const context = { agent, sessionID, messageID, id: toolCallId, progress, signal: AbortSignal.timeout(2000) };
    void tools[toolName].execute(JSON.parse(input), context).then(result => {
      host.finish({ ...context, tool: toolName, status: 'completed', result });
    });
  });
  const { request, bridge, headers } = await fixture({ tools: { openchamber: tools.openchamber }, emit });
  expect(headers.Authorization === `Bearer ${env.OPENCHAMBER_AGENT_TOOL_TOKEN}`).toBe(false);
  expect(await request('initialize', { protocolVersion: '2025-06-18' })).toMatchObject({ result: { capabilities: { tools: {} } } });
  const { result } = await request('tools/list');
  expect(result.tools.map(item => item.name)).toEqual(['openchamber']);
  expect(result.tools[0].inputSchema.properties.action.enum).toContain('projects.list');
  expect((await request('tools/call', projects, 'early')).result.isError).toBe(true);
  expect(emit).not.toHaveBeenCalled();
  bridge.activate();
  const answer = await request('tools/call', projects, 'allowed');
  expect(answer.id).toBe('allowed');
  expect(JSON.parse(answer.result.content[0].text)).toMatchObject({ ok: true, data: { projects: [{ id: 'p1', path: instanceDir }] } });
  expect(readCaller).toHaveBeenCalledWith(sessionID);
  expect(progress).toHaveBeenCalled();
  expect((await request('tools/call', projects, 'allowed')).result.isError).toBe(true);
  expect(emit).toHaveBeenCalledTimes(1);
  expect((await request('tools/call', { name: 'openchamber', arguments: { action: 'lead.answer' } }, 'user')).result.isError).toBe(true);
  expect(emit).toHaveBeenCalledTimes(1);
  worker = true;
  const denied = await request('tools/call', projects, 'denied');
  expect(denied.result.isError).toBe(true);
  expect(denied.result.content[0].text).toContain('Squad workers cannot use this action');
});

test('credentials, role schemas, caller fields and current ownership gate dispatch', async () => {
  const { bridge, request, post, emit } = await fixture({ current: async () => false });
  const other = await fixture({ sessionID: 'ses_other' });
  expect((await post('tools/list', {}, 1, other.headers)).status).toBe(403);
  expect((await post('tools/list', {}, 1, { Origin: 'https://example.invalid' })).status).toBe(403);
  await expect(fixture()).rejects.toThrow('busy');
  bridge.activate();
  other.bridge.activate();
  for (const params of [
    { name: 'execute', arguments: {} }, { name: 'openchamber', arguments: { action: 'session.create' } },
    { name: 'openchamber', arguments: { action: 'projects.list', parameters: { poolFence: 'spoof' } } },
    { name: 'openchamber', arguments: { action: 'projects.list', sessionID } },
  ]) expect((await other.request('tools/call', params)).result.isError).toBe(true);
  expect((await request('tools/call', projects)).result.isError).toBe(true);
  expect(emit).not.toHaveBeenCalled();
  expect(other.emit).not.toHaveBeenCalled();
});

test('a host read declined without feedback settles without execute.after, only on its own activation', async () => {
  const old = createDevinTools(vi.fn());
  const stale = await fixture({}, old);
  await stale.bridge.close();
  const emitted = Promise.withResolvers();
  const { request, bridge } = await fixture({
    tools: { read: { description: 'Read file', input: { type: 'object' } } }, emit: emitted.resolve,
  });
  bridge.activate();
  const result = request('tools/call', { name: 'read', arguments: { filePath: 'fixture.txt' } }, 37);
  const { toolCallId } = await emitted.promise;
  old.finish({ sessionID, agent, messageID, tool: 'read', id: toolCallId, status: 'completed', result: { content: 'stale' } });
  host.asked(sessionID, toolCallId, 'per_read');
  interrupt.mockClear();
  host.replied('ses_other', 'per_read', 'reject', false);
  host.replied(sessionID, 'per_other', 'reject', false);
  expect(interrupt).not.toHaveBeenCalled();
  host.replied(sessionID, 'per_read', 'reject', false);
  expect(await result).toMatchObject({ id: 37, result: { isError: true, content: [{ text: expect.stringContaining('denied') }] } });
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(sessionID);
  expect(() => bridge.activate()).toThrow('closed');
  await expect(request('tools/call', { name: 'read', arguments: { filePath: 'next.txt' } }, 38)).rejects.toThrow();
  const next = await fixture({ emit: ({ toolCallId }) => host.finish({ sessionID, agent, messageID, tool: 'openchamber',
    id: toolCallId, status: 'completed', result: { content: 'fresh' } }) });
  next.bridge.activate();
  expect((await next.request('tools/call', projects)).result.content[0].text).toBe('fresh');
});

test.each([true, false])('plain rejection fences concurrent authorization even if caller stopped waiting: %s', async cancelled => {
  const emitted = Promise.withResolvers();
  const checking = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const emit = vi.fn(emitted.resolve);
  const current = vi.fn().mockResolvedValueOnce(true).mockImplementation(() => { checking.resolve(); return approval.promise; });
  const { bridge, request, post } = await fixture({ emit, current });
  bridge.activate();
  const first = request('tools/call', projects, 'first');
  const { toolCallId } = await emitted.promise;
  if (cancelled) await post('notifications/cancelled', { requestId: 'first' });
  const race = request('tools/call', projects, 'second');
  await checking.promise;
  host.asked(sessionID, toolCallId, 'per_pending');
  host.replied(sessionID, 'per_pending', 'reject', false);
  approval.resolve(true);
  expect((await first).result.isError).toBe(true);
  expect((await race).result.isError).toBe(true);
  expect(emit).toHaveBeenCalledTimes(1);
});

test('feedback arrives after permission.replied only through the matching host tool error', async () => {
  const ids = [Promise.withResolvers(), Promise.withResolvers()];
  let index = 0;
  const { request, bridge } = await fixture({ tools: { read: { description: 'Read', input: { type: 'object' } } },
    emit: ({ toolCallId }) => ids[index++].resolve(toolCallId) });
  bridge.activate();
  interrupt.mockClear();
  const read = id => request('tools/call', { name: 'read', arguments: { filePath: `${id}.txt` } }, id);
  const first = read('first');
  const id = await ids[0].promise;
  host.asked(sessionID, id, 'per_corrected');
  const second = read('second');
  const other = await ids[1].promise;
  host.asked(sessionID, other, 'per_sibling');
  host.replied(sessionID, 'per_corrected', 'reject', true);
  host.replied(sessionID, 'per_sibling', 'reject', true, true);
  const context = { sessionID, agent, messageID, tool: 'read' };
  host.finish({ ...context, id: other, status: 'error', error: { message: 'Use ./docs instead.' } });
  host.finish({ ...context, id, status: 'error', error: { message: 'Use ./docs instead.' } });
  host.failed(sessionID, id);
  expect((await first).result).toMatchObject({ isError: true, content: [{ text: 'Use ./docs instead.' }] });
  expect((await second).result.content[0].text).toBe('The host cancelled this related request.');
  expect(interrupt).not.toHaveBeenCalled();
});

test('a terminal host failure releases a pending MCP request even without a permission prompt', async () => {
  const emitted = Promise.withResolvers();
  const { request, bridge } = await fixture({ emit: emitted.resolve });
  bridge.activate();
  const result = request('tools/call', projects, 38);
  const { toolCallId } = await emitted.promise;
  host.failed(sessionID, toolCallId);
  expect(await result).toMatchObject({ id: 38, result: { isError: true } });
});

test.each(['before', 'after'])('stop %s permission.asked rejects only the corresponding host approval', async when => {
  const requests = new Map();
  const permission = {
    assert(input) {
      const gate = Promise.withResolvers();
      const id = `per_${requests.size}`;
      requests.set(id, { ...input, id, gate });
      return gate.promise;
    },
    list: async () => [],
    reply: vi.fn(async ({ requestID }) => {
      const { source } = requests.get(requestID);
      for (const [key, request] of requests) {
        if (request.source.messageID !== source.messageID) continue;
        requests.delete(key);
        request.gate.reject(new Error('Permission.DeclinedError'));
      }
    }),
  };
  const approvals = createDevinApprovals(permission, interrupt);
  const input = { sessionID, agent, action: 'read', resources: ['file.txt'] };
  const stop = new AbortController();
  const first = approvals.assert(input, stop.signal);
  const second = approvals.assert(input, new AbortController().signal);
  const refused = expect(first).rejects.toThrow('Permission.DeclinedError');
  if (when === 'before') stop.abort();
  requests.forEach(approvals.asked);
  if (when === 'after') stop.abort();
  await refused;
  expect(permission.reply).toHaveBeenCalledExactlyOnceWith({ sessionID, requestID: 'per_0', decision: 'reject' });
  expect([...requests.keys()]).toEqual(['per_1']);
  requests.get('per_1').gate.resolve();
  await second;
});

test('plain ACP denial interrupts while a correction or policy block does not', async () => {
  const stop = vi.fn();
  const permission = { assert: vi.fn() };
  const approvals = createDevinApprovals(permission, stop);
  const input = { sessionID, agent, action: 'read', resources: ['file.txt'] };
  for (const tag of ['Permission.CorrectedError', 'Permission.BlockedError', 'Permission.DeclinedError']) {
    const error = Object.assign(new Error(tag), { _tag: tag });
    permission.assert.mockRejectedValueOnce(error);
    await expect(approvals.assert(input, new AbortController().signal)).rejects.toBe(error);
    expect(stop).toHaveBeenCalledTimes(tag === 'Permission.DeclinedError' ? 1 : 0);
  }
  expect(stop).toHaveBeenCalledWith(sessionID);
});

test('ACP recheck requires both effective policies without reopening an approval', async () => {
  const signal = new AbortController().signal;
  const permission = { assert: vi.fn(), assertNotDenied: vi.fn() };
  const input = { sessionID, agent, action: 'read', resources: ['file.txt'] };
  const check = createDevinApprovals(permission, interrupt).recheck;
  await check(input, signal);
  expect(permission.assertNotDenied.mock.calls).toEqual([[{ ...input, action: 'provider.use', resources: ['devin'] }], [input]]);
  permission.assertNotDenied.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'));
  await expect(check(input, signal)).rejects.toThrow('revoked');
  await expect(createDevinApprovals({}, interrupt).recheck(input, signal)).rejects.toThrow('unavailable');
  expect(permission.assert).not.toHaveBeenCalled();
});

test('a cancelled request cannot dispatch after a delayed policy check', async () => {
  const started = Promise.withResolvers();
  const policy = Promise.withResolvers();
  const { request, post, bridge, emit } = await fixture({ current: () => { started.resolve(); return policy.promise; } });
  bridge.activate();
  const answer = request('tools/call', projects, 'pending');
  await started.promise;
  expect((await post('notifications/cancelled', { requestId: 'pending' })).status).toBe(202);
  policy.resolve(true);
  expect((await answer).result.isError).toBe(true);
  expect(emit).not.toHaveBeenCalled();
});

test('a wrong-session hook cannot finish a call and cancellation revokes the lease', async () => {
  const emitted = Promise.withResolvers();
  const { request, post, bridge, controller } = await fixture({ emit: emitted.resolve });
  bridge.activate();
  const answer = request('tools/call', projects, 42);
  const { toolCallId } = await emitted.promise;
  host.finish({ sessionID: 'ses_other', agent, messageID, tool: 'openchamber', id: toolCallId, status: 'completed', result: { content: 'wrong' } });
  expect((await post('notifications/cancelled', { requestId: 42 })).status).toBe(202);
  expect((await answer).result.isError).toBe(true);
  controller.abort();
  await bridge.close();
  expect(() => bridge.activate()).toThrow('closed');
  await expect(post('tools/list', {}, 3)).rejects.toThrow();
});
