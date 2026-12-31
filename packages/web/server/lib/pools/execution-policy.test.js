import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { assertOrdinarySquad } from './execution-policy.js';

it('reads the committed assignment while the scheduler closes and reopens its WAL connection', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'squad-policy-'));
  vi.stubEnv('OPENCHAMBER_DATA_DIR', directory);
  const pool = { poolId: 'pool_test', state: 'running', approvedModels: ['fixture/lead'], tasks: [
    { state: 'running', attempt: { sessionId: 'ses_live', fence: 'current', profile: { model: 'fixture/lead' } } },
  ] };
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    for (let i = 0; i < 100; i++) {
      const db = new DatabaseSync(workerData.path);
      db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS pools(id TEXT PRIMARY KEY, active INTEGER, body TEXT)');
      db.prepare('INSERT OR REPLACE INTO pools VALUES (?, 1, ?)').run('pool_test', workerData.body);
      if (!i) parentPort.postMessage('ready');
      db.close();
    }
  `, { eval: true, workerData: { path: join(directory, 'openchamber.sqlite'), body: JSON.stringify(pool) } });
  try {
    const exited = once(worker, 'exit');
    await once(worker, 'message');
    for (let i = 0; i < 100; i++) assertOrdinarySquad({ poolId: pool.poolId, sessionID: 'ses_live' });
    expect(await exited).toEqual([0]);
    expect(() => assertOrdinarySquad({ poolId: pool.poolId, sessionID: 'ses_other' })).toThrow();
  } finally {
    await worker.terminate();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});
