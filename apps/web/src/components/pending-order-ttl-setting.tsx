import {
  PENDING_ORDER_TTL_DEFAULT,
  PERP_MAX_TTL_MINUTES,
  type PendingOrderTtl,
  pendingOrderTtlMinutes,
} from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useEffect, useState } from 'react';
import { SettingLabel } from '@/components/setting-label';
import { t } from '@/i18n';
import { updateTradePrefs, usePendingOrderTtl } from '@/lib/trade-prefs';
import { TTL_INPUT_RE, type TtlUnit, ttlToMinutes } from '@/lib/ttl';

/** What the field holds → what to store; undefined = over the cap */
function parseTtl(
  text: string,
  unit: TtlUnit,
): PendingOrderTtl | null | undefined {
  // Blank and 0 both mean "no expiry", as in the order panel's field
  if (ttlToMinutes(text, unit) === undefined) return null;
  const ttl = { value: Number(text), unit };
  return pendingOrderTtlMinutes(ttl) <= PERP_MAX_TTL_MINUTES ? ttl : undefined;
}

/**
 * The "计划订单有效期" (Pending order expiry) row in trade settings › presets:
 * how long a limit / stop order placed from the chart may stay unfilled
 * before it's canceled. Number + unit like the order panel's expiry field,
 * stored with the account (`trade:v1`).
 *
 * The number commits on blur / Enter like the slippage; a value over the cap
 * is flagged and not stored, and leaving the field puts the stored one back.
 */
export function PendingOrderTtlRow({ id }: { id: string }) {
  const stored = usePendingOrderTtl();
  const storedText = stored ? String(stored.value) : '';
  const [text, setText] = useState(storedText);
  const [unit, setUnit] = useState<TtlUnit>(stored?.unit ?? 'min');
  const [editing, setEditing] = useState(false);
  // Pulled from the server / changed on another device while not typing. With
  // no expiry stored there is no unit to follow: keep the one on screen
  const storedUnit = stored?.unit;
  useEffect(() => {
    if (editing) return;
    setText(storedText);
    if (storedUnit) setUnit(storedUnit);
  }, [storedText, storedUnit, editing]);
  const invalid = parseTtl(text, unit) === undefined;

  /** Returns false when the pair is over the cap (nothing stored) */
  const commit = (nextText: string, nextUnit: TtlUnit): boolean => {
    const next = parseTtl(nextText, nextUnit);
    if (next === undefined) return false;
    setText(next ? String(next.value) : '');
    updateTradePrefs((doc) => ({ ...doc, pendingOrderTtl: next }));
    return true;
  };

  return (
    <div className='flex flex-col gap-2 py-3'>
      <div className='flex items-center justify-between gap-4'>
        <SettingLabel
          htmlFor={id}
          label={t('perp-trade-settings-order-ttl')}
          help={t('perp-trade-settings-order-ttl-hint-v0', {
            v0: PENDING_ORDER_TTL_DEFAULT.value,
          })}
        />
        <span
          className={cn(
            'flex h-8 w-32 shrink-0 items-center gap-1 rounded-md border bg-background pl-2 text-sm focus-within:border-primary',
            invalid ? 'border-destructive' : 'border-input',
          )}
        >
          <input
            id={id}
            inputMode='numeric'
            value={text}
            placeholder={t('option-unlimited')}
            aria-invalid={invalid}
            onFocus={() => setEditing(true)}
            onChange={(e) => {
              if (TTL_INPUT_RE.test(e.target.value)) setText(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            onBlur={() => {
              setEditing(false);
              if (!commit(text, unit)) setText(storedText);
            }}
            className='min-w-0 flex-1 bg-transparent text-right font-mono outline-none placeholder:font-sans placeholder:text-xs'
          />
          <Select
            value={unit}
            onValueChange={(v) => {
              const next: TtlUnit = v === 'hour' ? 'hour' : 'min';
              // 9999 minutes → hours is over the cap: keep the old unit
              if (commit(text, next)) setUnit(next);
            }}
          >
            <SelectTrigger
              aria-label={t('perp-trade-settings-order-ttl-unit')}
              className='h-auto shrink-0 border-none bg-transparent px-1.5 py-0.5 text-primary text-xs shadow-none focus:ring-0'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align='end'>
              <SelectItem value='min'>{t('option-minutes')}</SelectItem>
              <SelectItem value='hour'>{t('option-hours')}</SelectItem>
            </SelectContent>
          </Select>
        </span>
      </div>
      {invalid ? (
        <div className='text-[11px] text-destructive'>
          {t('perp-expiry-can-most-v0-days', {
            v0: PERP_MAX_TTL_MINUTES / (60 * 24),
          })}
        </div>
      ) : null}
    </div>
  );
}
