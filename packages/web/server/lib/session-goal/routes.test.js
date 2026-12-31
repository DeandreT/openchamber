import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerSessionGoalRoutes } from './routes.js';

let dataDir;
let handlers;
let storedGoal;
const requireGoalSession = vi.fn(async () => {});

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-goal-routes-'));
  vi.stubEnv('OPENCHAMBER_DATA_DIR', dataDir);
  handlers = {};
  storedGoal = undefined;
  registerSessionGoalRoutes(Object.fromEntries(['put', 'get', 'delete'].map((method) => [
    method,
    (route, handler) => { handlers[method] = handler; },
  ])), { getMetadata: async () => ({ metadata: { openchamber: { goal: storedGoal } } }), requireGoalSession });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(dataDir, { recursive: true, force: true });
});

const request = async (method, body, sessionId = 'ses_routes') => {
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; },
  };
  await handlers[method]({ params: { sessionId }, body }, response);
  return { status: response.statusCode, body: response.body };
};

describe('goal objective routes', () => {
  it.each([
    ['  finish  ', 'finish'],
    [42, '42'],
    [false, 'false'],
    [['a', 'b'], 'a,b'],
    [{ task: 'finish' }, '[object Object]'],
  ])('preserves JSON content coercion for %j', async (content, expected) => {
    expect(await request('put', { content })).toEqual({ status: 200, body: { ok: true } });
    expect(await request('get')).toEqual({ status: 200, body: { content: expected } });
    expect(await request('delete')).toEqual({ status: 200, body: { ok: true } });
    expect(await request('get')).toEqual({ status: 404, body: { error: 'objective not found' } });
  });

  it.each([undefined, null, false, 42, 'text', [], {}, { content: null }])(
    'rejects a body without objective content: %j',
    async (body) => {
      expect(await request('put', body)).toEqual({
        status: 400,
        body: { error: 'objective content is required' },
      });
    },
  );

  it('rejects invalid session ids before writing', async () => {
    expect(await request('put', { content: 'finish' }, 'abc')).toEqual({
      status: 400,
      body: { error: 'invalid session id' },
    });
    expect(await fs.readdir(dataDir)).toEqual([]);
  });

  it.each([undefined, 'goal-1'])('keeps the old objective on a refused create or edit: %s', async goalId => {
    storedGoal = { id: 'goal-1', objectiveFile: true, status: 'paused' };
    await request('put', { content: 'original' });
    requireGoalSession.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { statusCode: 409 }));
    expect((await request('put', { content: 'replacement', goalId })).status).toBe(409);
    expect((await request('get')).body).toEqual({ content: 'original' });
    expect((await request('delete')).status).toBe(200);
  });

  it('confirms the goal an edit names when it writes the objective', async () => {
    storedGoal = { id: 'goal-1', objectiveFile: true, status: 'paused' };
    expect(await request('put', { content: 'edited', goalId: 'goal-1' })).toEqual({ status: 200, body: { ok: true, goalId: 'goal-1' } });
    expect(await request('get')).toEqual({ status: 200, body: { content: 'edited' } });
  });

  it.each([
    ['completed', { id: 'goal-1', objectiveFile: true, status: 'complete' }],
    ['replaced', { id: 'goal-2', objectiveFile: true, status: 'active' }],
    ['cleared', undefined],
  ])('leaves the objective alone when the goal an edit names was %s meanwhile', async (_change, current) => {
    expect(await request('put', { content: 'original' })).toEqual({ status: 200, body: { ok: true } });
    storedGoal = current;
    expect(await request('put', { content: 'edited', goalId: 'goal-1' })).toEqual({ status: 409, body: { error: 'goal changed' } });
    expect(await request('get')).toEqual({ status: 200, body: { content: 'original' } });
  });
});
