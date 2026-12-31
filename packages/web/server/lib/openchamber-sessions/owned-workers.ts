import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { pickerRPC, workerBinding, type ResolvedDevinWorker } from '../devin/display.js';
import { directQueueSession } from '../devin/queue.js';
import type { DevinWatchPort } from '../watch/contracts.js';
import { hasManagedReportGate, reportGate } from '../opencode/managed-report-gate.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { childOwnerOf, sessionParentId } from '../session-lineage.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import { parseNodeKey } from '../nodes/paths.js';
import { OPERATOR_CHILD_NOTE_SOURCE } from './create-session.js';
import { assertOpenCodeDirectoryTrusted, type DirectoryTrustCheck } from './opencode-client.js';
import type { SessionClient } from './opencode-client-contract.js';
import type { PermissionRule, SessionPromptInput } from '@opencode/client';
import type { ControlInput } from '../openchamber-control/contracts.js';

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/u);
const methods = pickerRPC.methods;
const plan = methods.resolveWorkers.input.omit({ version: true, ownerID: true });
const record = workerBinding.omit({ fence: true }).extend({ directory: z.string().min(1), label: z.string().min(1) });
type Assignment = z.output<typeof record>;
type Pending = ResolvedDevinWorker & { ownerID: string; agent: string; directory: string; expires: number };
export type WorkerReturn = { child: string; assignmentID: string; registered: (id: string) => void };
export type OwnedWorker = Omit<Assignment, 'sessionID' | 'messageID'> & {
  denies: PermissionRule[];
  enrollment?: { watch: () => DevinWatchPort | null; onBegin: (receipt: WorkerReturn) => void };
};
const timeout = () => ({ signal: AbortSignal.timeout(10000) });
function refuse(): never {
  throw new OpenChamberControlError('This Devin worker assignment is unavailable. Check its owner, directory, permissions and selection before resolving again.', 409);
}

type PolicyClient = { [K in 'session' | 'agent' | 'config']: Pick<SessionClient[K], 'get'> };

export async function inheritedDenies(client: PolicyClient, ownerID: string, directory: string) {
  const config = await client.config.get(undefined, timeout());
  let limit = 2;
  const managedGate = hasManagedReportGate(config);
  for (const entry of config) {
    if ('info' in entry) limit = entry.info.experimental?.subagent_depth ?? limit;
  }
  const seen = new Set<string>();
  const denies = new Map<string, PermissionRule>();
  let sessionID: string | null = ownerID;
  while (sessionID) {
    if (seen.has(sessionID) || seen.size >= limit || seen.size >= 32) refuse();
    seen.add(sessionID);
    const session = await client.session.get({ sessionID }, timeout());
    if (session.id !== sessionID || !session.agent || session.location.directory !== directory || childOwnerOf(session)?.kind === 'remote') refuse();
    const { data: agent } = await client.agent.get({ agentID: session.agent }, timeout());
    if (agent.id !== session.agent) refuse();
    const gate = managedGate ? agent.permissions.findIndex(reportGate) : -1;
    const inherited = agent.permissions.filter((_, index) => index !== gate);
    for (const rule of [...inherited, ...(session.permissions ?? [])]) {
      if (rule.effect === 'deny') denies.set(JSON.stringify([rule.action, rule.resource]), rule);
    }
    sessionID = sessionParentId(session);
  }
  return [...denies.values()];
}

const assignmentFile = (dataDir: string, id: string) => path.join(dataDir, 'devin-owned-v1', `session-${identifier.parse(id)}.json`);
export async function readOwnedAssignment(dataDir: string | null, sessionID: string) {
  if (!dataDir || !identifier.safeParse(sessionID).success) return null;
  try {
    const saved = record.parse(JSON.parse(await readFile(assignmentFile(dataDir, sessionID), 'utf8')));
    if (saved.sessionID !== sessionID) refuse();
    return saved;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    return refuse();
  }
}

