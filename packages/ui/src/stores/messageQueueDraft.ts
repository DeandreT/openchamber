import { z } from 'zod';
import { withoutShareLinkKeys } from '@/lib/received-pages/link';
import { generateUuid } from '@/lib/uuid';
import { getMessageQueueKey, useMessageQueueStore, type MessageQueueTarget, type QueuedMessage } from './messageQueueStore';
import { flushDeferredStorage } from './utils/safeStorage';

const savedDraft = z.object({
    id: z.string(), recoveryOnly: z.literal(true), text: z.string(), content: z.string(), draftMentions: z.array(z.string()),
});
const envelope = z.object({ state: z.object({ quarantinedLegacyMessages: z.record(z.string(), z.array(z.unknown())) }) });

export function saveQueueDraft(target: MessageQueueTarget, text: string, mentions: Set<string>, previousId?: string) {
    const key = getMessageQueueKey(target);
    const content = withoutShareLinkKeys(text);
    const previous = previousId ? useMessageQueueStore.getState().quarantinedLegacyMessages[key]?.find(row => row.id === previousId) : undefined;
    const draftMentions = [...mentions];
    const unchanged = previous?.content === content && previous.text === content
        && previous.draftMentions?.length === mentions.size && previous.draftMentions.every(name => mentions.has(name));
    const id = unchanged ? previous.id : `recovery:draft-${generateUuid()}`;
    const row: QueuedMessage = unchanged ? previous : { id, content, text: content, draftMentions, recoveryOnly: true, createdAt: Date.now() };
    useMessageQueueStore.setState(state => {
        const held = state.quarantinedLegacyMessages;
        const rows = held[key] ?? [];
        return { quarantinedLegacyMessages: { ...held, [key]: previous ? rows.map(item => item === previous ? row : item) : [...rows, row] } };
    });
    flushDeferredStorage();
    try {
        const name = useMessageQueueStore.persist.getOptions().name;
        if (!name) return { id, durable: false };
        const raw = window.localStorage.getItem(name);
        const rows = envelope.parse(JSON.parse(raw ?? 'null')).state.quarantinedLegacyMessages[key];
        const durable = rows?.some(item => {
            const saved = savedDraft.safeParse(item).data;
            return saved?.id === id && saved.content === content && saved.text === content
                && saved.draftMentions.length === mentions.size && saved.draftMentions.every(name => mentions.has(name));
        });
        return { id, durable };
    } catch {
        return { id, durable: false };
    }
}

export function releaseQueueDraft(target: MessageQueueTarget, id: string) {
    useMessageQueueStore.getState().removeFromQueue(target, id);
    flushDeferredStorage();
}
