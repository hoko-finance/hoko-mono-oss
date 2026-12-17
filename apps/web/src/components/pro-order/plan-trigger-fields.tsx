import type { EntryTriggerSource } from '@hoko/schemas';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { TriggerSourceSelect } from '@/components/trigger-source-select';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { planTriggerSources } from '@/lib/trigger-source-labels';
import { PLAN_PRICE_MODES, type PlanPriceMode } from './use-pro-order-form';

/**
 * Trigger sources for plan orders (entry trigger). Items, order and copy all
 * come from `lib/trigger-source-labels` (single source, Issue #298):
 * underlying index price, underlying last price, option mark price, and
 * (after #297) option last price. Previously this file kept its own table,
 * calling the corresponding perp's mark price "标记价" (Mark price) and the
 * mark-first `premium` "期权最新价" (Option last price) — why the former was
 * dropped and the latter renamed is in that module's file header.
 *
 * The definition of "标的最新价" (Underlying last price) must be stated in the
 * UI: spot has no separate last source; the server maps it to **the
 * corresponding perp's last trade price** — without saying so, users would
 * assume it's the spot trade price. This note used to be printed permanently
 * on a line below the dropdown; after Issue #295 it moved into the ⓘ after
 * the selected item (unified across all four entry points; see
 * `components/trigger-source-select`).
 */
export const TRIGGER_SOURCES = planTriggerSources();
/**
 * Dropdown items: `id` is the request value (the form stores it directly);
 * the description goes into ⓘ
 */
const SOURCE_OPTIONS = TRIGGER_SOURCES.map((s) => ({
  value: s.id,
  label: s.label,
  tip: s.tip,
}));

/**
 * Dropdown names and descriptions for the three "执行价格" (Execution price)
 * tiers (#793). The descriptions state the **failure mode**, not the price
 * definition: all three are taken at the moment of firing; the difference is
 * whether the order fills once placed — ask is the opposing price and usually
 * fills immediately; bid and mark are queue prices and may rest until expiry
 * and get canceled.
 */
/**
 * Functions rather than constants: a module-level `t()` is evaluated only
 * once at import, so it wouldn't follow a language switch
 */
const PLAN_PRICE_LABEL: Record<PlanPriceMode, () => string> = {
  ask: () => t('order-best-ask-price'),
  bid: () => t('order-best-bid-price'),
  mark: () => t('order-mark-price'),
};
/**
 * The confirm dialog's "入场触发" (Entry trigger) row reads it too: both
 * places must use the same name
 */
export const planPriceLabel = (m: PlanPriceMode): string =>
  PLAN_PRICE_LABEL[m]();

const PLAN_PRICE_NOTE: Record<PlanPriceMode, () => string> = {
  ask: () => t('order-places-limit-order-best-ask-when'),
  bid: () => t('order-places-limit-order-best-bid-when'),
  mark: () => t('order-places-limit-order-options-mark-price'),
};

export function PlanTriggerFields({
  source,
  onSourceChange,
  price,
  onPriceChange,
  priceMode,
  onPriceModeChange,
  /**
   * For the premium source the trigger price uses the same basis as the order
   * price (a coin ratio for coin-margined); others are USD
   */
  priceUnitLabel,
  placeholder,
  inputClassName,
  boxClassName,
  selectClassName,
}: {
  source: EntryTriggerSource;
  onSourceChange: (v: EntryTriggerSource) => void;
  price: string;
  onPriceChange: (v: string) => void;
  priceMode: PlanPriceMode;
  onPriceModeChange: (v: PlanPriceMode) => void;
  priceUnitLabel: string;
  placeholder: string;
  inputClassName: string;
  boxClassName: string;
  selectClassName: string;
}) {
  return (
    // From lg up this component lives in the pro right column (~1/3 page
    // width), so the paired layout falls back to a single column
    <div className='grid gap-4 md:grid-cols-2 lg:grid-cols-1'>
      <div>
        <div className='mb-1.5 text-[11px] text-muted-foreground'>
          {tNodes('order-trigger-condition-priceunitlabel', { priceUnitLabel })}
        </div>
        <div className={boxClassName}>
          {/* ⓘ follows the source name (inside the box, right after the
              dropdown), not at the box's far right: the right half is the
              trigger price input, so a note there would read as describing
              that number */}
          <TriggerSourceSelect
            value={source}
            options={SOURCE_OPTIONS}
            onChange={onSourceChange}
            ariaLabel={t('tpsl-trigger-price-source')}
            triggerClassName={`${selectClassName} font-semibold text-primary`}
          />
          <input
            type='text'
            inputMode='decimal'
            value={price}
            placeholder={placeholder}
            onChange={(e) => onPriceChange(e.target.value)}
            className={inputClassName}
          />
        </div>
      </div>

      <div>
        <div className='mb-1.5 text-[11px] text-muted-foreground'>
          {t('order-execution-price')}
        </div>
        <Select
          value={priceMode}
          onValueChange={(v) => onPriceModeChange(v as PlanPriceMode)}
        >
          {/* h-12 aligns with the trigger condition box in the same row:
              SelectTrigger's default height is only what its padding gives */}
          <SelectTrigger className='h-12 w-full'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PLAN_PRICE_MODES.map((m) => (
              <SelectItem key={m} value={m}>
                {PLAN_PRICE_LABEL[m]()}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className='mt-1.5 text-[11px] text-faint leading-relaxed'>
          {PLAN_PRICE_NOTE[priceMode]()}
        </div>
      </div>
    </div>
  );
}
