import { createHash } from 'node:crypto';
import { z } from 'zod';
import { wakeEvidence, devinIdentifier as id, devinDigest as digest } from './display.js';
import { checkpoint, confirmationID } from './journal.js';
import type { DevinHost } from './picker.js';
import { checkMember, currentWake, leadFor, wakeDenied } from './watch.js';

export const wakeBinding = z.strictObject({ origin: id, batch: id, claimDigest: digest, bodyDigest: digest });
type Wake = z.output<typeof wakeBinding>;
type Storage = DevinHost['storage'];
type Session = Awaited<ReturnType<DevinHost['session']>>;
const receipt = wakeEvidence.extend({ claimDigest: digest, confirmation: digest });
const receiptKey = (owner: string, batch: string) => `devin-wake-outcome/${owner}/${batch}`;
const originBatch = z.object({ leadMark: z.int().positive(), agent: z.string(), modelID: z.string(), revision: digest,
  users: z.tuple([id]), assignmentID: z.null(), queued: z.literal(true).optional(), successful: z.literal(true).optional() });

type Stored = Awaited<ReturnType<Storage['get']>>;
export function originalLead(session: Session, batch: Stored, saved: Stored, active?: string) {
  const current = originBatch.parse(batch);
  const prior = checkpoint.parse(saved);
  const pin = leadFor(session, prior.messageID, current.revision);
  if (current.users[0] !== pin.origin || pin.origin.endsWith('_ocw1') || pin.mark !== current.leadMark || pin.modelID !== current.modelID
    || pin.agent !== current.agent || prior.route.modelID !== pin.modelID || prior.revision !== pin.revision || !prior.selectors
    || !prior.confirmations.includes(confirmationID(prior.owner, pin.revision, pin.modelID, pin.origin))) wakeDenied();
  if (prior.status === 'pending' && active === pin.origin && !current.successful) return { version: 1 as const, pin, status: 'active' as const };
  if (prior.status !== 'complete' || !current.successful || !prior.reply || active) wakeDenied();
  return { version: 1 as const, pin, status: 'complete' as const };
}

export async function verifyWake(storage: Storage, session: Session, wake: Wake,
  readChild: (child: string, assignment: string) => Promise<Session>) {
  const { batch, origin, claimDigest } = wake;
  const { turn, claimDigest: current, bodyDigest } = currentWake(session, batch);
  for (const prefix of ['cancelled', 'stopped']) {
    const stopped = z.array(id).optional().parse(await storage.get(`devin-${prefix}/${session.id}`));
    if (stopped?.includes(batch) || stopped?.includes(origin)) wakeDenied();
  }
  if (current !== claimDigest || turn.pin.origin !== origin || bodyDigest !== wake.bodyDigest
    || await storage.get(`devin-wake/${session.id}/${batch}`) !== claimDigest
    || await storage.get(receiptKey(session.id, batch)) !== undefined) wakeDenied();
  for (const member of turn.members) {
    const child = await readChild(member.child, member.assignmentID);
    const saved = await storage.get(`devin-worker/${member.child}`);
    checkMember(turn, member, saved, child);
  }
  if (currentWake(session, batch).claimDigest !== claimDigest) wakeDenied();
}

export async function settleLead(storage: Storage, owner: string, messageID: string, confirmation: string, wake?: Wake) {
  const prior = checkpoint.parse(await storage.get(`devin-v1/${owner}`));
  if (prior.status !== 'complete' || prior.messageID !== messageID || !prior.reply || !prior.confirmations.includes(confirmation)) wakeDenied();
  if (!wake) {
    const current = originBatch.parse(await storage.get(`devin-batch/${owner}`));
    if (current.users[0] !== messageID) wakeDenied();
    const { queued, ...binding } = current;
    await storage.set(`devin-batch/${owner}`, queued ? { ...binding, successful: true, queued } : { ...binding, successful: true });
    return;
  }
  if (!prior.calls.length || prior.reply === createHash('sha256').digest('hex')) return;
  const key = receiptKey(owner, messageID);
  if (messageID !== wake.batch || new Set(prior.calls).size !== prior.calls.length
    || await storage.get(`devin-wake/${owner}/${messageID}`) !== wake.claimDigest || await storage.get(key) !== undefined) wakeDenied();
  await storage.set(key, receipt.parse({ confirmation, claimDigest: wake.claimDigest, bodyDigest: wake.bodyDigest,
    calls: prior.calls, replyDigest: prior.reply }));
}

export async function wakeResult(storage: Storage, session: Session, origin: string, batch: string, confirmation: string, verified: boolean) {
  const result = { version: 1 as const, batch };
  const { turn, claimDigest, bodyDigest } = currentWake(session, batch, true);
  if (origin !== turn.pin.origin) wakeDenied();
  const prior = checkpoint.parse(await storage.get(`devin-v1/${session.id}`));
  if (prior.revision !== turn.pin.revision || prior.route.modelID !== turn.pin.modelID) wakeDenied();
  for (const prefix of ['cancelled', 'stopped']) {
    const ids = z.array(id).optional().parse(await storage.get(`devin-${prefix}/${session.id}`));
    if (ids?.includes(batch)) return { ...result, status: 'stopped' as const };
  }
  const saved = receipt.optional().parse(await storage.get(receiptKey(session.id, batch)));
  if (!verified || !saved || saved.confirmation !== confirmation || saved.claimDigest !== claimDigest || saved.bodyDigest !== bodyDigest
    || await storage.get(`devin-wake/${session.id}/${batch}`) !== claimDigest) return { ...result, status: 'unknown' as const };
  return { ...result, status: 'complete' as const, bodyDigest, calls: saved.calls, replyDigest: saved.replyDigest };
}