const lead = z.object({ openchamber: z.object({ lead: z.object({ at: z.int().positive() }) }) });
async function enroll(client: SessionClient, enrollment: NonNullable<OwnedWorker['enrollment']>, assignment: Assignment) {
  const { ownerID, sessionID: child, messageID: assignmentID, directory, workerID, bindingID, agent, modelID, revision } = assignment;
  try {
    const watch = enrollment.watch();
    if (!watch) return;
    const owner = await client.session.get({ sessionID: ownerID }, timeout());
    const mark = lead.safeParse(owner.metadata).data?.openchamber.lead.at;
    if (!mark || owner.model?.providerID !== 'devin' || !directQueueSession(owner)) return;
    const input = methods.leadPin.input.parse({ version: 1, sessionID: ownerID });
    const response = await client.rpc.call({ rpcID: pickerRPC.id, method: 'leadPin', input }, timeout());
    const { status, pin } = methods.leadPin.output.parse(response.output);
    if (status !== 'active' || owner.id !== ownerID || pin.owner !== ownerID || pin.mark !== mark || pin.projectID !== owner.projectID
      || pin.directory !== directory || owner.location.directory !== directory || pin.agent !== owner.agent || pin.modelID !== owner.model.id
      || pin.variant !== (owner.model.variant ?? 'default') || pin.revision !== revision || enrollment.watch() !== watch) refuse();
    if (watch.beginMember(pin, { child, assignmentID, workerID, bindingID, agent, modelID, revision }) !== 'applied') refuse();
    enrollment.onBegin({ child, assignmentID, registered: id => watch.registered(ownerID, pin.origin, assignmentID, id) });
  } catch { refuse(); }
}

