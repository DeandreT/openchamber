import { isDeepStrictEqual as same } from 'node:util';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { ensureDevinTurns } from '../orchestrator/devin-turns.js';
import {
  decodeTurn, memberSchema, readDevinTurns, turnSchema,
  type DevinClaim, type DevinMember, type DevinPublication, type DevinTurn, type LeadPin,
} from './devin-turn.js';

type Completion = { child: string; assignmentID: string; registrationID: string; eventID: string; childIdleID: string };
type Change = 'applied' | 'replay' | 'held' | 'stale';
type State = DevinTurn['state'];
const held = (state: State): State => 'batch' in state ? { phase: 'held', batch: state.batch } : { phase: 'held' };

export function createDevinTurnStore(db: SqliteConnection) {
  function current(owner: string, origin: string) {
    const row = db.get('SELECT * FROM watch_devin_turns_v1 WHERE owner=? AND origin=?', [owner, origin]);
    return row ? decodeTurn(row) : undefined;
  }

  function save(turn: DevinTurn, state: State, members = turn.members): Change {
    const next = turnSchema.parse({ ...turn, members, state, version: turn.version + 1 });
    const batch = 'batch' in state ? state.batch : null;
    const updated = db.get(
      `UPDATE watch_devin_turns_v1 SET version=?,batch=?,body=? WHERE owner=? AND origin=? AND version=? RETURNING version`,
      [next.version, batch ?? null, JSON.stringify(next), turn.pin.owner, turn.pin.origin, turn.version],
    );
    if (!updated) return 'stale';
    return state.phase === 'held' ? 'held' : 'applied';
  }

  function beginMember(pin: LeadPin, input: Omit<DevinMember, 'registrationID' | 'eventID' | 'childIdleID'>): Change {
    const member = memberSchema.parse(input);
    const first = turnSchema.parse({ pin, members: [member], version: 1, state: { phase: 'collecting' } });
    ensureDevinTurns(db);
    const turn = current(pin.owner, pin.origin);
    if (!turn) {
      const inserted = db.get(`INSERT INTO watch_devin_turns_v1(owner,origin,version,body) VALUES(?,?,1,?)
        ON CONFLICT(owner,origin) DO NOTHING RETURNING version`, [pin.owner, pin.origin, JSON.stringify(first)]);
      return inserted ? 'applied' : 'stale';
    }
    if (turn.state.phase === 'held') return 'held';
    const previous = turn.members.find(m => m.child === member.child || m.assignmentID === member.assignmentID);
    if (!same(turn.pin, pin)) return save(turn, held(turn.state));
    if (previous && same(memberSchema.strip().parse(previous), member)) return 'replay';
    if (previous || turn.state.phase !== 'collecting') return save(turn, held(turn.state));
    return save(turn, turn.state, [...turn.members, member]);
  }

  function link(owner: string, origin: string, assignmentID: string, registrationID: string, done?: Completion): Change {
    const turn = current(owner, origin);
    if (!turn) return 'stale';
    if (turn.state.phase === 'held') return 'held';
    const member = turn.members.find(m => m.assignmentID === assignmentID);
    if (!member || (done && (!member.registrationID || member.child !== done.child))
      || (member.registrationID && member.registrationID !== registrationID)) return save(turn, held(turn.state));
    const next = done ? { ...member, eventID: done.eventID, childIdleID: done.childIdleID } : { ...member, registrationID };
    if (same(member, next)) return 'replay';
    const members = turn.members.map(m => m === member ? next : m);
    if (turn.state.phase !== 'collecting' || member.eventID || !turnSchema.safeParse({ ...turn, members }).success) {
      return save(turn, held(turn.state));
    }
    return save(turn, turn.state, members);
  }

  function advance(snapshot: DevinTurn, target: 'batched' | 'claimed' | 'published', change: (state: State) => State): Change {
    const turn = current(snapshot.pin.owner, snapshot.pin.origin);
    if (!turn) return 'stale';
    if (turn.state.phase === 'held') return 'held';
    if (!same(snapshot.pin, turn.pin) || !same(snapshot.members, turn.members)) return 'stale';
    const state = change(turn.state);
    if (same(state, turn.state)) return 'replay';
    if (snapshot.version !== turn.version || !same(snapshot.state, turn.state)) return 'stale';
    if (state.phase !== target || !turnSchema.safeParse({ ...turn, state }).success) return save(turn, held(turn.state));
    return save(turn, state);
  }

  function hold(owner: string, origin: string): Change {
    const turn = current(owner, origin);
    if (!turn) return 'stale';
    return turn.state.phase === 'held' ? 'held' : save(turn, held(turn.state));
  }

  return {
    beginMember,
    registered: (owner: string, origin: string, assignmentID: string, registrationID: string) => link(owner, origin, assignmentID, registrationID),
    completed: (owner: string, origin: string, done: Completion) => link(owner, origin, done.assignmentID, done.registrationID, done),
    batched: (turn: DevinTurn, batch: string, eventIDs: string[], templateDigest: string) => advance(turn, 'batched', state => {
      const ids = new Set(eventIDs);
      if (ids.size !== eventIDs.length || ids.size !== turn.members.length || !turn.members.every(m => m.eventID && ids.has(m.eventID))) return held(state);
      if (state.phase === 'collecting') return { phase: 'batched', batch, templateDigest };
      if (state.phase === 'batched' && state.templateDigest !== templateDigest) return held(state);
      return state.batch === batch ? state : held(state);
    }),
    claim: (turn: DevinTurn, claim: DevinClaim) => advance(turn, 'claimed', state => {
      if (state.phase === 'batched') return { phase: 'claimed', batch: state.batch, claim };
      return 'claim' in state && same(state.claim, claim) ? state : held(state);
    }),
    published: (turn: DevinTurn, publication: DevinPublication) => advance(turn, 'published', state => {
      if (state.phase === 'claimed') return { ...state, phase: 'published', publication };
      return state.phase === 'published' && same(state.publication, publication) ? state : held(state);
    }),
    hold,
    archive(owner: string) {
      const result = readDevinTurns(db, owner);
      if (result.status === 'unavailable') throw new Error('Cannot read Devin turns');
      if (result.status === 'found') for (const turn of result.value) {
        if (hold(owner, turn.pin.origin) !== 'held') throw new Error('Devin turn changed during archive');
      }
    },
  };
}
