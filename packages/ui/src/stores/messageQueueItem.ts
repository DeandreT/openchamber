import { z } from 'zod';
import { ascendingId } from '@/lib/opencode/ids';
import { requireTextOnlyDevin } from '@/lib/opencode/devin-attachments';
import type { ContextPartMetadata } from '@/lib/messages/contextParts';
import { toAttachedFile } from './messageQueueAttachments';
import { copyQueuedMentions, type QueuedMentions } from './messageQueueMentions';
import { serverSendConfigSchema, type ScheduledQueueTask, type ServerQueueItem } from './messageQueueServer';
import type { AttachedFile } from './types/sessionTypes';

export type QueuedMessageSendConfig = z.infer<typeof serverSendConfigSchema>;

export interface QueuedMessageGoal {
    objective?: string;
    tokenBudget: number | null;
}

export type QueuedContextPart =
    | { kind: 'context'; text: string; metadata: ContextPartMetadata; instructions?: string }
    | { kind: 'instruction'; text: string }
    | { kind: 'synthetic'; text: string; id?: string };

export interface QueuedMessage extends QueuedMentions {
    recoveryOnly?: true;
    draftMentions?: string[];
    clientKey?: string;
    devin?: Omit<NonNullable<ServerQueueItem['devin']>, 'phase'> & {
        phase: 'queued' | 'claimed' | 'pending' | 'unknown';
        canReorder: boolean;
    };
    id: string;
    content: string;
    text: string;
    attachments?: AttachedFile[];
    context?: QueuedContextPart[];
    contextPreview?: string;
    createdAt: number;
    sendConfig?: QueuedMessageSendConfig;
    goal?: QueuedMessageGoal;
    scheduledTask?: ScheduledQueueTask;
    action?: 'compact';
    actionId?: string;
    actionSelection?: 'captured';
}

export interface QueuedMessageInput extends QueuedMentions {
    content: string;
    text?: string;
    attachments?: AttachedFile[];
    context?: QueuedContextPart[];
    sendConfig?: QueuedMessageSendConfig;
    goal?: QueuedMessageGoal;
    action?: 'compact';
    actionSelection?: 'captured';
}

export const createQueuedMessage = (message: QueuedMessageInput): QueuedMessage => {
    requireTextOnlyDevin(message.sendConfig?.providerID, message.attachments);
    const queuedMessage: QueuedMessage = {
        id: `queued-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
        content: message.content,
        text: message.text ?? message.content,
        createdAt: Date.now(),
        sendConfig: message.sendConfig,
    };
    copyQueuedMentions(message, queuedMessage);
    if (message.attachments?.length) queuedMessage.attachments = message.attachments;
    if (message.context?.length) queuedMessage.context = message.context;
    if (message.goal) queuedMessage.goal = message.goal;
    if (message.action) {
        queuedMessage.action = message.action;
        queuedMessage.actionId = ascendingId('msg');
    }
    if (message.actionSelection) queuedMessage.actionSelection = message.actionSelection;
    return queuedMessage;
};

export const toQueuedMessage = (item: ServerQueueItem): QueuedMessage => {
    const message: QueuedMessage = {
        id: item.id,
        content: item.content,
        text: item.text,
        createdAt: item.createdAt,
    };
    const selection = serverSendConfigSchema.safeParse(item.sendConfig);
    if (selection.success) message.sendConfig = selection.data;
    if (item.clientKey) message.clientKey = item.clientKey;
    if (item.devin || item.sendConfig.providerID === 'devin') {
        const proof = item.devin;
        const pinned = item.clientKey && item.sendConfig.providerID === 'devin' && item.sendConfig.devinRevision && item.sendConfig.agent;
        const locked = proof?.phase === 'claimed' || proof?.holdReason === 'checking-admission' || proof?.holdReason === 'outcome-unknown';
        message.devin = pinned && proof && !locked ? {
            ...proof, canReorder: true,
            canSend: proof.canSend && proof.holdReason !== 'waiting-publication' && proof.holdReason !== 'unsupported' && proof.holdReason !== 'disconnected',
        } : {
            label: proof?.label ?? item.sendConfig.modelID ?? '', phase: proof?.phase ?? 'queued',
            holdReason: proof?.holdReason ?? (pinned ? 'checking-admission' : 'unsupported'),
            canReorder: false, canSend: false, canEdit: false, canRemove: !locked && Boolean(proof?.canRemove),
        };
    }
    if (item.goal) message.goal = item.goal;
    if ('scheduledTask' in item) message.scheduledTask = item.scheduledTask;
    if ('action' in item) message.action = item.action;
    if ('actionSelection' in item) message.actionSelection = item.actionSelection;
    copyQueuedMentions(item, message);
    if (item.attachments.length > 0) message.attachments = item.attachments.map(toAttachedFile);
    if (item.context) message.context = item.context;
    if (item.contextPreview) message.contextPreview = item.contextPreview;
    return message;
};
