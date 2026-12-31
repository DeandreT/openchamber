import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { readOwnedAssignment } from '../openchamber-sessions/owned-workers.js';
import type { DevinReport } from '../watch/contracts.js';
import type { DevinMember } from '../watch/devin-turn.js';
import { idleRecordSchema, measureAssignment } from './assignment.js';
import { sessionReportMetadataSchema } from './report.js';
import type { DispatchEntry } from './runtime.js';
import { owesNothing } from './store.js';
import type { ReadTeam } from './team-standing.js';

export const workerSession = z.object({
  id: z.string(), agent: z.string(), parentID: z.never().optional(), revert: z.never().optional(),
  model: z.object({ providerID: z.literal('devin'), id: z.string(), variant: z.literal('default').optional() }),
  location: z.object({ directory: z.string(), workspaceID: z.never().optional() }),
  time: z.object({ archived: z.never().optional() }).optional(),
  metadata: z.object({ openchamber: z.object({
    kind: z.literal('operator-child'), parentID: z.string(), devinWorker: z.literal(true), remoteOwner: z.never().optional(),
    report: z.unknown(),
  }) }),
});

type Options = {
  dataDir: string;
  available: () => boolean;
  busy: (child: string) => boolean;
  current: () => Iterable<DispatchEntry>;
  load: () => Promise<void>;
  committed: () => Promise<DispatchEntry[]>;
  empty: (owner: string) => Promise<Readiness>;
  session: (child: string) => Promise<z.output<typeof workerSession> | null>;
  records: (child: string) => Promise<unknown[] | null>;
  inbox: (child: string) => Promise<unknown[] | null>;
  team: ReadTeam;
};
type Readiness = 'settled' | 'busy' | 'unknown';

export function createWorkerReadiness(options: Options) {
  async function verify(entry: DispatchEntry, target: string, member?: DevinMember) {
    const { sessionId: child, parentSessionId: owner, devinAssignmentID } = entry;
    const [saved, session, records] = await Promise.all([
      readOwnedAssignment(options.dataDir, child), options.session(child), options.records(child),
    ]);
    if (!saved || saved.ownerID !== owner || saved.messageID !== devinAssignmentID || session?.id !== child
      || session.metadata.openchamber.parentID !== owner || session.location.directory !== saved.directory
      || session.model.id !== saved.modelID || session.agent !== saved.agent || !records) return false;
    if (member && (member.workerID !== saved.workerID || member.bindingID !== saved.bindingID || member.revision !== saved.revision
      || member.agent !== saved.agent || member.modelID !== saved.modelID)) return false;
    const report = sessionReportMetadataSchema.safeParse(session.metadata).data;
    const idle = idleRecordSchema.safeParse(records[0]).data;
    return report?.state === 'done' && report.at === entry.reportAt && report.afterIdleId === null
      && idle?.id === target && idle.outcome === 'succeeded' && !records.slice(1).some(row => idleRecordSchema.safeParse(row).success)
      && measureAssignment(records, target)?.id === devinAssignmentID;
  }

  async function report(entry: DispatchEntry): Promise<DevinReport | undefined> {
    const { targetIdleId, devinAssignmentID, outgoing } = entry;
    if (!devinAssignmentID || !entry.follow || entry.remoteOwner || entry.lastMessage || entry.closing || entry.silent || !targetIdleId
      || outgoing?.metadata.assignment?.id !== devinAssignmentID || outgoing.metadata.sessionID !== entry.sessionId
      || outgoing.metadata.status !== 'done' || outgoing.metadata.state !== 'completed' || outgoing.metadata.wakesLead) return;
    if (await verify(entry, targetIdleId).catch(() => false)) return { registrationID: entry.id, childIdleID: targetIdleId };
  }

  function check(entries: Iterable<DispatchEntry>, owner: string, members: readonly DevinMember[]): Readiness {
    const local = Array.from(entries).filter(row => !row.remoteOwner && row.parentSessionId === owner);
    if (local.length > members.length) return 'busy';
    if (local.length !== members.length || !options.available()) return 'unknown';
    for (const member of members) {
      const entry = local.find(row => row.id === member.registrationID);
      if (!entry || entry.sessionId !== member.child || entry.devinAssignmentID !== member.assignmentID || !member.childIdleID || !member.eventID) return 'unknown';
      if (!owesNothing(entry) || entry.episode || entry.interim || entry.asked?.length || entry.reminded || entry.passed?.length
        || entry.lastMessage || entry.closing || entry.reportId || options.busy(member.child)) return 'busy';
      if (entry.afterIdleId !== member.childIdleID) return 'unknown';
    }
    return 'settled';
  }

  async function readiness(owner: string, members: readonly DevinMember[]): Promise<Readiness> {
    try {
      await options.load();
      if (!members.length) return await options.empty(owner);
      if (new Set(members.map(m => m.child)).size !== members.length) return 'unknown';
      const before = check(options.current(), owner, members);
      if (before !== 'settled') return before;
      const disk = await options.committed();
      const committed = check(disk, owner, members);
      if (committed !== 'settled') return committed;
      const results = await Promise.all(members.map(async member => {
        const entry = disk.find(row => row.id === member.registrationID);
        if (!entry || !member.childIdleID || !await verify(entry, member.childIdleID, member)) return 'unknown';
        const inbox = await options.inbox(member.child);
        return !inbox ? 'unknown' : inbox.length ? 'busy' : 'settled';
      }));
      if (results.includes('unknown')) return 'unknown';
      if (results.includes('busy')) return 'busy';
      const team = await options.team(owner);
      if (!team) return 'unknown';
      if (team.length !== members.length || team.some(agent => agent.state !== 'stopped')) return 'busy';
      const latest = await options.committed();
      const after = check(latest, owner, members);
      if (after !== 'settled') return after;
      const local = (entry: DispatchEntry) => !entry.remoteOwner && entry.parentSessionId === owner;
      if (!isDeepStrictEqual(disk.filter(local), latest.filter(local))) return 'unknown';
      return check(options.current(), owner, members);
    } catch { return 'unknown'; }
  }
  return { readiness, report };
}
