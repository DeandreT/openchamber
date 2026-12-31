import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as workers from '../openchamber-sessions/owned-workers.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createDispatchResultsRuntime } from './runtime.js';

const owner = 'ses_owner';
const child = 'ses_worker';
const entry = { id: 'dispatch-one', sessionId: child, parentSessionId: owner, dispatchedAt: 5, awaitingTurn: true };
let dataDir;
let file;
let connected;
let reconnect;
let remote;
let active;
let runtimes;
const write = entries => writeFile(file, JSON.stringify({ version: 1, entries }));
const create = (options = {}) => {
  const runtime = createDispatchResultsRuntime({
    dataDir, quietMs: 60000,
    globalEventHub: {
      isConnected: () => connected,
      subscribeStatus: listener => { reconnect = () => listener({ type: 'connect' }); return () => {}; },
      subscribeEvent: () => () => {},
    },
    buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
    fetchImpl: async url => {
      if (url.endsWith('/active')) return Response.json({ data: active });
      if (url.endsWith(`/${child}`)) return Response.json({ data: { id: child, metadata: { openchamber: { kind: 'operator-child', parentID: owner } } } });
      return new Response(null, { status: 503 });
    },
    readRemoteTeam: remote, ...options,
  });
  runtimes.push(runtime);
  return runtime;
};
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'empty-dispatch-'));
  file = join(dataDir, 'dispatch-results.json');
  active = {};
  connected = true;
  remote = vi.fn(async () => []);
  runtimes = [];
});
afterEach(async () => {
  for (const runtime of runtimes) { runtime.stop(); await runtime.flush(); }
  await rm(dataDir, { force: true, recursive: true });
});

