import { useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';
import { useConfigStore } from '@/stores/useConfigStore';
import { toConfigDirectoryKey } from '@/stores/config/directories';
import type { DevinPickerChoice } from '@/lib/opencode/devin';
import { useChatSessionSelection, useChatTranscriptDirectory } from '../../chatColumnSession';

export type DevinTurn = {
    sessionID: string;
    messageID?: string;
    modelID: string;
    directory?: string | null;
    variant?: string;
};

type Evidence = { choice: DevinPickerChoice; label: string | null } | 'loading' | 'unavailable';

export function TranscriptDevinTurn({ turn }: { turn: DevinTurn }) {
    const { sessionId } = useChatSessionSelection();
    const directory = useChatTranscriptDirectory();
    return <DevinTurnDetails turn={{ ...turn, directory: sessionId === turn.sessionID ? directory : null }} />;
}

export function DevinTurnDetails({ turn }: { turn: DevinTurn }) {
    const { directory, sessionID, messageID, modelID, variant } = turn;
    const { t } = useI18n();
    const active = useConfigStore((state) => state.activeDirectoryKey);
    const providers = useConfigStore((state) => state.providers);
    const choice = directory && active === toConfigDirectoryKey(directory) && (!variant || variant === 'default')
        ? providers.find((provider) => provider.id === 'devin')?.models.find((model) => model.id === modelID)?.devin
        : undefined;
    if (!choice || choice.modelID !== modelID) return <span data-fact-model className="truncate">{t('common.unavailable')}</span>;
    return <Details key={JSON.stringify([directory, sessionID, messageID, modelID])} turn={turn} choice={choice} />;
}

function Details({ turn, choice }: { turn: DevinTurn; choice: DevinPickerChoice }) {
    const { t } = useI18n();
    const [result, setResult] = useState<Evidence>('loading');
    const request = useRef(0);
    const onOpenChange = (open: boolean) => {
        const generation = ++request.current;
        if (!open) return;
        const { directory, sessionID, messageID, modelID } = turn;
        if (!directory || !sessionID || !messageID) return setResult('unavailable');
        setResult('loading');
        void useConfigStore.getState().getConfirmedDevinTurn(directory, sessionID, messageID, modelID).then((response) => {
            if (generation !== request.current) return;
            if (response.status !== 'ready' || (response.data && (response.data.modelID !== modelID || response.data.label !== choice.label))) {
                setResult('unavailable');
                return;
            }
            setResult({ choice, label: response.data?.label ?? null });
        }).catch(() => {
            if (generation === request.current) setResult('unavailable');
        });
    };
    const status = result === 'loading' ? t('common.loading')
        : result === 'unavailable' || result.choice !== choice ? t('common.unavailable')
        : result.label ?? t('chat.devin.noConfirmation');
    return (
        <Dialog onOpenChange={onOpenChange}>
            <DialogTrigger data-fact-model className="truncate cursor-pointer underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
                {t('chat.devin.requested')}: <bdi>{choice.label}</bdi>
            </DialogTrigger>
            <DialogContent className="sm:max-w-sm">
                <DialogTitle>{t('chat.devin.details')}</DialogTitle>
                <dl className="flex flex-col gap-1 typography-ui-label text-start">
                    <dt className="text-muted-foreground">{t('chat.devin.requested')}</dt>
                    <dd><bdi>{choice.label}</bdi></dd>
                    <dt className="mt-2 text-muted-foreground">{t('chat.devin.confirmed')}</dt>
                    <dd role="status"><bdi>{status}</bdi></dd>
                </dl>
                <DialogDescription>{t('chat.devin.scope')}</DialogDescription>
            </DialogContent>
        </Dialog>
    );
}
