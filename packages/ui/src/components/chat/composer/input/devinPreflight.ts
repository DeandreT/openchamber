import { getKnownSession } from '@/sync/known-session';
import { isDevinSession } from '../../devinSession';
import { attachmentsCitedIn } from '@/lib/attachmentIdentity';
import type { useI18n } from '@/lib/i18n';
import { devinBlocksAttachments } from '@/lib/opencode/devin-attachments';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { useSessionGoalArmStore } from '@/stores/useSessionGoalArmStore';
import type { ParallelComposerState } from '../parallel/useParallelComposer';
import type { useComposerMentionAttachments } from './useComposerMentionAttachments';

type Translate = ReturnType<typeof useI18n>['t'];
type Parts = readonly { attachments?: readonly Pick<AttachedFile, 'filename'>[] }[];

export function compactBlocked(sessionId: string, provider?: string | null) {
    const model = getKnownSession(sessionId)?.model;
    return !model?.providerID || provider === 'devin' || isDevinSession(sessionId);
}

export function parallelDevin(state: ParallelComposerState | null) {
    return state?.variants.flatMap(variant => variant.models).find(model => model.providerID === 'devin')
        ?? (state?.fuse?.providerID === 'devin' ? state.fuse : undefined);
}

export function parallelFiles(state: ParallelComposerState, text: string, files: AttachedFile[]) {
    return attachmentsCitedIn(state.variants.map((variant, index) => index === state.active ? text : variant.text).join('\n'), files);
}

export function devinFileWarning(t: Translate, name: string | undefined, files: Parts[number]['attachments']) {
    if (!devinBlocksAttachments('devin', files)) return null;
    return t('chat.devin.attachmentBlocked', { file: files?.[0]?.filename || t('chat.devin.fileFallback'), model: name || 'Devin' });
}

export function devinDraftWarning(t: Translate, input: {
    provider?: string | null;
    name?: string;
    sessionId?: string | null;
    text: string;
    files: (text: string) => AttachedFile[];
    mention?: ReturnType<typeof useComposerMentionAttachments>['firstFileMention'];
    parts?: Parts;
    queued?: boolean;
    goal?: boolean;
}) {
    if (input.provider !== 'devin') return null;
    const files = input.files(input.text);
    const part = input.parts?.find(entry => entry.attachments?.length);
    const mention = input.mention?.(input.text);
    const warning = devinFileWarning(t, input.name, files.length ? files : part?.attachments ?? (mention ? [mention] : []));
    if (warning) return warning;
    if (input.goal || (!input.queued && useSessionGoalArmStore.getState().armed)) return t('chat.devin.goalBlocked');
    if (input.sessionId && useGlobalSessionsStore.getState().entityById.get(input.sessionId)?.revert) return t('chat.devin.revertBlocked');
    return null;
}
