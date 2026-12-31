import React from 'react';
import { getCurrentIntlLocale } from '@/lib/i18n';
import type { DevinPickerChoice } from '@/lib/opencode/devin';
import type { ModelMetadata } from '@/types';
import { DevinRates } from './DevinDetails';
import type { ModelPickerList } from './ModelPickerList';

function formatCost(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(getCurrentIntlLocale(), {
    style: 'currency', currency: 'USD', maximumFractionDigits: 4, minimumFractionDigits: 2,
  }).format(value);
}

function Detail({ label, children }: { label?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-muted-foreground">
      <span className="typography-meta font-medium">{label}</span>
      <span className="typography-meta text-foreground">{children}</span>
    </div>
  );
}

export const ModelPickerCardBody: React.FC<{
  metadata?: ModelMetadata;
  devin?: DevinPickerChoice;
  providerName: string | null;
  labels: React.ComponentProps<typeof ModelPickerList>['labels'];
}> = ({ metadata, providerName, labels, devin }) => {
  if (devin) return <DevinRates choice={devin} />;
  const input = metadata?.modalities?.input ?? [];
  const output = metadata?.modalities?.output ?? [];
  const capabilities = [
    metadata?.tool_call ? labels.capabilityToolCalling : null,
    metadata?.reasoning ? labels.capabilityReasoning : null,
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-2 text-start text-xs">
      {providerName && <Detail label={labels.provider}>{providerName}</Detail>}
      {capabilities.length > 0 && <Detail label={labels.capabilities}>{capabilities.join(', ')}</Detail>}
      {input.length > 0 && <Detail label={labels.input}>{input.join(', ')}</Detail>}
      {output.length > 0 && <Detail label={labels.output}>{output.join(', ')}</Detail>}
      {(metadata?.cost?.input !== undefined || metadata?.cost?.output !== undefined) && (
        <Detail label={labels.costPerMillion}>In {formatCost(metadata?.cost?.input)} · Out {formatCost(metadata?.cost?.output)}</Detail>
      )}
    </div>
  );
};
