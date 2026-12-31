import { formatMessage, useI18nStore } from '@/lib/i18n/store';
import { markDefiniteTransportFailure } from '@/lib/relay/transport-error';

type Attachments = readonly object[] | null | undefined;

export function devinBlocksAttachments(providerID: string | null | undefined, files: Attachments): boolean {
  return providerID === 'devin' && Boolean(files?.length);
}

export function requireTextOnlyDevin(providerID: string | undefined, files: Attachments, parts?: readonly { attachments?: Attachments; files?: Attachments }[]) {
  if (providerID !== 'devin') return;
  if (devinBlocksAttachments(providerID, files) || parts?.some(part => part.attachments?.length || part.files?.length)) {
    const message = formatMessage(useI18nStore.getState().dictionary, 'chat.devin.attachmentsUnavailable');
    throw markDefiniteTransportFailure(new Error(message));
  }
}
