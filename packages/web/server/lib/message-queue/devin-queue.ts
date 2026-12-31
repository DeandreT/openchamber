import { createHash, randomUUID } from 'node:crypto';
import { isMessageNotFoundError, OpenCode } from '@opencode/client';
import { z } from 'zod';
import { devinModelID, pickerRPC } from '../devin/display.js';
import { directQueueSession } from '../devin/queue.js';
import { readLead } from '../session-lead/metadata.js';
import { toPathKey } from '../openchamber-sessions/project-paths.js';
import { refuseNodeDirectory } from '../nodes/paths.js';
import { observeAdmission } from './admission-response.js';
import type { MessageQueueOptions, QueuedItem, QueueSubmission } from './runtime.js';

export function nativeQueueDirectory(directory: string, platform = process.platform) {
  if (platform !== 'win32' || !/^[A-Za-z]:[\\/]/u.test(directory)) return directory;
  const key = toPathKey(directory);
  return `${key.slice(0, 1).toUpperCase()}:\\${key.slice(3).replaceAll('/', '\\')}`;
}

export const sameQueueDirectory = (left: string | undefined, right: string | undefined) =>
  !!left && !!right && nativeQueueDirectory(left) === nativeQueueDirectory(right);

export interface QueueHost {
  external: boolean;
  ready: boolean;
  restarting: boolean;
  wrapperType: string | null | undefined;
  isolated: boolean;
}

export async function trustedQueueDirectory(directory: string, host: () => QueueHost, isTrusted: (path: string) => Promise<boolean>) {
  const eligible = ({ external, ready, restarting, wrapperType, isolated }: QueueHost) =>
    !external && ready && !restarting && wrapperType === 'bundled-server' && !isolated;
  return !refuseNodeDirectory(directory) && eligible(host()) && await isTrusted(directory) && eligible(host());
}

export interface DevinQueuePolicy {
  trusted(directory: string): Promise<boolean>;
  generation?(): object | undefined;
  blocked(sessionId: string, item: Pinned, mark: number | undefined, unchanged: (digest: string) => boolean): Promise<boolean>;
}

const config = z.strictObject({
  providerID: z.literal('devin'), modelID: devinModelID, agent: z.string().min(1),
  variant: z.literal('default').optional(), devinRevision: z.string().regex(/^[a-f0-9]{64}$/u),
});
const text = z.string().max(200_000).refine(value => value.trim() && !value.trimStart().startsWith('/'));
const plain = z.strictObject({
  content: text, text: text.optional(), sendConfig: config,
  attachments: z.tuple([]).optional(), context: z.tuple([]).optional(), skills: z.tuple([]).optional(),
}).refine(item => (item.text ?? item.content) === item.content && !/^\n|\n$/u.test(item.content));
const leadMark = z.int().positive().optional();
const state = z.discriminatedUnion('phase', [
  z.object({ leadMark, phase: z.literal('queued'), holdReason: z.enum(['stopped', 'selection-changed', 'admission-refused', 'waiting-publication', 'disconnected']).optional() }),
  z.object({ leadMark, phase: z.literal('claimed'), holdReason: z.enum(['checking-admission', 'outcome-unknown']) }),
]);
export const savedPin = z.strictObject({
  sessionID: z.string(), directory: z.string(), projectID: z.string().min(1), label: z.string().min(1),
  messageID: z.string().regex(/^msg_[a-f0-9]{32}$/u), fingerprint: z.string(), state, refusedID: z.string().optional(),
});
export type Pin = z.output<typeof savedPin>;
export type Pinned = QueuedItem & { pin: Pin };
export const isPinned = (item: QueuedItem): item is Pinned => item.pin !== undefined;
export const isDevin = (item: QueuedItem) => isPinned(item) || item.sendConfig.providerID === 'devin';
export const claimed = (item: QueuedItem) => item.pin?.state.phase === 'claimed';
export const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const invalid = () => conflict('The queued Devin selection is unavailable. Check the session and model.');

