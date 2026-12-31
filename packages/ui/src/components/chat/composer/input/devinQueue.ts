import { useChatActionUnavailable } from '@/components/connection/connectionRecovery';
import { unresolvedQueueText } from '@/stores/messageQueueJournal';
import { canQueueDevin } from '@/stores/messageQueueDevin';
import { useMessageQueueStore, type QueuedMessage, type QueuedMessageSendConfig } from '@/stores/messageQueueStore';
import { useGlobalBlockingRequestsStore } from '@/sync/global-blocking-requests';
import { isDevinSession } from '../../devinSession';
import type { SubmitOptions } from './chatInputProps';
import type { useComposerSubmission } from './useComposerSubmission';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSessionGoalArmStore } from '@/stores/useSessionGoalArmStore';
import { useSelectionStore } from '@/sync/selection-store';
import { useInputStore } from '@/sync/input-store';
import { useSessionSelector } from '@/sync/sync-context';
import { useComposerTextValue, type ComposerText } from '../state/composerText';
import type { useComposerSending } from './useComposerSending';
import type { useComposerQueueState } from './useComposerQueueState';

export function captureQueueEdit(text: ComposerText, sessionId: string, scope: AbortSignal | null) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const model = useSelectionStore.getState().getSessionModelPick(sessionId);
    const agent = useSelectionStore.getState().getSessionAgentPick(sessionId);
    const subscriptions = [
        text.subscribe(cancel),
        useInputStore.subscribe((next, prev) => {
            if (next.attachedFiles !== prev.attachedFiles || next.attachmentDraftKey !== prev.attachmentDraftKey) cancel();
        }),
        useConfigStore.subscribe((next, prev) => {
            if (next.currentModelId !== prev.currentModelId || next.currentProviderId !== prev.currentProviderId
                || next.currentVariant !== prev.currentVariant || next.currentAgentName !== prev.currentAgentName) cancel();
        }),
        useSelectionStore.subscribe(next => {
            if (next.getSessionModelPick(sessionId) !== model || next.getSessionAgentPick(sessionId) !== agent) cancel();
        }),
    ];
    return {
        signal: scope ? AbortSignal.any([scope, controller.signal]) : controller.signal,
        dispose: () => subscriptions.forEach(unsubscribe => unsubscribe()),
    };
}

export function queueTextWarning(rows: readonly QueuedMessage[], text: string) {
    switch (unresolvedQueueText(rows, text)) {
        case 'unknown': return 'chat.devin.queueUnknown';
        case 'checking': return 'chat.devin.queueChecking';
        default: return null;
    }
}

type Composer = Parameters<typeof useComposerSending>[0];

type Submission = Pick<Parameters<typeof useComposerSubmission>[0], 'selection' | 'sendAvailability' | 'queueState' | 'sessionScope' | 'sessionLifecycle' | 'parallelRun'>;

