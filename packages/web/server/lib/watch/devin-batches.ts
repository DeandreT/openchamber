import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { LEAD_WATCH, type Batch, type DevinReport } from './contracts.js';
import { createDevinTurnStore } from './devin-turn-store.js';
import { readDevinBatch, readDevinTurns, type DevinClaim, type DevinTurn } from './devin-turn.js';

export type Candidate = { turn: DevinTurn; revision: string };

export function createDevinBatches(db: SqliteConnection) {
  const turns = createDevinTurnStore(db);
  const read = (owner: string) => readDevinTurns(db, owner);
  const batch = (owner: string, id: string) => readDevinBatch(db, owner, id);
  function onlyOpen(owner: string, retryUnavailable = false) {
    const rows = read(owner);
    if (retryUnavailable && rows.status === 'unavailable') throw new Error('Cannot verify pending Watch group');
    if (rows.status !== 'found') return;
    const open = rows.value.filter(row => row.state.phase !== 'published');
    if (open.length === 1) return open[0];
  }
  function completed(owner: string, child: string, assignmentID: string, eventID: string, report: DevinReport) {
    const rows = read(owner);
    if (rows.status !== 'found') return;
    const matches = rows.value.filter(turn => turn.members.some(m => m.child === child && m.assignmentID === assignmentID));
    const [turn] = matches;
    if (matches.length !== 1 || !turn) return;
    turns.completed(owner, turn.pin.origin, { child, assignmentID, eventID, registrationID: report.registrationID, childIdleID: report.childIdleID });
  }
  function replay(owner: string, eventID: string, child: string, assignmentID: string, report: DevinReport, text: string) {
    const rows = read(owner);
    if (rows.status !== 'found') return;
    for (const turn of rows.value) {
      const member = turn.members.find(m => m.eventID === eventID);
      if (!member) continue;
      const event = db.get("SELECT json_extract(payload,'$.text') AS text FROM watch_events WHERE owner=? AND id=?", [owner, eventID]);
      if (event?.text !== text || member.child !== child || member.assignmentID !== assignmentID
        || member.registrationID !== report.registrationID || member.childIdleID !== report.childIdleID) turns.hold(owner, turn.pin.origin);
    }
  }
  function matches(turn: DevinTurn, id?: string) {
    const rows = db.all(
      `SELECT id,child,deferred,json_extract(payload,'$.state') AS state FROM watch_events
        WHERE owner=? AND watch=? AND ${id ? 'batch=?' : 'pending=1'} LIMIT 201`,
      [turn.pin.owner, LEAD_WATCH, ...(id ? [id] : [])],
    );
    return rows.length === turn.members.length && rows.every(row => row.deferred === 1 && row.state === 'done'
      && turn.members.some(m => m.eventID === row.id && m.child === row.child));
  }
  function candidate(owner: string, revision: string, retryUnavailable = false): Candidate | undefined {
    const turn = onlyOpen(owner, retryUnavailable);
    if (turn?.state.phase === 'collecting' && matches(turn)) return { turn, revision };
  }
  const templateDigest = (text: string, early?: true) => createHash('sha256').update(JSON.stringify([text, !!early])).digest('hex');
  function seal(candidate: Candidate, id: string, count: number, text: string, early?: true) {
    const { turn } = candidate;
    if (count !== turn.members.length || !same(onlyOpen(turn.pin.owner), turn) || !matches(turn)) return false;
    const events = turn.members.flatMap(m => m.eventID ?? []);
    return turns.batched(turn, id, events, templateDigest(text, early)) === 'applied';
  }
  function claim(turn: DevinTurn, original: Batch, frozen: Batch, evidence: DevinClaim) {
    return db.transaction(() => {
      const { sessionID, id } = original;
      if (turn.state.phase !== 'batched' || turn.state.batch !== id || original.metadata.count !== turn.members.length
        || turn.state.templateDigest !== templateDigest(original.text, original.early)) return false;
      const row = db.get('SELECT payload FROM watch_deliveries WHERE owner=? AND id=?', [sessionID, id]);
      const payload = z.string().min(1).safeParse(row?.payload).data;
      if (!payload || !same(JSON.parse(payload), original) || !same(onlyOpen(sessionID), turn) || !matches(turn, id)) return false;
      if (turns.claim(turn, evidence) !== 'applied') return false;
      db.run('UPDATE watch_deliveries SET payload=? WHERE id=?', [JSON.stringify(frozen), id]);
      return true;
    });
  }
  return { turns, read, batch, completed, replay, candidate, seal, claim };
}
