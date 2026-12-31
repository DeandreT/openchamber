import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { devinCliPath } from '../opencode/devin-policy.js';
import { openChamberDataDir } from '../shared/data-dir.js';
import { devinBodyDigest, readDevinTurns, type DevinTurn, type LeadPin } from '../watch/devin-turn.js';
import { workerBinding } from './display.js';
import { directQueueSession } from './queue.js';
import type { DevinHost } from './picker.js';

type Stored = Awaited<ReturnType<DevinHost['storage']['get']>>;

const transport = Symbol('Watch handoff');
const proofHeader = 'x-openchamber-watch-proof';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const leadMetadata = z.object({ openchamber: z.object({ lead: z.object({ at: z.int().positive() }) }) });
const lead = z.object({
  id: z.string(), projectID: z.string(), location: z.object({ directory: z.string() }), agent: z.string(),
  model: z.object({ providerID: z.literal('devin'), id: z.string(), variant: z.literal('default').optional() }),
  metadata: leadMetadata,
});
const binding = workerBinding.omit({ fence: true });
const assignment = binding.extend({ directory: z.string(), label: z.string() });
const worker = binding.extend({ poolID: z.null() });
const child = z.object({ id: z.string(), agent: z.string(), projectID: z.string(), parentID: z.never().optional(),
  location: z.object({ directory: z.string(), workspaceID: z.never().optional() }), model: z.object({ providerID: z.literal('devin'), id: z.string(), variant: z.literal('default').optional() }),
  time: z.object({ archived: z.never().optional() }).optional(), revert: z.never().optional(),
  metadata: z.object({ openchamber: z.object({ kind: z.literal('operator-child'), devinWorker: z.literal(true), parentID: z.string(),
    poolId: z.never().optional(), remoteOwner: z.never().optional() }) }),
});
type Candidate = Parameters<typeof directQueueSession>[0];
export function wakeDenied(): never { throw new Error('The Watch delivery could not be verified.'); }

export function watchHeader(headers: Record<string, string | undefined>) {
  const value = headers[proofHeader];
  if (value === undefined) return undefined;
  delete headers[proofHeader];
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value) || Buffer.from(value, 'base64url').toString('base64url') !== value) wakeDenied();
  return { [transport]: digest(value) };
}

export function leadFor(session: Candidate, origin: string, revision: string): LeadPin {
  if (!directQueueSession(session)) wakeDenied();
  const { id, agent, model, location, projectID, metadata } = lead.parse(session);
  return { owner: id, origin, revision, agent, modelID: model.id, mark: metadata.openchamber.lead.at,
    providerID: 'devin', variant: 'default', directory: location.directory, projectID };
}

function assertLead(session: Candidate, pin: LeadPin) {
  const actual = leadFor(session, pin.origin, pin.revision);
  if (actual.owner !== pin.owner || actual.agent !== pin.agent || actual.mark !== pin.mark || actual.directory !== pin.directory
    || actual.projectID !== pin.projectID || actual.modelID !== pin.modelID) wakeDenied();
}

function turns(owner: string) {
  const file = join(openChamberDataDir(), 'openchamber.sqlite');
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) wakeDenied();
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=100');
    const result = readDevinTurns(db, owner);
    if (result.status === 'unavailable') wakeDenied();
    return result.status === 'found' ? result.value : [];
  } finally { db.close(); }
}

const plainBatch = z.object({ leadMark: z.never().optional(), wake: z.never().optional() }).optional();
export function checkLeadQueue(session: Candidate, revision: string, previous?: Stored) {
  if (!leadMetadata.safeParse(session.metadata).success) {
    if (!plainBatch.safeParse(previous).success) wakeDenied();
    return;
  }
  for (const turn of turns(session.id)) {
    assertLead(session, turn.pin);
    if (turn.state.phase !== 'published' || turn.pin.revision !== revision) wakeDenied();
  }
}

export function currentWake(session: Candidate, batch: string, published = false) {
  if (!devinCliPath() || !batch.endsWith('_ocw1')) wakeDenied();
  const rows = turns(session.id);
  const turn = rows.find(row => 'batch' in row.state && row.state.batch === batch);
  if (!turn || (turn.state.phase !== 'claimed' && !(published && turn.state.phase === 'published'))) wakeDenied();
  if (!published && rows.some(row => row !== turn && row.state.phase !== 'published')) wakeDenied();
  assertLead(session, turn.pin);
  const { bodyDigest, proofDigest } = turn.state.claim;
  const claimDigest = digest(JSON.stringify([turn.pin, turn.members, batch, bodyDigest, proofDigest]));
  return { turn, claimDigest, bodyDigest, proofDigest };
}

export function checkMember(turn: DevinTurn, member: DevinTurn['members'][number], saved: Stored, session: Candidate) {
  const pin = worker.parse(saved);
  const current = child.parse(session);
  const path = join(openChamberDataDir(), 'devin-owned-v1', `session-${member.child}.json`);
  const record = assignment.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (record.directory !== turn.pin.directory || current.id !== member.child || current.projectID !== turn.pin.projectID
    || current.location.directory !== record.directory || current.metadata.openchamber.parentID !== turn.pin.owner
    || current.agent !== member.agent || current.model.id !== member.modelID) wakeDenied();
  for (const item of [pin, record]) {
    if (item.ownerID !== turn.pin.owner || item.sessionID !== member.child || item.messageID !== member.assignmentID
      || item.workerID !== member.workerID || item.bindingID !== member.bindingID || item.agent !== member.agent
      || item.modelID !== member.modelID || item.revision !== member.revision || item.revision !== turn.pin.revision) wakeDenied();
  }
}

type Synthetic = { id: string; metadata?: { count?: number }; [transport]?: string };
export function watchRequest(input: Synthetic) {
  const reserved = input.id?.endsWith('_ocw1') === true;
  if (reserved !== (input[transport] !== undefined)) wakeDenied();
  return reserved;
}

export function verifyWatchRequest(session: Candidate, input: Synthetic) {
  const wake = currentWake(session, input.id);
  const proof = input[transport];
  if (!proof || !timingSafeEqual(Buffer.from(proof), Buffer.from(wake.proofDigest)) || input.metadata?.count !== wake.turn.members.length
    || devinBodyDigest(input) !== wake.bodyDigest) wakeDenied();
  return wake;
}
