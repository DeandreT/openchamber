import { isDevinWorker } from '@/lib/sessionOperatorChild';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';

export function isBoundWorker(id?: string | null) {
    return Boolean(id && isDevinWorker(useGlobalSessionsStore.getState().entityById.get(id)));
}

export function useBoundWorker(id?: string | null) {
    return useGlobalSessionsStore(state => Boolean(id && isDevinWorker(state.entityById.get(id))));
}
