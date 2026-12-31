import React, { memo } from 'react';
import { useChatActionUnavailable } from '@/components/connection/connectionRecovery';
import {
    DndContext,
    MouseSensor,
    TouchSensor,
    useSensor,
    useSensors,
    closestCenter,
    type DragEndEvent,
    type DragStartEvent,
} from '@dnd-kit/core';
import {
    SortableContext,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { getMessageQueueKey, useMessageQueueStore, type MessageQueueTarget, type PendingQueueDrag, type QueuedMessage } from '@/stores/messageQueueStore';
import { unresolvedQueueText } from '@/stores/messageQueueJournal';
import { useUIStore } from '@/stores/useUIStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useAgentColors } from '@/hooks/useAgentColors';
import { agentLabel } from '@/lib/agentLabel';
import { useI18n } from '@/lib/i18n';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getQueuedMessagePreview } from '@/lib/messages/queuedMessagePreview';
import { withAttachmentChips } from './message/parts/attachmentCitationChips';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { DevinQueueStatus } from './DevinQueueStatus';
import { countShownAttachments } from '@/sync/attachment-files';

const ROW_ACTION_CLASS = 'typography-meta shrink-0';

const QueuedMessageAgentBadge: React.FC<{ agentName: string }> = ({ agentName }) => {
    const { t } = useI18n();
    const getAgentColor = useAgentColors();
    const knownAgent = useConfigStore((state) => state.agents.find((agent) => agent.name === agentName));
    const label = agentLabel(knownAgent ?? { name: agentName, displayName: '' }, t);
    const { color } = getAgentColor(agentName);

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="flex min-w-0 max-w-[40%] shrink items-center gap-1.5 typography-meta font-medium" style={{ color }}>
                    <Icon name="ai-agent" className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>
                {t('chat.queuedMessage.sendsAsAgent', { agent: label })}
            </TooltipContent>
        </Tooltip>
    );
};

interface QueuedMessageRowProps {
    message: QueuedMessage;
    target: MessageQueueTarget;
    composerAgentName: string | null | undefined;
    onEdit?: (message: QueuedMessage) => void;
    onSend?: (message: QueuedMessage) => void;
    lead: React.ReactNode;
}

const QueuedMessageRow: React.FC<QueuedMessageRowProps> = ({ message, target, composerAgentName, onEdit, onSend, lead }) => {
    const { t } = useI18n();
    const offline = useChatActionUnavailable();
    const removeFromQueue = useMessageQueueStore((state) => state.removeFromQueue);
    const firstLine = getQueuedMessagePreview(message);
    const pin = message.devin;
    const locked = pin?.phase === 'claimed' || Boolean(pin && offline);
    const capturedAgentName = message.sendConfig?.agent;
    const attachmentCount = countShownAttachments(message.attachments ?? []);
    const attachmentFilenames = React.useMemo(
        () => (message.attachments ?? []).map((file) => file.filename),
        [message.attachments],
    );

    return (
        <>
            {lead}
            {message.goal ? (
                <span
                    role="img"
                    className="flex shrink-0 text-[var(--status-info)]"
                    title={t('chat.queuedMessage.goal')}
                    aria-label={t('chat.queuedMessage.goal')}
                >
                    <Icon name="target-fill" className="size-3.5" aria-hidden="true" />
                </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate typography-meta text-foreground">
                {message.recoveryOnly ? `${t('chat.devin.recover')} ` : null}
                {firstLine ? <bdi>{withAttachmentChips(firstLine, attachmentFilenames, `queued-${message.id}`)}</bdi> : t('chat.queuedMessage.empty')}
                {attachmentCount > 0 && (
                    <span className="ms-1 text-muted-foreground">{t('chat.queuedMessage.attachments', { count: attachmentCount })}</span>
                )}
            </span>
            {capturedAgentName && capturedAgentName !== composerAgentName ? (
                <QueuedMessageAgentBadge agentName={capturedAgentName} />
            ) : null}
            {(message.recoveryOnly || (!message.scheduledTask && !message.action)) && onEdit && onSend ? (
                <>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={locked || pin?.canEdit === false}
                                onClick={() => onEdit(message)}
                                onMouseDown={(event) => event.preventDefault()}
                                className={ROW_ACTION_CLASS}
                            >
                                <Icon name="edit" className="size-3.5" aria-hidden="true" />
                                {t('chat.queuedMessage.edit')}
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top" sideOffset={6}>{t('contextTooltips.chat.queueEdit')}</TooltipContent>
                    </Tooltip>
                    {!message.recoveryOnly ? <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => onSend(message)}
                                disabled={offline || locked || pin?.canSend === false}
                                onMouseDown={(event) => event.preventDefault()}
                                className={ROW_ACTION_CLASS}
                            >
                                <Icon name="send-plane" className="size-3.5" aria-hidden="true" />
                                {t(offline ? 'connection.unavailable.reconnectToSend' : 'chat.queuedMessage.send')}
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top" sideOffset={6}>{t(pin ? 'chat.devin.queueSend' : 'contextTooltips.chat.queueSend')}</TooltipContent>
                    </Tooltip> : null}
                </>
            ) : null}
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={locked || pin?.canRemove === false}
                        onClick={() => removeFromQueue(target, message.id)}
                        onMouseDown={(event) => event.preventDefault()}
                        aria-label={t('chat.queuedMessage.removeAria')}
                        className={ROW_ACTION_CLASS}
                    >
                        <Icon name="close" className="size-4" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6}>{t('chat.queuedMessage.removeAria')}</TooltipContent>
            </Tooltip>
        </>
    );
};

