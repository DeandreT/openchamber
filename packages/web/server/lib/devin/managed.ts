import { assertOrdinarySquad, assertSquadExecution } from '../pools/execution-policy.js';
import { directQueueSession } from './queue.js';
import { currentWake, wakeDenied } from './watch.js';
import { devinBodyDigest } from '../watch/devin-turn.js';
export { checkQueuePrompt } from './queue.js';
export { checkLeadQueue, watchHeader, watchRequest, verifyWatchRequest, checkMember, wakeDenied } from './watch.js';
export { originalLead } from './wake-receipt.js';

type Model = { providerID: string; id: string; variant?: string };
type Submission = { version: number; sessionID: string; messageID: string; modelID: string; agent: string; revision: string; assignmentID: string | null };
type Worker = { sessionID: string; messageID: string; modelID: string; agent: string; revision: string; ownerID: string; poolID: string | null; fence?: string; bindingID: string };
type Link = { lead?: { at: number }; kind?: string; devinWorker?: boolean; parentID?: string; poolId?: string; poolFence?: string; poolModel?: string; poolAgent?: string; parentKind?: string };
type Session = { id: string; fork?: { sessionID: string }; model?: Model; agent?: string; revert?: object; metadata?: { openchamber?: Link } };
type Metadata = { openchamberDevinQueue?: boolean; openchamberDevin?: Submission; openchamberDevinWake?: Pick<Submission, 'sessionID' | 'messageID' | 'modelID' | 'agent'>; source?: string; poolId?: string; poolFence?: string };
type Item = { id: string; type: 'user' | 'synthetic'; metadata?: Metadata };
type Loaded = { session: Session; model: { ref: Model }; agent: { id: string }; messages: { type: string; id: string; metadata?: Metadata; text?: string; description?: string }[] };

function changed(): never { throw new Error('The submitted model or assignment changed. Send the message again.'); }

export function sealPrompt(session: Session, messageID: string, metadata: { openchamberDevin?: object } | undefined, verified: Submission | undefined) {
  if (session.model?.providerID !== 'devin') {
    if (metadata?.openchamberDevin !== undefined || verified || session.metadata?.openchamber?.devinWorker) changed();
    return metadata;
  }
  if (session.revert || !verified || verified.sessionID !== session.id || verified.agent !== session.agent || verified.messageID !== messageID
    || verified.modelID !== session.model.id || (session.model.variant ?? 'default') !== 'default') changed();
  return { ...metadata, openchamberDevin: verified };
}

function sameRoute(a: Model | undefined, b: Model) {
  return a?.providerID === b.providerID && a.id === b.id && (a.variant ?? 'default') === (b.variant ?? 'default');
}

