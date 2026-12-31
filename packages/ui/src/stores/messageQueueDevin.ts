import { z } from 'zod';
import { isVSCodeRuntime } from '@/lib/desktop';
import { upstreamKeyOf } from '@/lib/locations/location';
import { normalizePath } from '@/lib/pathNormalization';
import { opencodeClient } from '@/lib/opencode/client';
import { readDevinQueueIntent } from '@/lib/opencode/devin';
import type { Session } from '@/lib/opencode/model';
import { captureSendRuntime } from '@/lib/opencode/prompt-resend';
import { captureRuntimeInstance, getRuntimeKey, isTransientRuntimeKey } from '@/lib/runtime-switch';
import { isDevinWorker, isOperatorChildSession } from '@/lib/sessionOperatorChild';
import { generateUuid } from '@/lib/uuid';
import { devinUnavailable } from '@/lib/opencode/devin-unavailable';
import { useEnterprisePolicyStore } from './useEnterprisePolicyStore';
import type { QueuedMessage, QueuedMessageInput, QueuedMessageSendConfig } from './messageQueueItem';
import type { MessageQueueTarget } from './messageQueueStore';
import { beginOperation, finishOperation, hasOperation, isPendingOperation, pendingMessage, unresolvedOperations, unresolvedQueueText, type QueueOperation } from './messageQueueJournal';
import { devinEnqueueSchema, devinReceiptSchema, requestJson, serverSessionResponseSchema, serverTakeResponseSchema, sessionPath, type ServerQueueSession } from './messageQueueServer';

const selection = z.strictObject({
    providerID: z.literal('devin'), modelID: z.string().regex(/^local-[0-9a-f]{64}$/),
    agent: z.string().min(1), variant: z.literal('default').optional(),
});
const plain = z.strictObject({
    content: z.string().max(200_000).refine(text => Boolean(text.trim()) && !text.trimStart().startsWith('/') && !/^\n|\n$/u.test(text)),
    text: z.string().optional(), sendConfig: selection,
    attachments: z.array(z.never()).max(0).optional(), context: z.array(z.never()).max(0).optional(),
});

export class DevinQueuePreflightError extends Error {
    constructor(cause: unknown) {
        super('Devin queue check failed before submission', { cause });
    }
}

function localDirectory(directory: string | null | undefined) {
    if (!directory || directory !== directory.trim() || upstreamKeyOf(directory) !== 'host') return null;
    if (/^[A-Za-z]:[\\/]/u.test(directory)) return normalizePath(directory);
    return directory.startsWith('/') && !directory.includes('\\') ? directory : null;
}

export function canQueueDevin(session: Session | null | undefined, config: QueuedMessageSendConfig) {
    return Boolean(session?.id && session.directory && !session.parentID && !session.revert && !session.time?.archived
        && !isVSCodeRuntime() && !isDevinWorker(session) && !isOperatorChildSession(session)
        && localDirectory(session.directory) && !useEnterprisePolicyStore.getState().enterpriseMode
        && config.providerID === 'devin' && config.agent && session.agent === config.agent
        && session.model?.providerID === 'devin' && session.model.id === config.modelID
        && (!session.model.variant || session.model.variant === 'default') && (!config.variant || config.variant === 'default'));
}

function currentTarget(target: MessageQueueTarget) {
    return !isTransientRuntimeKey(target.runtimeKey) && target.runtimeKey === getRuntimeKey() && Boolean(localDirectory(target.directory)) && !isVSCodeRuntime();
}

