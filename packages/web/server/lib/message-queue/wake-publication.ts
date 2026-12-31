import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { pickerRPC } from '../devin/display.js';
import { directQueueSession } from '../devin/queue.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import { openDigest, readLead } from '../session-lead/metadata.js';
import type { DevinPublication, DevinTurn, LeadPin } from '../watch/devin-turn.js';

export const timeout = () => ({ signal: AbortSignal.timeout(10_000) });
const markers = z.object({ openchamber: z.object({ leadPublished: z.record(z.string(), z.unknown()) }) });

export async function readOwner(client: SessionClient, pin: LeadPin, proofs: DevinPublication[], checkQuestions: boolean) {
  const session = await client.session.get({ sessionID: pin.owner }, timeout());
  const lead = readLead(session.metadata);
  if (!directQueueSession(session) || session.id !== pin.owner || session.agent !== pin.agent || session.model?.providerID !== pin.providerID
    || session.model.id !== pin.modelID || (session.model.variant ?? 'default') !== pin.variant || session.projectID !== pin.projectID
    || session.location.directory !== pin.directory || lead?.at !== pin.mark || (checkQuestions && openDigest(lead)?.questions.length)) return false;
  if (!proofs.length) {
    return z.object({ openchamber: z.object({ leadPublished: z.record(z.string(), z.never()).optional() }) }).safeParse(session.metadata).success;
  }
  const saved = markers.parse(session.metadata).openchamber.leadPublished;
  return proofs.every(({ assistantID, callId }) => same(saved[assistantID], { kind: 'devin', callId }));
}

async function history(client: SessionClient, sessionID: string, publicationIdleID?: string) {
  const input = publicationIdleID ? { version: 1, sessionID, publicationIdleID } : { version: 1, sessionID };
  const result = await client.rpc.call({ rpcID: pickerRPC.id, method: 'leadHistory', input }, timeout());
  return pickerRPC.methods.leadHistory.output.parse(result.output);
}

export async function completedLead(client: SessionClient, sessionID: string, turns: DevinTurn[]) {
  const result = await history(client, sessionID);
  if (!result.publication) return turns.length ? undefined : result;
  const turn = turns.find(row => row.state.phase === 'published' && row.state.publication.idleID === result.publication?.idleID);
  if (turn?.state.phase === 'published' && await verifyPublication(client, turn, turn.state.publication, result)) return result;
}

export async function verifyPublication(client: SessionClient, turn: DevinTurn, proof: DevinPublication,
  checked?: Awaited<ReturnType<typeof history>>) {
  const { pin, state } = turn;
  const { owner: sessionID, origin } = pin;
  if (!('claim' in state) || state.batch !== proof.inputID || proof.mark !== pin.mark || proof.owner !== sessionID) return false;
  const batch = state.batch;
  const result = await client.rpc.call({ rpcID: pickerRPC.id, method: 'wakeOutcome', input: { version: 1, sessionID, origin, batch } }, timeout());
  const receipt = pickerRPC.methods.wakeOutcome.output.parse(result.output);
  if (receipt.status !== 'complete' || receipt.batch !== batch || receipt.bodyDigest !== state.claim.bodyDigest) return false;
  const current = checked ?? await history(client, sessionID, proof.idleID);
  const evidence = current.publication;
  return !!evidence && same(pin, { ...current.pin, origin }) && evidence.origin === origin && evidence.idleID === proof.idleID
    && evidence.inputID === batch && evidence.assistantID === proof.assistantID && evidence.calls.at(-1) === proof.callId
    && evidence.count === turn.members.length && evidence.bodyDigest === receipt.bodyDigest && same(evidence.calls, receipt.calls)
    && evidence.replyDigest === receipt.replyDigest;
}
