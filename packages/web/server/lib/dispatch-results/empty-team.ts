import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createAssignmentIndex, stamp } from './assignment-index.js';
import type { SessionActivityProbe } from '../opencode/session-activity.js';
import { readDevinTurns } from '../watch/devin-turn.js';
import type { DispatchEntry } from './runtime.js';
import type { ReadTeam } from './team-standing.js';

type Options = {
  filePath: string;
  limit: number;
  schema: z.ZodType<{ entries: DispatchEntry[] }>;
  current: () => Iterable<DispatchEntry>;
  connected: () => boolean;
  activity: SessionActivityProbe;
  remote: ReadTeam | undefined;
};
const statuses = z.record(z.string().min(1), z.object({ type: z.string().min(1) }));

function noHistory(directory: string, owner: string) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) return false;
  const db = new sqlite.DatabaseSync(path.join(directory, 'openchamber.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=100; BEGIN');
    return db.prepare('PRAGMA user_version').get()?.user_version === 9
      && !db.prepare('SELECT 1 FROM lead_assignments WHERE owner=? LIMIT 1').get(owner)
      && !db.prepare('SELECT 1 FROM lead_workers WHERE owner=? LIMIT 1').get(owner)
      && !db.prepare('SELECT 1 FROM watch_events WHERE owner=? AND child IS NOT NULL LIMIT 1').get(owner)
      && readDevinTurns(db, owner).status === 'missing';
  } finally { db.close(); }
}

export function createEmptyTeam({ filePath, limit, schema, current, connected, activity, remote }: Options) {
  const directory = path.dirname(filePath);
  const name = path.basename(filePath);
  const seen = new Set<string>();
  let existed = false;
  let hadHistory = false;
  let hadAssignments = false;
  let incomplete = false;
  let generation = 0;
  function registration(owner: string) {
    seen.add(owner);
  }
  const indexAssignments = createAssignmentIndex(directory, registration);
  let listing: { version: string; dispatch: boolean; history: boolean; assignments: boolean } | undefined;
  function observe(entries: DispatchEntry[] | null) {
    existed = true;
    if (entries) for (const entry of entries) registration(entry.parentSessionId);
    else incomplete = true;
    return entries;
  }
  async function storage() {
    const version = await stamp(directory, 'directory');
    if (listing?.version === version) return listing;
    const files = await readdir(directory, { withFileTypes: true });
    let dispatch = false;
    let history = false;
    let assignments = false;
    for (const file of files) {
      if (file.name.startsWith(`${name}.`)) return null;
      if (file.name === name) {
        if (!file.isFile()) return null;
        dispatch = true;
      }
      if (file.name === 'openchamber.sqlite') {
        if (!file.isFile()) return null;
        history = true;
      }
      if (file.name === 'devin-owned-v1') {
        if (!file.isDirectory()) return null;
        assignments = true;
      }
    }
    if (await stamp(directory, 'directory') !== version) return null;
    listing = { version, dispatch, history, assignments };
    return listing;
  }
  async function snapshot(owner: string) {
    const state = await storage();
    if (!state) return null;
    const { dispatch, history, assignments } = state;
    if ((hadHistory && !history) || (hadAssignments && !assignments)) return null;
    hadHistory ||= history;
    hadAssignments ||= assignments;
    if (history && !noHistory(directory, owner)) return null;
    const indexed = assignments ? await indexAssignments() : '';
    if (indexed === null) return null;
    const evidence = `${history}:${indexed}:`;
    if (!dispatch) return existed ? null : evidence;
    existed = true;
    const raw = await readFile(filePath, 'utf8');
    try { observe(schema.safeParse(JSON.parse(raw)).data?.entries ?? null); }
    catch { incomplete = true; return null; }
    return evidence + raw;
  }
  async function readiness(owner: string): Promise<'unknown' | 'busy' | 'settled'> {
    const start = generation;
    const clear = () => connected() && generation === start && !incomplete && !seen.has(owner)
      && !Array.from(current()).some(row => row.parentSessionId === owner);
    if (!remote || !clear()) return 'unknown';
    const before = await snapshot(owner);
    if (before === null || !clear()) return 'unknown';
    const [team, active] = await Promise.all([remote(owner), activity.fetchActiveSessionStatuses()]);
    if (!Array.isArray(team) || !active || !statuses.safeParse(active).success || Object.keys(active).length > limit) return 'unknown';
    if (team.length || Object.hasOwn(active, owner)) return 'busy';
    const descendants = await activity.hasWorkingDescendants(owner, active);
    if (descendants !== false) return descendants ? 'busy' : 'unknown';
    const [latest, running] = await Promise.all([remote(owner), activity.fetchActiveSessionStatuses()]);
    if (!Array.isArray(latest) || !running || !statuses.safeParse(running).success) return 'unknown';
    if (latest.length || Object.hasOwn(running, owner)) return 'busy';
    if (Object.keys(running).length !== Object.keys(active).length || Object.keys(running).some(id => !Object.hasOwn(active, id))) return 'unknown';
    return await snapshot(owner) === before && clear() ? 'settled' : 'unknown';
  }
  return { observe, registration, readiness, reconnect: () => { generation++; }, incomplete: () => incomplete };
}
