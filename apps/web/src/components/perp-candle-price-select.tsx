import type { CandlePriceType } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { ActionHint } from '@/components/hint';
import { type MessageKey, t } from '@/i18n';

const LABEL = {
  last: 'perp-chart-price-last',
  mark: 'perp-chart-price-mark',
  index: 'perp-chart-price-index',
} as const satisfies Record<CandlePriceType, MessageKey>;

/**
 * Candle price basis: last / mark / index price (#1054, modeled on the
 * dropdown in Bitget's top bar). Sits on the panel toolbar before the
 * "基础图表 / TradingView" (Basic chart / TradingView) switch (next to the
 * interval on small screens). Lists only those this exchange supports
 * (`options` narrowed by the caller via `supportsCandlePriceType`); with
 * only the trade price, the caller doesn't render it.
 *
 * Also the pro options "K 线" tab's dropdown (#1369, mark / last only): `hint`
 * replaces the perp wording (which talks about index price and TP/SL
 * triggers) and `className` fits the trigger to that toolbar's height.
 *
 * pointer-coarse:min-h-6 lowers SelectTrigger's touch floor (min-h-9): this
 * is a 10px chip in a toolbar row, and at 36px it towered over the interval
 * buttons beside it on iPad / iPhone.
 */
export function CandlePriceSelect({
  value,
  options,
  onChange,
  hint,
  className,
}: {
  value: CandlePriceType;
  options: readonly CandlePriceType[];
  onChange: (v: CandlePriceType) => void;
  hint?: string;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as CandlePriceType)}>
      <ActionHint text={hint ?? t('perp-chart-price-type-hint')}>
        <SelectTrigger
          aria-label={t('perp-chart-price-type')}
          className={cn(
            'h-auto pointer-coarse:min-h-6 shrink-0 gap-0.5 rounded border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&_svg]:size-3',
            className,
          )}
        >
          <SelectValue />
        </SelectTrigger>
      </ActionHint>
      <SelectContent align='end'>
        {options.map((v) => (
          <SelectItem key={v} value={v} className='text-xs'>
            {t(LABEL[v])}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
