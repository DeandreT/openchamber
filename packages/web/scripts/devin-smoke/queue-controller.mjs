import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createOpenCodeTrust } from '../../server/lib/opencode-trust/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { createGlobalMessageStreamHub } from '../../server/lib/event-stream/global-hub.ts';
import { createMessageQueueRuntime } from '../../server/lib/message-queue/runtime.ts';
import { registerMessageQueueRoutes } from '../../server/lib/message-queue/routes.ts';

export async function until(label, check) {
  const deadline = Date.now() + 45000;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error(`Timeout waiting for ${label}`);
}

export function observeAdmission(origin, attempts, transport = fetch) {
  let drop;
  let disconnected = false;
  return {
    loseReceipt(text) { drop = text; },
    lost: () => disconnected,
    async fetchImpl(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, origin.origin);
      const prompt = request.method === 'POST' && url.pathname.endsWith('/prompt');
      const body = prompt && await request.clone().json();
      const attempt = { path: url.pathname, body };
      if (prompt) attempts.push(attempt);
      if (disconnected) throw Error('Controller offline after lost receipt');
      const response = await transport(request, { redirect: 'error' });
      if (prompt && body.id && response.ok) {
        const receipt = await response.clone().json();
        attempt.accepted = receipt.data.id;
        assert.equal(attempt.accepted, body.id);
        if (drop && body.text === drop) {
          await response.body.cancel();
          disconnected = true;
          throw Error('Lost prompt response after managed acceptance');
        }
      }
      return response;
    },
  };
}

export function fixtureTrust(home, project) {
  assert.ok(!process.env.OPENCODE_CONFIG_CONTENT, 'Run the fixture without inline OpenCode config');
  const root = resolve(home) + sep;
  assert.ok(project.startsWith(root));
  const fsPromises = {};
  for (const method of ['stat', 'lstat', 'readdir', 'realpath', 'readFile', 'mkdir', 'open']) {
    fsPromises[method] = async (path, ...args) => {
      if (resolve(path) !== resolve(home) && !resolve(path).startsWith(root)) {
        throw Object.assign(Error('Outside fixture'), { code: 'ENOENT' });
      }
      return fs[method](path, ...args);
    };
  }
  const trust = createOpenCodeTrust({ homeDirectory: home, storePath: join(home, 'oc', 'opencode-trust.json'), fsPromises });
  return async directory => directory === project && await trust.isTrusted(directory);
}

export async function startQueue({ origin, headers, home, project }, attempts) {
  assert.equal(origin.hostname, '127.0.0.1');
  const connection = { buildOpenCodeUrl: route => new URL(route, origin).href, getOpenCodeAuthHeaders: () => ({ Authorization: headers.Authorization }) };
  const globalEventHub = createGlobalMessageStreamHub(connection);
  const admission = observeAdmission(origin, attempts, (request, init) => {
    const { pathname, search } = new URL(request.url);
    const sessionRead = request.method === 'GET' && !search && /^\/api\/session\/ses_[^/]+$/.test(pathname);
    if (sessionRead || pathname.startsWith('/api/rpc/openchamber.devin/') || request.headers.has('x-opencode-directory')) {
      assert.equal(request.headers.get('x-opencode-directory'), encodeURIComponent(project));
    }
    return fetch(request, init);
  });
  const updates = [];
  const holds = new Set();
  const runtime = createMessageQueueRuntime({ ...connection, globalEventHub, dataDir: join(home, 'oc'),
    fetchImpl: admission.fetchImpl, broadcastGlobalUiEvent: event => updates.push(event.properties),
    devin: { trusted: fixtureTrust(home, project), blocked: async id => holds.has(id) },
  });
  const app = express();
  const token = randomUUID();
  app.use((req, res, next) => req.get('x-fixture') === token ? next() : res.sendStatus(403));
  app.use(express.json());
  registerMessageQueueRoutes(app, runtime);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/message-queue`;
  const call = async (method, path, body, status = 200) => {
    const response = await fetch(base + path, { method, headers: { 'x-fixture': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(20000) });
    const value = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${response.status} ${value.error ?? ''}`);
    return value;
  };
  const stop = async () => {
    globalEventHub.stop();
    await runtime.stop();
    await runtime.flush();
    await new Promise(resolve => server.close(resolve));
  };
  try {
    runtime.start();
    globalEventHub.start();
    await until('queue event stream connection', () => globalEventHub.isConnected());
    await runtime.load();
  } catch (error) {
    await stop();
    throw error;
  }
  return { admission, updates, stop,
    hold(id) {
      holds.add(id);
      return () => {
        holds.delete(id);
        runtime.release(id);
      };
    },
    async reconnect() {
      globalEventHub.stop();
      assert.equal(globalEventHub.isConnected(), false);
      globalEventHub.start();
      await until('queue event stream reconnection', () => globalEventHub.isConnected());
    },
    session(id) {
      const root = `/sessions/${id}`;
      return {
        enqueue: (entry, status) => call('POST', `${root}/items`, entry, status),
        receipt: key => call('GET', `${root}/enqueues/${key}`),
        cancel: key => call('DELETE', `${root}/enqueues/${key}`),
        remove: itemId => call('DELETE', `${root}/items/${itemId}`),
        take: (itemId, clientKey, status) => call('POST', `${root}/items/${itemId}/take`, { clientKey }, status),
        send: (itemId, clientKey, revision) => call('POST', `${root}/items/${itemId}/send`, { clientKey, revision }),
        reorder: itemIds => call('PUT', `${root}/order`, { itemIds }),
        takeAll: () => call('POST', `${root}/take`, {}, 409),
        items: async () => (await call('GET', '')).sessions.find(row => row.sessionId === id)?.items ?? [],
      };
    },
  };
}
