import { getQueuedMessagePreview } from '@/lib/messages/queuedMessagePreview';
import { toServerAttachment, type ServerQueueAttachmentInput } from './messageQueueAttachments';
import { copyQueuedMentions } from './messageQueueMentions';
import type { QueuedMessageInput, QueuedMessageSendConfig } from './messageQueueItem';

type ServerQueueItemInput = Omit<QueuedMessageInput, 'attachments'> & {
    text: string;
    attachments: ServerQueueAttachmentInput[];
    contextPreview?: string;
};

type ServerQueueRequestBody =
    | { directory: string; item: ServerQueueItemInput; clientKey?: string }
    | { itemIds: string[] };

const QUEUE_REQUEST_BUDGET_BYTES = 40 * 1024 * 1024;
const jsonBytes = (value: ServerQueueItemInput | { original: ServerQueueAttachmentInput['original'] }) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

const withOriginalsWithinBudget = (item: ServerQueueItemInput): ServerQueueItemInput => {
    const originals = item.attachments.map((attachment) => attachment.original);
    const attachments = item.attachments.map(({ original: _original, ...attachment }) => attachment);
    let bytes = jsonBytes({ ...item, attachments });
    const kept = attachments.map((attachment, index) => {
        const original = originals[index];
        if (!original) return attachment;
        const cost = jsonBytes({ original });
        if (bytes + cost > QUEUE_REQUEST_BUDGET_BYTES) return attachment;
        bytes += cost;
        return { ...attachment, original };
    });
    return { ...item, attachments: kept };
};

export const toServerItemInput = (message: QueuedMessageInput, sendConfig?: QueuedMessageSendConfig): ServerQueueItemInput => {
    const item: ServerQueueItemInput = {
        content: message.content,
        text: message.text ?? message.content,
        attachments: (message.attachments ?? []).filter((file) => Boolean(file.dataUrl)).map(toServerAttachment),
        context: message.context ?? [],
        ...(sendConfig && { sendConfig }),
        ...(message.action && { action: message.action }),
        ...(message.actionSelection && { actionSelection: message.actionSelection }),
    };
    copyQueuedMentions(message, item);
    if (message.goal) item.goal = message.goal;
    const contextPreview = getQueuedMessagePreview({ content: '', context: message.context });
    if (contextPreview) item.contextPreview = contextPreview;
    return withOriginalsWithinBudget(item);
};

export const jsonInit = (method: string, body?: ServerQueueRequestBody): RequestInit => {
    if (body === undefined) return { method };
    return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
};