const ROW_CLASS = 'flex oc-composer-row min-w-0 items-center gap-2 ps-3 pe-1.5';

const SortableQueuedMessageRow = memo(({ pending, ...props }: Omit<QueuedMessageRowProps, 'lead'> & { pending: boolean }) => {
    const { t } = useI18n();
    const offline = useChatActionUnavailable();
    const pin = props.message.devin;
    const disabled = pending || Boolean(pin && (offline || !pin.canReorder || pin.phase !== 'queued'));
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: props.message.id, disabled });

    return (
        <div
            ref={setNodeRef}
            style={{ transform: CSS.Translate.toString(transform), transition }}
            className={cn('min-w-0', isDragging && 'relative z-10 opacity-60')}
        >
            <div className={ROW_CLASS}>
                <QueuedMessageRow
                    {...props}
                    lead={(
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <button
                                    type="button"
                                    {...attributes}
                                    {...listeners}
                                    disabled={disabled}
                                    className="oc-control-focus flex size-3.5 flex-shrink-0 cursor-grab touch-none select-none items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground active:cursor-grabbing disabled:cursor-default disabled:opacity-50"
                                    aria-label={t('chat.queuedMessage.reorderAria')}
                                >
                                    <Icon name="draggable" className="size-3.5" aria-hidden="true" />
                                </button>
                            </TooltipTrigger>
                            <TooltipContent side="top" sideOffset={6}>{t('chat.queuedMessage.reorderAria')}</TooltipContent>
                        </Tooltip>
                    )}
                />
            </div>
            {pin && <DevinQueueStatus pin={pin} />}
        </div>
    );
});

SortableQueuedMessageRow.displayName = 'SortableQueuedMessageRow';

interface QueuedMessagesStripProps {
    target: MessageQueueTarget | null;
    composerAgentName: string | null | undefined;
    onEditMessage?: (messageId: string) => void;
    onSendMessage?: (messageId: string) => void;
}

const EMPTY_QUEUE: QueuedMessage[] = [];