async function verify(target: MessageQueueTarget, config: z.infer<typeof selection>, assertActive: () => void) {
    if (!currentTarget(target)) throw devinUnavailable();
    const { checkDevinEffort, requireDevinRoute } = await import('@/sync/devin-send');
    const { useSelectionStore } = await import('@/sync/selection-store');
    const { sessionId, directory } = target;
    const { agent, modelID } = config;
    const check = () => {
        assertActive();
        const picks = useSelectionStore.getState();
        const pick = picks.getSessionModelPick(sessionId);
        const pendingAgent = picks.getSessionAgentPick(sessionId);
        if (!currentTarget(target) || (pendingAgent && pendingAgent !== agent)
            || (pick && (pick.providerId !== 'devin' || pick.modelId !== modelID))) throw devinUnavailable();
        checkDevinEffort(sessionId, sessionId, modelID, config.variant, agent);
    };
    check();
    const route = await requireDevinRoute(directory, { providerID: 'devin', id: modelID, variant: config.variant });
    check();
    const [session, proof] = await Promise.all([
        opencodeClient.getSession(sessionId, directory),
        readDevinQueueIntent(directory, sessionId, agent, modelID, route.revision),
    ]);
    route.assertCurrent();
    check();
    if (session?.id !== sessionId || localDirectory(session.directory) !== localDirectory(directory) || !canQueueDevin(session, config)
        || proof?.revision !== route.revision || proof.selected.modelID !== modelID || proof.selected.label !== route.label) throw devinUnavailable();
    return route;
}

type Actions = {
    update: (target: MessageQueueTarget, clientKey: string, row?: QueuedMessage) => void;
    apply: (session: ServerQueueSession, revision: number, runtimeKey: string, confirmedKey?: string) => void;
    revision: (target: MessageQueueTarget) => number;
    receiptRevision: (target: MessageQueueTarget) => number;
    rows: (target: MessageQueueTarget) => QueuedMessage[];
    recovery: (target: MessageQueueTarget, row: QueuedMessage) => void;
    refresh: (target: MessageQueueTarget) => Promise<boolean>;
};

type Submission = { clientKey: string; revision?: number; directory?: string; item?: {
    content: string; text: string; attachments: never[]; context: never[]; sendConfig: z.infer<typeof selection> & { devinRevision: string };
} };
const post = (directory: string, body: Submission) => ({
    directory, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
});
const byKey = (target: MessageQueueTarget, key: string) => `${sessionPath(target.sessionId)}/enqueues/${encodeURIComponent(key)}`;
const byId = (target: MessageQueueTarget, id: string) => `${sessionPath(target.sessionId)}/items/${encodeURIComponent(id)}`;

function matches(target: MessageQueueTarget, session: ServerQueueSession) {
    return currentTarget(target) && session.sessionId === target.sessionId && (localDirectory(session.directory) === localDirectory(target.directory) || (!session.directory && !session.items.length));
}

function sameRow(row: QueuedMessage, item: ServerQueueSession['items'][number]) {
    return row.clientKey === item.clientKey && item.content === row.content && item.text === row.text
        && item.sendConfig.providerID === 'devin' && item.sendConfig.agent === row.sendConfig?.agent
        && item.sendConfig.modelID === row.sendConfig?.modelID && item.sendConfig.devinRevision === row.sendConfig?.devinRevision
        && item.sendConfig.variant === row.sendConfig?.variant && !item.sendConfig.keepSessionAgent && !item.sendConfig.keepSessionModel
        && item.devin?.label === row.devin?.label && !item.attachments.length && !item.context?.length
        && !item.agentMention && !item.skills?.length && !item.goal && !('action' in item) && !('scheduledTask' in item);
}

type PendingAdmission = { entry: QueueOperation; accepted?: boolean };

