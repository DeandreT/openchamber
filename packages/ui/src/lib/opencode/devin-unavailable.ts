import { formatMessage, useI18nStore } from '@/lib/i18n/store';
import { markDefiniteTransportFailure } from '@/lib/relay/transport-error';

export function devinUnavailable() {
  const message = formatMessage(useI18nStore.getState().dictionary, 'chat.devin.selectionUnavailable');
  return markDefiniteTransportFailure(new Error(message));
}