it('proves a pristine owner without creating files, then rechecks across reconnect', async () => {
  const runtime = create();
  runtime.start();
  expect(await runtime.readiness(owner, [])).toBe('settled');
  expect(await readdir(dataDir)).toEqual([]);
  connected = false;
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  connected = true;
  reconnect();
  expect(await runtime.readiness(owner, [])).toBe('settled');
  remote.mockImplementationOnce(async () => { reconnect(); return []; });
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  expect(await runtime.readiness(owner, [])).toBe('settled');
  runtime.stop();
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('accepts a clean saved empty set and ignores another owner’s registrations across restart', async () => {
  await write([]);
  const db = openOrchestrator(dataDir);
  db.run('INSERT INTO lead_assignments(owner,id,member,sent) VALUES(?,?,?,?)', ['ses_peer', 'msg_job', child, 10]);
  db.close();
  expect(await create().readiness(owner, [])).toBe('settled');
  await write([{ ...entry, parentSessionId: 'ses_peer' }]);
  const runtime = create();
  expect(await runtime.readiness(owner, [])).toBe('settled');
  await rm(file);
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('holds a missing prior worker registration even when the current list is empty', async () => {
  await write([entry]);
  const runtime = create();
  await runtime.load();
  await runtime.unregister(entry.id);
  expect(runtime.pending()).toEqual([]);
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  const db = openOrchestrator(dataDir);
  db.run('INSERT INTO lead_assignments(owner,id,member,sent) VALUES(?,?,?,?)', [owner, 'msg_job', child, 10]);
  db.close();
  await rm(file);
  expect(await create().readiness(owner, [])).toBe('unknown');
});

const assignmentPath = id => join(dataDir, 'devin-owned-v1', `session-${id}.json`);
const assignment = (sessionID, ownerID) => JSON.stringify({ version: 1, sessionID, ownerID, messageID: 'msg_job',
  directory: '/repo', modelID: `local-${'a'.repeat(64)}`, revision: 'b'.repeat(64), bindingID: 'c'.repeat(64), agent: 'build', label: 'Neon', workerID: 'one' });

it('retains owner evidence after an assignment disappears', async () => {
  await mkdir(join(dataDir, 'devin-owned-v1'));
  await writeFile(assignmentPath(child), assignment(child, owner));
  const runtime = create();
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  await rm(assignmentPath(child));
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  expect(await runtime.readiness('ses_peer', [])).toBe('settled');
});

it('indexes unrelated assignments in bounded batches and reuses them across checks', async () => {
  await mkdir(join(dataDir, 'devin-owned-v1'));
  for (let start = 0; start < 2304; start += 32) {
    await Promise.all(Array.from({ length: 32 }, (_, offset) => {
      const index = start + offset;
      const id = `ses_worker_${index}`;
      return index < 288 ? writeFile(assignmentPath(id), assignment(id, `ses_other_${index}`)) : writeFile(join(dataDir, `other-${index}`), '');
    }));
  }
  const read = vi.spyOn(workers, 'readOwnedAssignment');
  try {
    const runtime = create();
    expect(await runtime.readiness(owner, [])).toBe('unknown');
    expect(read).toHaveBeenCalledTimes(256);
    expect(await runtime.readiness(owner, [])).toBe('settled');
    expect(read).toHaveBeenCalledTimes(288);
    expect(await runtime.readiness(owner, [])).toBe('settled');
    expect(await runtime.readiness('ses_peer', [])).toBe('settled');
    expect(read).toHaveBeenCalledTimes(288);
    expect(await runtime.readiness('ses_other_287', [])).toBe('unknown');
    const id = 'ses_worker_287';
    const temp = `${assignmentPath(id)}.tmp`;
    await writeFile(temp, assignment(id, owner));
    await rename(temp, assignmentPath(id));
    expect(await runtime.readiness(owner, [])).toBe('unknown');
    expect(await runtime.readiness(owner, [])).toBe('unknown');
    expect(await runtime.readiness('ses_peer', [])).toBe('settled');
    expect(read).toHaveBeenCalledTimes(289);
  } finally { read.mockRestore(); }
}, 20000);

it('keeps prior registrations scoped after more than 5,000 owners', async () => {
  const runtime = create();
  for (let batch = 0; batch < 26; batch++) {
    await write(Array.from({ length: 200 }, (_, index) => ({ ...entry, id: `entry_${index}`, sessionId: `ses_child_${index}`, parentSessionId: `ses_prior_${batch}_${index}` })));
    expect(await runtime.readiness(owner, [])).toBe('settled');
  }
  await write([]);
  expect(await runtime.readiness('ses_prior_0_1', [])).toBe('unknown');
  expect(await runtime.readiness(owner, [])).toBe('settled');
});

it('holds malformed or late assignments after a clean read', async () => {
  await mkdir(join(dataDir, 'devin-owned-v1'));
  const runtime = create();
  expect(await runtime.readiness(owner, [])).toBe('settled');
  await writeFile(assignmentPath(child), JSON.stringify({ ownerID: owner }));
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  await rm(assignmentPath(child));
  remote.mockImplementationOnce(async () => {
    await writeFile(assignmentPath(child), assignment(child, owner));
    return [];
  });
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('keeps a quarantined snapshot unknown across ordinary saves and restart', async () => {
  await writeFile(file, '{');
  expect(await create().readiness(owner, [])).toBe('unknown');
  await write([]);
  expect(await create().readiness(owner, [])).toBe('unknown');
});

it('keeps partial evidence through an unrelated save and restart', async () => {
  await write([{ id: 'broken' }]);
  const runtime = create();
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  await runtime.register({ ...entry, parentSessionId: 'ses_peer' });
  expect(await create().readiness(owner, [])).toBe('unknown');
});

it('rejects missing remote coverage and failed, malformed or busy activity reads', async () => {
  expect(await create({ readRemoteTeam: undefined }).readiness(owner, [])).toBe('unknown');
  expect(await create({ fetchImpl: async () => new Response(null, { status: 503 }) }).readiness(owner, [])).toBe('unknown');
  const runtime = create();
  remote.mockResolvedValueOnce(null);
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  remote.mockResolvedValueOnce([{ sessionId: child, state: 'stopped', machine: 'remote' }]);
  expect(await runtime.readiness(owner, [])).toBe('busy');
  active[child] = null;
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  active[child] = { type: 'busy' };
  expect(await runtime.readiness(owner, [])).toBe('busy');
  active = { ses_unreadable: { type: 'busy' } };
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('holds a remote or active worker that appears on readback', async () => {
  const runtime = create();
  remote.mockResolvedValueOnce([]).mockResolvedValueOnce([{ sessionId: child, state: 'working' }]);
  expect(await runtime.readiness(owner, [])).toBe('busy');
  remote.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
    active[child] = { type: 'busy' };
    return [];
  });
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('rechecks a registration that begins during the live read', async () => {
  const runtime = create();
  let registration;
  remote.mockImplementationOnce(async () => { registration = runtime.register(entry); return []; });
  expect(await runtime.readiness(owner, [])).not.toBe('settled');
  await registration;
  expect(runtime.pending()).toMatchObject([{ sessionId: child, parentSessionId: owner, awaitingTurn: true }]);
});

it('holds a registration changed by another process during the live read', async () => {
  const runtime = create();
  remote.mockImplementationOnce(async () => { await write([entry]); return []; });
  expect(await runtime.readiness(owner, [])).toBe('unknown');
  await rm(file);
  expect(await runtime.readiness(owner, [])).toBe('unknown');
});

it('catches a Lead assignment created while reading the remote team', async () => {
  const db = openOrchestrator(dataDir);
  try {
    remote.mockImplementationOnce(async () => {
      db.run('INSERT INTO lead_assignments(owner,id,member,sent) VALUES(?,?,?,?)', [owner, 'msg_late', child, 20]);
      return [];
    });
    expect(await create().readiness(owner, [])).toBe('unknown');
  } finally { db.close(); }
});

it('holds an unreadable snapshot instead of interpreting the error as missing', async () => {
  await mkdir(file);
  expect(await create().readiness(owner, [])).toBe('unknown');
});
