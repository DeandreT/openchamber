import { getKnownSession } from '@/sync/known-session';
import { useSelectionStore } from '@/sync/selection-store';
import { useSession } from '@/sync/sync-context';

export function isDevinSession(id: string) {
    return getKnownSession(id)?.model?.providerID === 'devin'
        || useSelectionStore.getState().getSessionModelPick(id)?.providerId === 'devin';
}

export function useDevinSession(id: string | null | undefined, directory?: string) {
    const session = useSession(id ?? '', directory);
    const picked = useSelectionStore(state => Boolean(id && state.getSessionModelPick(id)?.providerId === 'devin'));
    return session?.model?.providerID === 'devin' || picked;
}