export function publicPin(item: QueuedItem, canSend: boolean) {
  const pin = item.pin;
  const current = pin?.state ?? { phase: 'queued', holdReason: 'unsupported' } as const;
  const editable = current.phase === 'queued';
  return { phase: current.phase, holdReason: current.holdReason, label: pin?.label ?? 'Devin', canEdit: editable, canRemove: editable,
    canSend: canSend && editable && !!pin && current.holdReason !== 'waiting-publication' };
}

export function devinInput(raw: QueueSubmission, directory: string, sessionID: string, clientKey?: string) {
  const input = plain.safeParse(raw);
  if (!input.success || !clientKey) throw new TypeError('Devin requires a verified submission with plain text and a client key.');
  const { content, sendConfig } = input.data;
  const fingerprint = createHash('sha256').update(JSON.stringify([sessionID, directory, clientKey, content, sendConfig])).digest('hex');
  return { fingerprint, sendConfig };
}

function verify(item: Pinned, sessionID: string, directory: string) {
  const { pin, id: _id, createdAt: _createdAt, clientKey, ...input } = item;
  const parsed = devinInput(input, pin.directory, sessionID, clientKey);
  if (pin.sessionID !== sessionID || !sameQueueDirectory(pin.directory, directory) || parsed.fingerprint !== pin.fingerprint) throw invalid();
  const { modelID, agent, devinRevision: revision } = parsed.sendConfig;
  return { version: 1 as const, sessionID, agent, modelID, revision, messageID: pin.messageID };
}

type Intent = ReturnType<typeof devinInput>;
const timeout = () => ({ signal: AbortSignal.timeout(10_000) });
const methods = pickerRPC.methods;
const user = z.object({ text: z.string(), metadata: z.object({
  openchamberDevinQueue: z.literal(true), openchamberDevin: z.object({
    version: z.literal(1), sessionID: z.string(), messageID: z.string(), modelID: z.string(),
    revision: z.string(), agent: z.string(), assignmentID: z.null(),
  }),
}) });

