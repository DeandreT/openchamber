import { join } from 'node:path';
import { z } from 'zod';
import { openChamberDataDir } from '../shared/data-dir.js';

const binding = z.object({ modelID: z.string(), revision: z.string(), bindingID: z.string() });
const policy = z.object({
  poolId: z.string(), state: z.enum(['running', 'paused']), approvedModels: z.array(z.string()),
  devinApprovals: z.array(binding).optional(),
  tasks: z.array(z.object({
    state: z.string(), assignment: z.object({ worker: binding.optional() }).optional(),
    attempt: z.object({
      fence: z.string(), sessionId: z.string().optional(), profile: z.object({ model: z.string() }),
      placed: z.unknown(), resolution: z.unknown(), delivered: z.unknown(),
    }).optional(),
  })),
});

interface Execution {
  poolId: string;
  poolFence: string;
  sessionID: string;
  agent: string;
  model: string;
  messageID?: string | undefined;
  bindingID?: string | undefined;
  revision?: string | undefined;
}

function readPolicy(poolId: string) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw new Error('Squad policy is unavailable');
  const db = new sqlite.DatabaseSync(join(openChamberDataDir(), 'openchamber.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=100');
    const body = db.prepare('SELECT body FROM pools WHERE id=? AND active=1').get(poolId)?.body;
    const pool = policy.safeParse(JSON.parse(z.string().parse(body))).data;
    if (!pool || pool.poolId !== poolId) throw new Error('The squad is unavailable');
    return pool;
  } finally {
    db.close();
  }
}

export function assertOrdinarySquad({ poolId, sessionID }: Pick<Execution, 'poolId' | 'sessionID'>) {
  const pool = readPolicy(poolId);
  const task = pool.tasks.find(row => row.attempt?.sessionId === sessionID);
  if (pool.devinApprovals?.length || !task || task.assignment || task.state !== 'running' || task.attempt?.placed) {
    throw new Error('This squad needs a new worker session');
  }
}

export function assertSquadExecution(input: Execution) {
  const { poolId, poolFence, sessionID, model, agent, messageID, bindingID, revision } = input;
  const pool = readPolicy(poolId);
  const task = pool.tasks.find(row => row.attempt?.fence === poolFence);
  const attempt = task?.attempt;
  const worker = task?.assignment?.worker;
  if (!attempt || attempt.sessionId !== sessionID || task?.state !== 'running' || !task.assignment ||
    attempt.placed || attempt.resolution || attempt.delivered || agent !== 'build' ||
    attempt.profile.model.replace(/#default$/, '') !== model.replace(/#default$/, '') || !pool.approvedModels.includes(attempt.profile.model)) {
    throw new Error('The squad assignment is no longer approved');
  }
  if (worker || model.startsWith('devin/')) {
    if (!worker || model !== `devin/${worker.modelID}` || worker.revision !== revision || worker.bindingID !== bindingID ||
      messageID !== `msg_${poolFence.replaceAll('-', '')}` || !pool.devinApprovals?.some(row =>
        row.modelID === worker.modelID && row.bindingID === bindingID && row.revision === revision)) {
      throw new Error('The Devin squad assignment is unavailable');
    }
  }
}