export const QueuedMessagesStrip = memo(({ target, composerAgentName, onEditMessage, onSendMessage }: QueuedMessagesStripProps) => {
    const { t } = useI18n();
    const expanded = useUIStore((state) => state.messageQueueExpanded);
    const setMessageQueueExpanded = useUIStore((state) => state.setMessageQueueExpanded);
    const listId = React.useId();
    const queueKey = target ? getMessageQueueKey(target) : null;
    const heldDrafts = useMessageQueueStore(state => queueKey ? state.quarantinedLegacyMessages[queueKey] ?? EMPTY_QUEUE : EMPTY_QUEUE);
    const activeMessages = useMessageQueueStore(
        React.useCallback(
            (state) => {
                if (!queueKey) return EMPTY_QUEUE;
                return state.queuedMessages[queueKey] ?? EMPTY_QUEUE;
            },
            [queueKey]
        )
    );
    const recovery = heldDrafts.filter(row => !row.draftMentions || !unresolvedQueueText(activeMessages, row.text));
    const queuedMessages = recovery.length ? [...activeMessages, ...recovery] : activeMessages;
    const pending = activeMessages.some(row => row.devin?.phase === 'pending' || row.devin?.phase === 'unknown');
    const held = activeMessages.find(row => row.devin?.holdReason)?.devin;
    const reorderQueue = useMessageQueueStore((state) => state.reorderQueue);
    const dragList = React.useRef<HTMLElement | null>(null);
    const activeDrag = React.useRef<{ event: Event; pending?: PendingQueueDrag } | undefined>(undefined);
    const bindDragList = React.useCallback((node: HTMLElement | null) => {
        dragList.current = node;
        if (!node) activeDrag.current = undefined;
    }, []);

    const sensors = useSensors(
        useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
        useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    );

    const handleDragStart = React.useCallback(({ active, activatorEvent }: DragStartEvent) => {
        if (!target || !(activatorEvent.target instanceof Node) || !dragList.current?.contains(activatorEvent.target)) return;
        activeDrag.current = undefined;
        const id = String(active.id);
        const item = useMessageQueueStore.getState().capturePendingQueueItem(target, id);
        activeDrag.current = { event: activatorEvent, pending: item ? { id, item } : undefined };
    }, [target]);

    const handleDragEnd = React.useCallback((event: DragEndEvent) => {
        const { active, activatorEvent, over } = event;
        const start = activeDrag.current;
        if (!start || start.event !== activatorEvent) return;
        activeDrag.current = undefined;
        if (!over || active.id === over.id || !target) return;
        reorderQueue(target, String(active.id), String(over.id), start.pending);
    }, [target, reorderQueue]);

    const handleEdit = React.useCallback((message: QueuedMessage) => {
        if (message.devin && (!target || !useMessageQueueStore.getState().getQueueForTarget(target).includes(message))) return;
        onEditMessage?.(message.id);
    }, [onEditMessage, target]);

    const handleSend = React.useCallback((message: QueuedMessage) => {
        if (message.devin && (!target || !useMessageQueueStore.getState().getQueueForTarget(target).includes(message))) return;
        onSendMessage?.(message.id);
    }, [onSendMessage, target]);
    const writable = Boolean(onEditMessage && onSendMessage);

    if (!target || queuedMessages.length === 0) return null;

    if (queuedMessages.length === 1) {
        return (
            <div role="group" className="border-b border-edge" aria-label={t('chat.queuedMessage.title')}>
                <div className={ROW_CLASS}>
                    <QueuedMessageRow
                        message={queuedMessages[0]}
                        target={target}
                        composerAgentName={composerAgentName}
                        onEdit={writable ? handleEdit : undefined}
                        onSend={writable ? handleSend : undefined}
                        lead={<Icon name="time" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                    />
                </div>
                {queuedMessages[0].devin && <DevinQueueStatus pin={queuedMessages[0].devin} />}
            </div>
        );
    }

    return (
        <div role="group" className="border-b border-edge" aria-label={t('chat.queuedMessage.title')}>
            <div className="flex oc-composer-row items-center ps-3 pe-3">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setMessageQueueExpanded(!expanded)}
                            onMouseDown={(event) => event.preventDefault()}
                            aria-expanded={expanded}
                            aria-controls={expanded ? listId : undefined}
                            className="min-w-0 flex-1 shrink justify-start gap-2 px-0 typography-meta font-normal normal-case has-[>svg]:px-0"
                        >
                            <Icon name="time" className="size-3.5 shrink-0" aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate text-start">
                                {t('chat.queuedMessage.title')} {queuedMessages.length}
                            </span>
                            <Icon name={expanded ? 'arrow-up-s' : 'arrow-down-s'} className="size-4 shrink-0" aria-hidden="true" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={6}>{t(expanded ? 'contextTooltips.chat.queueHide' : 'contextTooltips.chat.queueShow')}</TooltipContent>
                </Tooltip>
            </div>
            {!expanded && held && <DevinQueueStatus pin={held} />}
            {expanded ? (
                <DndContext
                    key={queueKey}
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragStart={handleDragStart}
                    onDragEnd={handleDragEnd}
                    onDragCancel={({ activatorEvent }) => {
                        if (activeDrag.current?.event === activatorEvent) activeDrag.current = undefined;
                    }}
                >
                    <SortableContext
                        items={activeMessages.map((m) => m.id)}
                        strategy={verticalListSortingStrategy}
                    >
                        <ScrollableOverlay ref={bindDragList} id={listId} outerClassName="max-h-40" className="overscroll-contain" disableHorizontal>
                            {activeMessages.map((message) => (
                                <SortableQueuedMessageRow
                                    key={message.id}
                                    pending={pending}
                                    message={message}
                                    target={target}
                                    composerAgentName={composerAgentName}
                                    onEdit={writable ? handleEdit : undefined}
                                    onSend={writable ? handleSend : undefined}
                                />
                            ))}
                            {recovery.map(message => (
                                <div className={ROW_CLASS} key={`recovery:${message.id}`}>
                                    <QueuedMessageRow message={message} target={target} composerAgentName={composerAgentName}
                                        onEdit={writable ? handleEdit : undefined} onSend={writable ? handleSend : undefined} lead={null} />
                                </div>
                            ))}
                        </ScrollableOverlay>
                    </SortableContext>
                </DndContext>
            ) : null}
        </div>
    );
});

QueuedMessagesStrip.displayName = 'QueuedMessagesStrip';
