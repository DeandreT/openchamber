import { useI18n } from '@/lib/i18n';
import type { QueuedMessage } from '@/stores/messageQueueStore';

type Pin = NonNullable<QueuedMessage['devin']>;

function statusKey(pin: Pin) {
    if (pin.phase === 'unknown') return 'chat.devin.queueUnknown';
    switch (pin.holdReason) {
        case 'admission-refused': return 'chat.devin.queueRefused';
        case 'stopped': return 'chat.devin.queueStopped';
        case 'selection-changed': return 'chat.devin.queueChanged';
        case 'unsupported': return 'chat.devin.selectionUnavailable';
        case 'checking-admission': return 'chat.devin.queueChecking';
        case 'outcome-unknown': return 'chat.devin.queueUnknown';
        case 'waiting-publication': return 'chat.devin.queueWaiting';
        case 'disconnected': return 'connection.unavailable.reconnectToSend';
    }
    return pin.phase === 'queued' ? 'chat.devin.queued' : 'chat.devin.queueChecking';
}

export function DevinQueueStatus({ pin }: { pin: Pin }) {
    const { t } = useI18n();
    return (
        <div role="status" className="min-w-0 ps-3 pe-2 pb-1 typography-micro text-muted-foreground [overflow-wrap:anywhere]">
            {pin.label && <><bdi className="text-foreground">{pin.label}</bdi> · </>}{t(statusKey(pin))}
        </div>
    );
}