export function submissionQueue(options: SubmitOptions | undefined, { selection, sendAvailability, queueState, sessionScope, sessionLifecycle, parallelRun }: Submission, hasContext: boolean) {
    const { pendingQueueItem, queuedOnly = false, queuedMessageId } = options ?? {};
    const { currentSessionId, isBtwActive, inputMode, hasPendingForm } = sessionScope;
    const { hasQueuedMessages, composerQueuedMessages, getCurrentInputSnapshot } = sendAvailability;
    const { currentProviderId, effectiveBtwSelection } = selection;
    const takesQueue = queuedOnly ? Boolean(queuedMessageId || hasQueuedMessages)
        : hasQueuedMessages && currentProviderId !== 'devin' && inputMode !== 'shell' && options?.delivery !== 'steer';
    const queuedProjection = !takesQueue ? [] : queuedMessageId ? composerQueuedMessages.filter(row => row.id === queuedMessageId) : composerQueuedMessages;
    const capturedSendConfig = queuedOnly ? pendingQueueItem?.sendConfig ?? queuedProjection[0]?.sendConfig : undefined;
    const providerIdToSend = capturedSendConfig?.providerID ?? (isBtwActive ? effectiveBtwSelection.model?.providerId : currentProviderId);
    if (queuedOnly && (providerIdToSend === 'devin' || queuedProjection.some(row => row.devin))) return null;
    if (!queuedOnly && !isBtwActive && currentSessionId && !parallelRun.parallel.isActive) {
        const target = queueState.messageQueueTarget;
        const rows = target ? useMessageQueueStore.getState().getQueueForTarget(target) : [];
        const duplicate = queueTextWarning(rows, options?.presetText ?? getCurrentInputSnapshot().message);
        if (duplicate) return { warning: duplicate } as const;
        if (providerIdToSend === 'devin' && (hasPendingForm || useGlobalBlockingRequestsStore.getState().bySession.has(currentSessionId))) {
            return { warning: 'chat.devin.queueWaiting' } as const;
        }
        if ((providerIdToSend === 'devin' || isDevinSession(currentSessionId))
            && (options?.delivery === 'steer' || sessionLifecycle.sessionPhase !== 'idle' || sessionLifecycle.autoReviewRunning)) {
            if (options?.presetText == null && !getCurrentInputSnapshot().hasContent && !sessionScope.attachedFiles.length
                && !hasContext && !useSessionGoalArmStore.getState().armed) return null;
            return { warning: 'chat.devin.noSteer' } as const;
        }
    }
    return { takesQueue, queuedProjection, capturedSendConfig, providerIdToSend };
}

export function queuePick(selection: Pick<Composer['selection'], 'currentProviderId' | 'currentModelId' | 'currentAgentName' | 'currentVariant'>): QueuedMessageSendConfig | undefined {
    const { currentProviderId, currentModelId, currentAgentName, currentVariant } = selection;
    if (currentProviderId !== 'devin' || !currentModelId || !currentAgentName) return;
    return { providerID: currentProviderId, modelID: currentModelId, agent: currentAgentName, variant: currentVariant ?? undefined };
}

export function useDevinQueueWarning({ selection, sessionScope, sessionLifecycle, queueState, inlineContext, draftText, isPageWaiting }: Pick<Composer,
    'selection' | 'sessionScope' | 'sessionLifecycle' | 'inlineContext' | 'draftText'> & { queueState: ReturnType<typeof useComposerQueueState>; isPageWaiting: boolean }) {
    const { currentSessionId, currentSessionDirectoryForSync, isBtwActive, inputMode } = sessionScope;
    const pick = queuePick(selection);
    const offline = useChatActionUnavailable();
    const busy = !isBtwActive && currentSessionId && inputMode === 'normal' && (sessionLifecycle.sessionPhase !== 'idle' || sessionLifecycle.autoReviewRunning);
    const eligible = useSessionSelector(currentSessionId, currentSessionDirectoryForSync ?? undefined,
        session => Boolean(busy && pick && canQueueDevin(session, pick)));
    return useComposerTextValue(draftText.composerText, text => {
        if (isBtwActive || !currentSessionId) return null;
        const warning = queueTextWarning(queueState.queuedMessages, text);
        if (warning) return warning;
        if (selection.currentProviderId !== 'devin' || (!text.trim() && !inlineContext.hasDrafts)) return null;
        if (isPageWaiting || (!busy && sessionScope.hasPendingForm)) return 'chat.devin.queueWaiting' as const;
        if (!busy) return null;
        if (offline) return 'connection.unavailable.reconnectToSend' as const;
        if (inlineContext.hasDrafts || sessionScope.attachedFiles.length || text.trimStart().startsWith('/')) return 'chat.devin.queuePlain' as const;
        if (!eligible) return 'chat.devin.selectionUnavailable' as const;
        return queueState.followUpBehavior === 'steer' ? 'chat.devin.noSteer' as const : null;
    });
}