export function createDevinQueue(actions: Actions) {
    const pending = new Map<string, PendingAdmission>();
    const finish = (target: MessageQueueTarget, key: string, accepted: boolean) => {
        const admission = pending.get(key);
        if (admission) admission.accepted = accepted;
        pending.delete(key);
        finishOperation(key);
        actions.update(target, key);
    };
    const settle = (admission: PendingAdmission, result: z.infer<typeof devinEnqueueSchema>) => {
        const { entry } = admission;
        const { session, status, itemId, revision } = result;
        if (pending.get(entry.clientKey) !== admission) return;
        if (!matches(entry, session) || actions.receiptRevision(entry) > revision || (status === 'cancelled') !== (itemId === null)) throw devinUnavailable();
        const rows = session.items.filter(item => item.clientKey === entry.clientKey || item.id === itemId);
        if (status === 'queued') {
            if (rows.length !== 1 || rows[0].id !== itemId || !sameRow(pendingMessage(entry, 'pending'), rows[0])) throw devinUnavailable();
        } else if (rows.length) throw devinUnavailable();
        actions.apply(session, revision, entry.runtimeKey, entry.clientKey);
        finish(entry, entry.clientKey, status === 'queued' || status === 'delivered');
    };

    const reconcile = async (admission: PendingAdmission) => {
        const { entry } = admission;
        const current = captureRuntimeInstance();
        if (!currentTarget(entry)) return;
        try {
            const signal = AbortSignal.timeout(10_000);
            const lookup = () => requestJson(devinReceiptSchema, byKey(entry, entry.clientKey), { directory: entry.directory, signal });
            const journaled = hasOperation(entry.clientKey);
            let result = await lookup();
            if (!current() || pending.get(entry.clientKey) !== admission || result.clientKey !== entry.clientKey) return;
            if (actions.receiptRevision(entry) > result.revision || (journaled && !hasOperation(entry.clientKey))) result = await lookup();
            if (!current() || result.clientKey !== entry.clientKey || result.status === 'missing') return;
            settle(admission, { ...result, status: result.status });
        } catch {
            if (current() && pending.get(entry.clientKey) === admission) actions.update(entry, entry.clientKey, pendingMessage(entry, 'unknown'));
        }
    };

    return {
        reset: () => pending.clear(),
        async restore(runtimeKey: string) {
            for (const saved of unresolvedOperations(runtimeKey)) {
                if (!currentTarget(saved) || pending.has(saved.clientKey)) continue;
                const entry = { ...saved, directory: localDirectory(saved.directory) ?? saved.directory };
                pending.set(entry.clientKey, { entry });
                actions.update(entry, entry.clientKey, pendingMessage(entry, 'unknown'));
            }
            await Promise.all([...pending.values()].map(reconcile));
        },
        async enqueue(target: MessageQueueTarget, message: QueuedMessageInput, signal?: AbortSignal) {
            let admission: PendingAdmission | undefined;
            let runtime: ReturnType<typeof captureSendRuntime>;
            let request: ReturnType<typeof post>;
            try {
                const input = plain.safeParse(message);
                if (!input.success || (input.data.text !== undefined && input.data.content !== input.data.text)) throw devinUnavailable();
                const { sendConfig, content } = input.data;
                runtime = captureSendRuntime(target.runtimeKey, () => signal?.throwIfAborted(), target.sessionId);
                const route = await verify(target, sendConfig, runtime.assertCanSend);
                route.assertCurrent();
                runtime.assertCanSend();
                if (unresolvedQueueText(actions.rows(target), content)) throw devinUnavailable();
                const clientKey = `queued-${generateUuid()}`;
                request = post(target.directory, {
                    directory: target.directory, clientKey,
                    item: { content, text: content, attachments: [], context: [], sendConfig: { ...sendConfig, devinRevision: route.revision } },
                });
                const operation = { ...target, ...sendConfig, clientKey, createdAt: Date.now(), text: content, label: route.label, devinRevision: route.revision };
                beginOperation(operation);
                admission = { entry: operation };
                pending.set(clientKey, admission);
                actions.update(target, clientKey, pendingMessage(operation, 'pending'));
                runtime.assertCanSend();
            } catch (error) {
                if (admission) finish(target, admission.entry.clientKey, false);
                throw new DevinQueuePreflightError(error);
            }
            const { entry } = admission;
            const { clientKey } = entry;
            try {
                const result = await requestJson(devinEnqueueSchema, `${sessionPath(target.sessionId)}/items`, request);
                if (!runtime.isCurrent()) throw devinUnavailable();
                if (hasOperation(clientKey)) settle(admission, result);
            } catch (error) {
                if (!runtime.isCurrent()) throw error;
                if (pending.get(clientKey) === admission && error instanceof Error && 'status' in error && (error.status === 400 || error.status === 409)) {
                    finish(target, clientKey, false);
                    throw error;
                }
            }
            if (pending.get(clientKey) === admission) {
                actions.update(entry, clientKey, pendingMessage(entry, 'unknown'));
                await reconcile(admission);
            }
            if (!runtime.isCurrent() || !admission.accepted) throw devinUnavailable();
        },
        async remove(target: MessageQueueTarget, row: QueuedMessage) {
            if (!currentTarget(target) || !row.devin?.canRemove) return;
            const current = captureRuntimeInstance();
            const path = row.clientKey ? byKey(target, row.clientKey) : byId(target, row.id);
            try {
                const result = await requestJson(serverSessionResponseSchema, path, { directory: target.directory, method: 'DELETE', signal: AbortSignal.timeout(15_000) });
                if (!current() || !matches(target, result.session)) return;
                actions.apply(result.session, result.revision, target.runtimeKey);
                if (row.clientKey && !result.session.items.some(item => item.clientKey === row.clientKey)) {
                    finish(target, row.clientKey, false);
                }
            } catch {
                if (current()) await actions.refresh(target);
            }
        },
        async send(target: MessageQueueTarget, row?: QueuedMessage) {
            let assertCanSend: () => void;
            let revision: number;
            let request: ReturnType<typeof post>;
            try {
                if (!currentTarget(target) || !row?.clientKey || !row.devin?.canSend || row.devin.phase !== 'queued') throw devinUnavailable();
                assertCanSend = captureSendRuntime(target.runtimeKey, undefined, target.sessionId).assertCanSend;
                revision = actions.revision(target);
                const config = row.sendConfig;
                if (!config || revision < 0) throw devinUnavailable();
                const route = await verify(target, selection.parse({ providerID: config.providerID, modelID: config.modelID, agent: config.agent, variant: config.variant }), assertCanSend);
                assertCanSend();
                if (route.revision !== config.devinRevision || route.label !== row.devin.label || revision !== actions.revision(target)) throw devinUnavailable();
                request = post(target.directory, { clientKey: row.clientKey, revision });
            } catch (error) {
                throw new DevinQueuePreflightError(error);
            }
            try {
                const result = await requestJson(serverSessionResponseSchema, `${byId(target, row.id)}/send`, request);
                assertCanSend();
                if (!matches(target, result.session) || result.revision <= revision) throw devinUnavailable();
                actions.apply(result.session, result.revision, target.runtimeKey);
            } catch (error) {
                assertCanSend();
                await actions.refresh(target);
                throw error;
            }
        },
        async edit(target: MessageQueueTarget, row: QueuedMessage, signal?: AbortSignal) {
            if (!currentTarget(target) || !row.clientKey || !row.devin?.canEdit || isPendingOperation(row) || signal?.aborted) return null;
            const current = captureRuntimeInstance();
            try {
                const result = await requestJson(serverTakeResponseSchema, `${byId(target, row.id)}/take`, post(target.directory, { clientKey: row.clientKey }));
                if (!current() || !matches(target, result.session) || result.item.id !== row.id || !sameRow(row, result.item)) throw devinUnavailable();
                actions.apply(result.session, result.revision, target.runtimeKey);
                if (signal?.aborted) throw devinUnavailable();
                return row;
            } catch (error) {
                if (!(error instanceof Error && 'status' in error && (error.status === 404 || error.status === 409))) actions.recovery(target, row);
                if (current()) await actions.refresh(target);
                throw error;
            }
        },
    };
}