export function createOwnedWorkers(dataDir: string | null, clientFor: (directory: string) => SessionClient, trusted: DirectoryTrustCheck | null | undefined) {
  const pending = new Map<string, Pending>();
  const sending = new Set<string>();
  const read = (sessionID: string) => readOwnedAssignment(dataDir, sessionID);
  async function persist(saved: Assignment) {
    const target = assignmentFile(dataDir ?? refuse(), saved.sessionID);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
  }
  async function resolve(ownerID: string | undefined, directory: string | null, value: ControlInput['workerPlan']) {
    const parsed = plan.safeParse(value);
    if (!parsed.success) throw new OpenChamberControlError('Provide workerPlan with inherited and a list of workers with id, role and agent.', 400);
    if (!dataDir || !ownerID || !directory || parseNodeKey(directory) || isSpaceDirectory(directory)) refuse();
    await assertOpenCodeDirectoryTrusted(directory, trusted);
    const client = clientFor(directory);
    const { workers } = parsed.data;
    const agents = new Map(workers.map(row => [row.id, row.agent]));
    if (agents.size !== workers.length) refuse();
    await inheritedDenies(client, ownerID, directory);
    const available = (await client.agent.list(undefined, timeout())).data;
    if (workers.some(row => !available.some(agent => agent.id === row.agent && agent.mode !== 'subagent'))) refuse();
    const input = methods.resolveWorkers.input.parse({ ...parsed.data, version: 1, ownerID });
    const response = await client.rpc.call({ rpcID: pickerRPC.id, method: 'resolveWorkers', input: z.json().parse(input) }, timeout());
    const result = methods.resolveWorkers.output.parse(response.output);
    if (!result.ok) return result;
    if (result.workers.length !== workers.length || result.workers.some((row, index) => row.id !== workers[index]?.id)) refuse();
    const now = Date.now();
    for (const [ref, item] of pending) if (item.expires <= now) pending.delete(ref);
    if (pending.size + workers.length > 2000) refuse();
    return { ok: true, workers: result.workers.map(row => {
      const agent = agents.get(row.id) ?? refuse();
      const workerRef = randomUUID();
      pending.set(workerRef, { ...row, ownerID, directory, agent, expires: now + 900000 });
      return { workerRef, id: row.id, agent, model: `devin/${row.modelID}`, label: row.label };
    }) };
  }
  async function claim(workerRef: ControlInput['workerRef'], caller: string | null, directory: string | null) {
    const key = z.uuid().safeParse(workerRef).data ?? refuse();
    const item = pending.get(key);
    if (!item || item.ownerID !== caller || item.directory !== directory || item.expires <= Date.now()) refuse();
    pending.delete(key);
    const { id, ownerID, agent, modelID, label, revision, bindingID } = item;
    await assertOpenCodeDirectoryTrusted(directory, trusted);
    const denies = await inheritedDenies(clientFor(directory), ownerID, directory);
    return { version: 1 as const, workerID: id, ownerID, directory, agent, modelID, label, revision, bindingID, denies };
  }
  async function existing(sessionID: string, caller: string | null, directory: string, fork: boolean) {
    const saved = await read(sessionID);
    if (!saved) return null;
    if (fork || saved.ownerID !== caller || saved.directory !== directory) refuse();
    const denies = await inheritedDenies(clientFor(directory), caller, directory);
    return { ...saved, denies };
  }
  async function prompt(client: SessionClient, worker: OwnedWorker, promptInput: SessionPromptInput) {
    const { sessionID } = promptInput;
    if (sending.has(sessionID)) refuse();
    sending.add(sessionID);
    try {
      const { denies, directory, label, enrollment, ...selection } = worker;
      const child = await client.session.get({ sessionID }, timeout());
      const owner = childOwnerOf(child);
      if (child.id !== sessionID || owner?.kind !== 'local' || owner.sessionId !== worker.ownerID || child.location.directory !== directory
        || child.agent !== worker.agent || child.model?.providerID !== 'devin' || child.model.id !== worker.modelID) refuse();
      const rules = child.permissions ?? [];
      const lastGrant = rules.findLastIndex(rule => rule.effect !== 'deny');
      const restrictions = rules.slice(lastGrant + 1);
      if (denies.some(rule => !restrictions.some(other => other.action === rule.action && other.resource === rule.resource))) refuse();
      const inbox = await client.session.inbox.list({ sessionID }, timeout());
      const pendingWork = inbox.some(item => item.type !== 'synthetic' || item.payload.metadata?.source !== OPERATOR_CHILD_NOTE_SOURCE
        || item.payload.metadata.parentSessionID !== worker.ownerID);
      if (pendingWork || Object.hasOwn(await client.session.active(timeout()), sessionID)) {
        throw new OpenChamberControlError('Wait until this worker is idle before sending another assignment.', 409);
      }
      const messageID = `msg_${randomUUID().replaceAll('-', '')}`;
      const input = workerBinding.omit({ fence: true }).parse({ ...selection, sessionID, messageID });
      const assignment = record.parse({ ...input, directory, label });
      if (enrollment) await enroll(client, enrollment, assignment);
      const answer = await client.rpc.call({ rpcID: pickerRPC.id, method: 'bindWorker', input }, timeout());
      methods.bindWorker.output.parse(answer.output);
      await verifyBound(client, worker, sessionID);
      await persist(assignment);
      const sent = await client.session.prompt({ ...promptInput, id: messageID });
      if (sent.id !== messageID) throw new OpenChamberControlError('Worker admission is uncertain. Check the session before sending more work.', 502);
      return sent;
    } finally { sending.delete(sessionID); }
  }
  async function evidence(sessionID: string, ownerID: string | undefined, directory: string) {
    if (!ownerID) return {};
    const assignment = await read(sessionID).catch(() => undefined);
    if (assignment === undefined) return { workerSelection: { unavailable: true, confirmed: null } };
    if (!assignment || assignment.ownerID !== ownerID || assignment.directory !== directory) return {};
    const { modelID, label, messageID } = assignment;
    const requested = { modelID, label };
    try {
      await assertOpenCodeDirectoryTrusted(directory, trusted);
      const input = { version: 1, sessionID, messageID };
      const response = await clientFor(directory).rpc.call({ rpcID: pickerRPC.id, method: 'confirmed', input }, timeout());
      const { confirmed } = methods.confirmed.output.parse(response.output);
      if (confirmed && (confirmed.modelID !== modelID || confirmed.label !== label)) refuse();
      return { workerSelection: { assignmentId: messageID, requested, confirmed } };
    } catch { return { workerSelection: { assignmentId: messageID, requested, confirmed: null, unavailable: true } }; }
  }
  async function verifyBound(client: SessionClient, worker: OwnedWorker, sessionID: string) {
    const { output } = await client.rpc.call({ rpcID: pickerRPC.id, method: 'selected', input: { version: 1, sessionID } }, timeout());
    const { revision, selected } = methods.selected.output.parse(output);
    if (worker.revision !== revision || worker.modelID !== selected.modelID || worker.label !== selected.label) refuse();
  }
  return { resolve, claim, existing, prompt, evidence };
}
