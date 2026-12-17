import {
  type ExchangeId,
  type OptionQuote,
  supportsOptionCandlePriceType,
} from '@hoko/schemas';
import { ChevronDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useOption24hStats } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { truncFixed } from '@/lib/truncate';

/**
 * Small-screen market summary of the selected contract, above the book /
 * chart tabs (modelled on OKX's mobile option page): mark price, 24h stats,
 * and a chevron that folds out open interest, index, greeks, mark IV and
 * leverage. On desktop the greeks sit inline on the tab row instead; the
 * page renders this only below md.
 *
 * Formatting stays with the page (`fmtSettle`, the delta cell with its
 * sweet-spot highlight and moneyness tag) so the numbers read the same as in
 * the strike picker and the order form.
 */
/**
 * Notional / premium at the **mark** price. The page's own leverage line
 * follows the order price (a property of this order), which is empty until a
 * price tier has a quote; market data describes the contract
 */
export function markLeverage(
  mark: number,
  settle: 'coin' | 'usd',
  spot: number,
): number | undefined {
  if (!(mark > 0)) return undefined;
  if (settle === 'coin') return 1 / mark;
  return spot > 0 ? spot / mark : undefined;
}

export function OptionMarketSummary({
  exchange,
  quote,
  asset,
  settle,
  spot,
  iv,
  delta,
  fmtSettle,
  basis = 'mark',
  priceSelect,
}: {
  exchange: ExchangeId;
  quote: OptionQuote;
  /** Underlying (BTC): the unit of volume and open interest */
  asset: string;
  settle: 'coin' | 'usd';
  spot: number;
  iv: string;
  delta: ReactNode;
  fmtSettle: (n: number) => string;
  /**
   * Which price the headline shows. In the chart sheet it follows the
   * chart's price basis, and the basis dropdown (`priceSelect`) takes the
   * headline label's place — one control naming both the big number and the
   * candles under it. Shown only where the exchange offers a choice (mark
   * candles); elsewhere the headline gets a plain label naming the price
   */
  basis?: 'mark' | 'last';
  priceSelect?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const stats = useOption24hStats(exchange, quote.ref.symbol).data;
  const mark = Number(quote.markPrice);
  const headline = basis === 'last' ? stats?.last : mark;
  const headlineUsd =
    headline === undefined
      ? undefined
      : settle === 'coin'
        ? headline * spot
        : headline;
  const change = stats?.change;
  // The host always hands over the basis dropdown, and the dropdown renders
  // nothing on Deribit (trade-price candles only) — so `priceSelect ?? label`
  // never fell back there: the headline showed the last price with no label
  // while the line under it said "mark price" (#1380 review). Decide here,
  // from the same capability the dropdown checks, so the two can't disagree
  const select = supportsOptionCandlePriceType(exchange, 'mark')
    ? priceSelect
    : undefined;
  const volumeBase = Number(quote.volume24h);
  const volumeUsd =
    spot > 0 && Number.isFinite(volumeBase) ? volumeBase * spot : undefined;
  const leverage = markLeverage(mark, settle, spot);
  const g = quote.greeks;
  const fmtStat = (n: number | undefined) =>
    n === undefined || !Number.isFinite(n) ? '—' : fmtSettle(n);
  const fmtBase = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) ? truncFixed(n, 2) : '—';
  };

  const row = (label: ReactNode, value: ReactNode) => (
    <div className='flex items-baseline justify-between gap-3'>
      <dt className='text-muted-foreground'>{label}</dt>
      <dd className='font-mono'>{value}</dd>
    </div>
  );

  return (
    <div className='border-border border-b px-3.5 pt-3 pb-1'>
      <div className='flex items-start justify-between gap-4'>
        <div className='min-w-0'>
          {select ?? (
            <div className='text-[11px] text-muted-foreground'>
              {basis === 'last'
                ? t('option-summary-last-price-label')
                : t('option-summary-mark-price')}
            </div>
          )}
          <div className='font-bold font-mono text-2xl leading-tight'>
            {fmtStat(headline)}
          </div>
          <div className='font-mono text-xs'>
            {settle === 'coin' && spot > 0 && headlineUsd !== undefined && (
              <span className='mr-2'>≈ ${truncFixed(headlineUsd, 2)}</span>
            )}
            {change !== undefined && (
              <span className={change >= 0 ? 'text-up' : 'text-down'}>
                {change >= 0 ? '+' : ''}
                {truncFixed(change * 100, 2)}%
              </span>
            )}
          </div>
          <div className='font-mono text-[11px] text-muted-foreground'>
            {basis === 'last'
              ? t('option-summary-mark-price-v', { price: fmtSettle(mark) })
              : t('option-summary-last-price', {
                  price: fmtStat(stats?.last),
                })}
          </div>
        </div>
        <dl className='grid shrink-0 gap-1 pt-1 text-[11px]'>
          {row(t('option-summary-high-24h'), fmtStat(stats?.high))}
          {row(t('option-summary-low-24h'), fmtStat(stats?.low))}
          {row(
            t('option-summary-volume-24h', { ccy: asset }),
            fmtBase(quote.volume24h),
          )}
          {row(
            t('option-summary-turnover-24h-usd'),
            // Notional at the index price (contracts in base × index), the
            // same reading as OKX's "24 小时额 (USD)" — not premium paid,
            // which would be orders of magnitude smaller
            volumeUsd === undefined
              ? '—'
              : volumeUsd.toLocaleString('en-US', {
                  maximumFractionDigits: 0,
                }),
          )}
        </dl>
      </div>
      {open && (
        <dl className='mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-[11px]'>
          {row(
            t('option-summary-open-interest', { ccy: asset }),
            fmtBase(quote.openInterest),
          )}
          {row(t('option-summary-index'), spot > 0 ? truncFixed(spot, 2) : '—')}
          {row('Delta', delta)}
          {row('Vega', g ? truncFixed(Number(g.vega), 1) : '—')}
          {row('Gamma', g ? truncFixed(Number(g.gamma), 4) : '—')}
          {row('Theta', g ? truncFixed(Number(g.theta), 0) : '—')}
          {row(t('option-summary-mark-iv'), iv)}
          {row(
            t('option-summary-leverage'),
            leverage !== undefined ? `${truncFixed(leverage, 2)}x` : '—',
          )}
        </dl>
      )}
      <button
        type='button'
        aria-expanded={open}
        aria-label={open ? t('option-summary-less') : t('option-summary-more')}
        onClick={() => setOpen((v) => !v)}
        className='tap-h mx-auto flex w-full items-center justify-center py-1 text-faint hover:text-foreground'
      >
        <ChevronDown
          size={16}
          className={
            open ? 'rotate-180 transition-transform' : 'transition-transform'
          }
        />
      </button>
    </div>
  );
}
