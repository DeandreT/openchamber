import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { devinIdentifier as id, devinDigest as digest, leadPin as pin, workerBinding } from '../devin/display.js';

const mark = z.int().positive();
const synthetic = z.strictObject({
  sessionID: id, id, text: z.string().min(1).max(8000), description: z.literal('Watch: batch'),
  metadata: z.strictObject({
    source: z.literal('openchamber-watch'), watchId: z.literal('lead-default'), batchId: id,
    count: z.int().positive().max(200), kind: z.literal('batch'),
  }),
  delivery: z.literal('steer'), resume: z.literal(true),
});

export const devinBodyDigest = synthetic.transform(body => {
  const { source, watchId, batchId, count, kind } = body.metadata;
  if (body.id !== batchId) throw new Error('Watch batch identity changed');
  return createHash('sha256').update(JSON.stringify([
    body.sessionID, body.id, body.text, body.description, source, watchId, batchId, count, kind, body.delivery, body.resume,
  ])).digest('hex');
}).parse;

const selection = workerBinding.pick({ agent: true, modelID: true, revision: true });
export const memberSchema = selection.extend({ child: id, assignmentID: id, workerID: id, bindingID: digest });
const member = memberSchema.extend({ registrationID: id.optional(), eventID: id.optional(), childIdleID: id.optional() });
const claim = z.strictObject({ bodyDigest: digest, proofDigest: digest });
const publication = z.strictObject({ owner: id, mark, inputID: id, assistantID: id, callId: z.string().regex(/^devin_[0-9a-f-]+$/u), idleID: id });
const state = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.literal('collecting') }),
  z.strictObject({ phase: z.literal('batched'), batch: id, templateDigest: digest }),
  z.strictObject({ phase: z.literal('claimed'), batch: id, claim }),
  z.strictObject({ phase: z.literal('published'), batch: id, claim, publication }),
  z.strictObject({ phase: z.literal('held'), batch: id.optional() }),
]);

export const turnSchema = z.strictObject({ pin, members: z.array(member).min(1).max(200), state, version: z.int().positive() })
  .refine(({ pin, members, state }) => {
    for (const key of ['child', 'assignmentID', 'registrationID', 'eventID', 'childIdleID'] as const) {
      const ids = members.flatMap(m => m[key] ?? []);
      if (new Set(ids).size !== ids.length) return false;
    }
    if (members.some(m => m.child === pin.owner || !!m.eventID !== !!m.childIdleID || (m.eventID && !m.registrationID))) return false;
    if (state.phase === 'held' || state.phase === 'collecting') return true;
    if (!members.every(m => m.eventID) || state.batch === pin.origin) return false;
    if (state.phase !== 'published') return true;
    const proof = state.publication;
    return proof.owner === pin.owner && proof.mark === pin.mark && proof.inputID === state.batch
      && new Set([pin.origin, state.batch, proof.assistantID, proof.idleID]).size === 4;
  });

export type LeadPin = z.infer<typeof pin>;
export type DevinMember = z.infer<typeof member>;
export type DevinPublication = z.infer<typeof publication>;
export type DevinClaim = z.infer<typeof claim>;
export type DevinTurn = z.infer<typeof turnSchema>;

type Reader = Pick<SqliteConnection, 'all'> | Pick<DatabaseSync, 'prepare'>;
type Read<T> = { status: 'found'; value: T } | { status: 'missing' } | { status: 'unavailable' };
const row = z.object({ owner: id, origin: id, batch: id.nullable(), version: z.int().positive(), body: z.string() });

export function decodeTurn(raw: ReturnType<SqliteConnection['all']>[number]): DevinTurn {
  const record = row.parse(raw);
  const turn = turnSchema.parse(JSON.parse(record.body));
  const batch = 'batch' in turn.state ? turn.state.batch : undefined;
  if (turn.pin.owner !== record.owner || turn.pin.origin !== record.origin || turn.version !== record.version || (batch ?? null) !== record.batch) {
    throw new Error('Inconsistent Devin turn');
  }
  return turn;
}

function read(db: Reader, owner: string, batch?: string): Read<DevinTurn[]> {
  try {
    const all = (sql: string, params: string[]) => 'prepare' in db ? db.prepare(sql).all(...params) : db.all(sql, params);
    if (!all("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_devin_turns_v1'", []).length) return { status: 'missing' };
    const rows = batch === undefined
      ? all('SELECT * FROM watch_devin_turns_v1 WHERE owner=? ORDER BY origin', [id.parse(owner)])
      : all('SELECT * FROM watch_devin_turns_v1 WHERE owner=? AND batch=?', [id.parse(owner), id.parse(batch)]);
    return rows.length ? { status: 'found', value: rows.map(decodeTurn) } : { status: 'missing' };
  } catch {
    return { status: 'unavailable' };
  }
}

export function readDevinTurns(db: Reader, owner: string) { return read(db, owner); }

export function readDevinBatch(db: Reader, owner: string, batch: string): Read<DevinTurn> {
  if (!id.safeParse(batch).success) return { status: 'unavailable' };
  const result = read(db, owner, batch);
  if (result.status !== 'found') return result;
  const [turn] = result.value;
  return turn && result.value.length === 1 ? { status: 'found', value: turn } : { status: 'unavailable' };
}