export function createDevinQueue({ devin, buildOpenCodeUrl, getOpenCodeAuthHeaders, fetchImpl = fetch }: MessageQueueOptions) {
  const read = async (sessionID: string, directory: string, agent: string, modelID: string) => {
    if (!devin || !await devin.trusted(directory)) throw invalid();
    const admission = observeAdmission(fetchImpl, sessionID);
    const sdk = OpenCode.make({
      baseUrl: String(buildOpenCodeUrl('/', '')).replace(/\/$/u, ''),
      headers: { ...getOpenCodeAuthHeaders(), 'x-opencode-directory': encodeURIComponent(directory) },
      fetch: admission.request,
    });
    const session = await sdk.session.get({ sessionID }, timeout());
    if (session.id !== sessionID || !session.projectID || !sameQueueDirectory(session.location.directory, directory) || session.agent !== agent
      || session.model?.providerID !== 'devin' || session.model.id !== modelID || (session.model.variant ?? 'default') !== 'default'
      || !directQueueSession(session)) throw invalid();
    return { sdk, admission, projectID: session.projectID, mark: readLead(session.metadata)?.at };
  };
  const capture = async (sessionID: string, directory: string, intent: Intent): Promise<Pin> => {
    const { modelID, agent, devinRevision: revision } = intent.sendConfig;
    const { sdk, projectID, mark } = await read(sessionID, directory, agent, modelID);
    const input = { version: 1, sessionID, modelID, agent, revision };
    const response = await sdk.rpc.call({ rpcID: pickerRPC.id, method: 'queueIntent', input }, timeout());
    const result = methods.queueIntent.output.parse(response.output);
    if (result.selected.modelID !== modelID || result.revision !== revision) throw invalid();
    return { sessionID, directory, projectID, label: result.selected.label, fingerprint: intent.fingerprint,
      messageID: `msg_${randomUUID().replaceAll('-', '')}`, state: { phase: 'queued', leadMark: leadMark.parse(mark) } };
  };
  const prepare = async (sessionID: string, directory: string, item: Pinned): Promise<'busy' | 'disconnected' | 'waiting-publication' | 'admission-refused' | { blocked(): Promise<boolean>; send(): Promise<boolean> }> => {
    const stamp = verify(item, sessionID, directory);
    const generation = devin?.generation?.();
    const { sdk, projectID, admission, mark } = await read(sessionID, directory, stamp.agent, stamp.modelID);
    if (projectID !== item.pin.projectID) throw invalid();
    let historyDigest: string | undefined;
    const unchanged = (digest: string) => {
      historyDigest ??= digest;
      return historyDigest === digest;
    };
    const blocked = async () => !devin || await devin.blocked(sessionID, item, mark, unchanged) || generation !== devin.generation?.();
    if (await blocked().catch(() => true)) return 'waiting-publication';
    try {
      if ((await sdk.session.inbox.list({ sessionID }, timeout())).length || Object.hasOwn(await sdk.session.active(timeout()), sessionID)) return 'busy';
    } catch {
      return 'disconnected';
    }
    const checked = await sdk.rpc.call({ rpcID: pickerRPC.id, method: 'selected', input: { version: 1, sessionID } }, timeout()).catch(() => null);
    if (!checked) return 'admission-refused';
    const result = methods.selected.output.parse(checked.output);
    if (result.revision !== stamp.revision || result.selected.modelID !== stamp.modelID || result.selected.label !== item.pin.label) throw invalid();
    return {
      blocked: async () => !devin || !await devin.trusted(directory) || await blocked(),
      send: () => sdk.session.prompt({ sessionID, id: stamp.messageID, delivery: 'queue', text: item.text,
        metadata: { openchamberDevinQueue: true, openchamberDevin: stamp } }, timeout()).then(() => false, admission.refused),
    };
  };
  const reconcile = async (sessionID: string, directory: string, item: Pinned): Promise<'checking-admission' | 'outcome-unknown' | 'stopped' | 'admission-refused' | 'delivered'> => {
    const stamp = verify(item, sessionID, directory);
    const { sdk, projectID, admission } = await read(sessionID, directory, stamp.agent, stamp.modelID);
    if (projectID !== item.pin.projectID) throw invalid();
    const messageID = stamp.messageID;
    const pending = (await sdk.session.inbox.list({ sessionID }, timeout())).find(row => row.id === messageID);
    const record = pending ?? await sdk.session.message.get({ sessionID, messageID }, timeout()).catch(error => {
      if (admission.missing(messageID) && isMessageNotFoundError(error) && error.sessionID === sessionID && error.messageID === messageID && z.string().safeParse(error.message).success) return null;
      throw invalid();
    });
    if (!record) {
      if (item.pin.refusedID === messageID) return 'admission-refused';
      const response = await sdk.rpc.call({ rpcID: pickerRPC.id, method: 'queueOutcome', input: stamp }, timeout());
      const result = methods.queueOutcome.output.parse(response.output);
      return result.messageID === messageID && result.status === 'stopped' ? 'stopped' : 'outcome-unknown';
    }
    if (record.id !== messageID || record.type !== 'user' || (pending && pending.sessionID !== sessionID)) throw invalid();
    const payload = user.parse('payload' in record ? record.payload : record);
    const actual = payload.metadata.openchamberDevin;
    if (payload.text !== item.text || actual.agent !== stamp.agent || actual.messageID !== messageID || actual.sessionID !== sessionID
      || actual.revision !== stamp.revision || actual.modelID !== stamp.modelID) throw invalid();
    if (pending) return 'checking-admission';
    const response = await sdk.rpc.call({ rpcID: pickerRPC.id, method: 'queueOutcome', input: stamp }, timeout());
    const result = methods.queueOutcome.output.parse(response.output);
    if (result.messageID !== messageID || result.status === 'unknown') return 'outcome-unknown';
    return result.status === 'stopped' ? 'stopped' : 'delivered';
  };
  return { capture, prepare, reconcile };
}