export function checkBatch(loaded: Loaded, live: Session, items: Item[], worker: Worker | undefined, policy = assertSquadExecution,
  claim?: { poolId: string; model: string; agent: string }, ordinaryPolicy = assertOrdinarySquad) {
  const ref = loaded.model.ref;
  const agent = loaded.agent.id;
  const sessionID = loaded.session.id;
  const link = live.metadata?.openchamber;
  const devin = ref.providerID === 'devin';
  const original = loaded.session.metadata?.openchamber;
  if (original?.poolModel && (!link || original.poolModel !== link.poolModel || original.poolId !== link.poolId || original.poolFence !== link.poolFence)) changed();
  const squad = link?.poolId && link.poolFence && link.parentKind !== 'run' && (link.poolModel || worker);
  if (link?.poolModel && link.parentKind !== 'run' && !claim) changed();
  if (claim !== undefined && (!claim || !squad || !link || claim.poolId !== link.poolId || claim.model !== link.poolModel || claim.agent !== link.poolAgent || claim.agent !== agent)) changed();
  if (original?.kind === 'workflow-agent' && original.parentKind !== 'run' && original.poolId?.startsWith('pool_') &&
    (link?.kind !== original.kind || link.poolId !== original.poolId || link.parentKind !== original.parentKind || link.poolFence !== original.poolFence)) changed();
  if (!worker && !link?.poolModel && link?.kind === 'workflow-agent' && link.parentKind !== 'run' && link.poolId?.startsWith('pool_')) {
    const source = live.fork?.sessionID;
    const ordinaryFork = !devin && source && source !== sessionID && live.id === sessionID &&
      loaded.session.fork?.sessionID === source && original?.poolId === link.poolId;
    if (!ordinaryFork) ordinaryPolicy({ poolId: link.poolId, sessionID });
  }
  if (worker !== undefined || link?.devinWorker || loaded.session.metadata?.openchamber?.devinWorker) {
    if (!worker || !devin || !link?.devinWorker || worker.sessionID !== sessionID || worker.agent !== agent || worker.modelID !== ref.id
      || worker.ownerID !== link.parentID || worker.fence !== link.poolFence || worker.poolID !== (link.poolId ?? null)
      || loaded.messages.findLast(message => message.type === 'user')?.id !== worker.messageID) changed();
  }
  const users = items.filter(item => item.type === 'user');
  const submitted = users[0]?.metadata?.openchamberDevin;
  const queued = items.some(item => item.metadata?.openchamberDevinQueue === true);
  if (queued && (!devin || worker || items.length !== 1 || !submitted || !directQueueSession(live) || !directQueueSession(loaded.session))) changed();
  if (!devin && items.some(item => item.metadata?.openchamberDevin !== undefined || item.metadata?.openchamberDevinWake !== undefined)) changed();
  if (!devin && !squad) return;
  if (live.id !== sessionID || live.agent !== agent || loaded.session.agent !== agent || !sameRoute(live.model, ref) || !sameRoute(loaded.session.model, ref)) changed();
  if (squad && link.poolId && link.poolFence) {
    const model = `${ref.providerID}/${ref.id}${ref.variant && ref.variant !== 'default' ? `#${ref.variant}` : ''}`;
    if (link.poolAgent && link.poolAgent !== agent) changed();
    for (const item of items) {
      if (item.type === 'user' && item.id !== `msg_${link.poolFence.replaceAll('-', '')}`) changed();
      if (item.type === 'synthetic' && (item.metadata?.source !== 'openchamber-pool' || item.metadata.poolId !== link.poolId || item.metadata.poolFence !== link.poolFence)) changed();
    }
    policy({ sessionID, agent, model, poolId: link.poolId, poolFence: link.poolFence,
      messageID: worker?.messageID, bindingID: worker?.bindingID, revision: worker?.revision });
  }
  if (!devin) return;
  if ((ref.variant ?? 'default') !== 'default' || !items.length) changed();
  const lastUser = loaded.messages.findLast(message => message.type === 'user')?.metadata?.openchamberDevin;
  const revision = worker?.revision ?? submitted?.revision ?? lastUser?.revision;
  if (!revision) changed();
  for (const item of items) {
    if (item.type !== 'synthetic') continue;
    const wake = item.metadata?.openchamberDevinWake;
    if (!wake || wake.sessionID !== sessionID || wake.messageID !== item.id || wake.agent !== agent || wake.modelID !== ref.id) changed();
    if (worker && !worker.poolID && (item.metadata?.source !== 'openchamber-operator-child' || !users.length)) changed();
  }
  const assignmentID = worker?.messageID ?? null;
  for (const item of users) {
    const stamp = item.metadata?.openchamberDevin;
    if (!stamp || stamp.version !== 1 || stamp.sessionID !== sessionID || stamp.messageID !== item.id || stamp.agent !== agent
      || stamp.modelID !== ref.id || stamp.revision !== revision || stamp.assignmentID !== assignmentID || (worker && worker.messageID !== item.id)) changed();
  }
  const ids = items.map(item => item.id);
  const actual = loaded.messages.filter(message => message.type === 'user' || message.type === 'synthetic').slice(-ids.length);
  if (new Set(ids).size !== ids.length || actual.length !== ids.length || actual.some((row, i) => row.id !== ids[i] || row.type !== items[i]?.type)) changed();
  const binding = { agent, modelID: ref.id, revision, users: ids, assignmentID };
  if (ids.some(id => id.endsWith('_ocw1'))) {
    const item = actual[0];
    if (!item || item.type !== 'synthetic' || ids.length !== 1 || queued || worker || !lastUser) wakeDenied();
    const { turn, claimDigest, bodyDigest } = currentWake(live, item.id);
    const { origin, revision: expected } = turn.pin;
    if (loaded.messages.findLast(row => row.type === 'user')?.id !== origin || lastUser.messageID !== origin || lastUser.sessionID !== live.id || lastUser.assignmentID !== null
      || lastUser.modelID !== ref.id || lastUser.agent !== agent || revision !== expected) wakeDenied();
    const { openchamberDevinWake: stamp, ...metadata } = item.metadata ?? {};
    if (stamp?.messageID !== item.id || devinBodyDigest({ sessionID, id: item.id, text: item.text, description: item.description,
      metadata, delivery: 'steer', resume: true }) !== bodyDigest) wakeDenied();
    return { ...binding, wake: { origin, batch: item.id, claimDigest, bodyDigest } };
  }
  const direct = link?.lead?.at && !worker && ids.length === 1 && submitted && directQueueSession(live)
    ? { ...binding, leadMark: link.lead.at } : binding;
  return queued ? { ...direct, queued } : direct;
}
