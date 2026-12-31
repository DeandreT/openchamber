import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { getCurrentIntlLocale, useI18n } from '@/lib/i18n';
import type { DevinPickerChoice } from '@/lib/opencode/devin';
import type { ModelPickerEntry } from './ModelPickerList';
import type { useDevinPicker } from './useDevinPicker';

type Picker = ReturnType<typeof useDevinPicker>;

export function DevinRates({ choice }: { choice: DevinPickerChoice }) {
  const { t } = useI18n();
  const { cost, label, context, output } = choice;
  const price = new Intl.NumberFormat(getCurrentIntlLocale(), { style: 'currency', currency: 'USD', maximumSignificantDigits: 10 });
  const numbers = new Intl.NumberFormat(getCurrentIntlLocale());
  const max = Math.max(cost?.input ?? 0, cost?.cachedInput ?? 0, cost?.output ?? 0,
    cost?.sidekick?.input ?? 0, cost?.sidekick?.cachedInput ?? 0, cost?.sidekick?.output ?? 0);
  const rates = (values: NonNullable<typeof cost>) => {
    const rows = [
      { label: t('chat.modelControls.input'), amount: values.input },
      { label: t('chat.modelPicker.cached'), amount: values.cachedInput },
      { label: t('chat.modelControls.output'), amount: values.output },
    ];
    return rows.map(({ label, amount }) => amount === undefined ? null : (
      <div key={label} className="flex items-center justify-between gap-3 text-muted-foreground">
        <span>{label}</span>
        {max > 0 && <span aria-hidden="true" className="ms-auto h-1 w-12 shrink-0 rounded-full bg-interactive-hover">
          <span className="block h-full rounded-full bg-muted-foreground" style={{ width: `${amount / max * 100}%` }} />
        </span>}
        <bdi className="min-w-16 text-end tabular-nums text-foreground">{price.format(amount)}</bdi>
      </div>
    ));
  };
  return (
    <div className="flex min-w-0 flex-col gap-1 typography-meta text-start">
      <bdi className="font-medium wrap-anywhere" aria-live="polite">{label}</bdi>
      {context && <div className="flex justify-between gap-2"><span>{t('chat.modelControls.context')}</span><bdi>{numbers.format(context)}</bdi></div>}
      {output && <div className="flex justify-between gap-2"><span>{t('chat.modelControls.output')}</span><bdi>{numbers.format(output)}</bdi></div>}
      {cost && <>
        <div className="mt-1 font-medium">{t('chat.modelControls.costPerMillion')}</div>
        {cost.sidekick && <div>{t('chat.modelPicker.lead')}</div>}
        {rates(cost)}
        {cost.sidekick && <><div className="mt-1">Sidekick</div>{rates(cost.sidekick)}</>}
      </>}
    </div>
  );
}

type Props = {
  picker: Picker;
  onBack: () => void;
  onSelect: (entry: ModelPickerEntry) => void;
  disabled: boolean;
  isFavorite?: (entry: ModelPickerEntry) => boolean;
  onToggleFavorite?: (entry: ModelPickerEntry) => void;
};

export function DevinDetails({ picker, onBack, disabled, onSelect, isFavorite, onToggleFavorite }: Props) {
  const { t } = useI18n();
  const { detailsID, entries, picker: catalog, setDetailsID } = picker;
  const entry = detailsID && entries.get(detailsID);
  const choice = entry ? catalog.choice(entry.modelID) : undefined;
  const options = choice && catalog.options(choice.modelID);
  const favorite = entry && isFavorite?.(entry);
  function selectPair(axis: 'lead' | 'sidekick', label: string) {
    if (!choice || !options || !options[axis].length) return null;
    const name = (row: DevinPickerChoice) => {
      const fields = catalog.options(row.modelID)?.fields;
      return (axis === 'lead' ? fields?.base : fields?.sidekick) ?? row.label;
    };
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <Select value={choice.modelID} onValueChange={setDetailsID} disabled={disabled}>
          <SelectTrigger className="min-w-0 max-w-[65%]" aria-label={label}><bdi className="truncate">{name(choice)}</bdi></SelectTrigger>
          <SelectContent>{options[axis].map((row) => (
            <SelectItem value={row.modelID} key={row.modelID}><bdi>{name(row)}</bdi></SelectItem>
          ))}</SelectContent>
        </Select>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 max-h-[min(65dvh,30rem,var(--available-height,100dvh))] flex-col gap-2 p-3 typography-meta" onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }
    }}>
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" size="sm" autoFocus onClick={onBack}><Icon name="arrow-left" />{t('header.actions.backAria')}</Button>
        {entry && onToggleFavorite && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onToggleFavorite(entry)}>
          <Icon name={favorite ? 'star-fill' : 'star'} />{favorite ? t('chat.modelControls.removeFromFavorites') : t('chat.modelControls.addToFavorites')}
        </Button>}
      </div>
      {choice && entry ? <>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-1">
          {selectPair('lead', t('chat.modelPicker.lead'))}
          {selectPair('sidekick', 'Sidekick')}
          {options && options.effort.length > 0 && <div role="group" aria-label={t('chat.modelPicker.effort')} className="flex flex-wrap items-center gap-1">
            <span className="me-auto text-muted-foreground">{t('chat.modelPicker.effort')}</span>
            {options.effort.map((row) => <Button key={row.modelID} size="sm" variant="chip" disabled={disabled} aria-pressed={choice.modelID === row.modelID} onClick={() => setDetailsID(row.modelID)}>
              {catalog.options(row.modelID)?.fields.effort}
            </Button>)}
          </div>}
          {options?.fast && <Button variant="chip" className="self-start" disabled={disabled} aria-pressed={options.fields.fast} onClick={() => setDetailsID(options.fast?.modelID)}>
            <Icon name={options.fields.fast ? 'checkbox' : 'checkbox-blank'} />{t('chat.modelPicker.fast')}
          </Button>}
          <DevinRates choice={choice} />
        </div>
        <Button disabled={disabled} onClick={() => onSelect(entry)}>{t('chat.modelControls.useModel')}</Button>
      </> : <div role="status">{t('common.unavailable')}</div>}
    </div>
  );
}
