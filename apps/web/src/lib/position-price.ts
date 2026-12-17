import type { MarketType, PositionCloseRow } from '@hoko/schemas';
import { fmtPx, parseOptionSymbol } from './option-format';
import { fmtUsd } from './perp-format';

/**
 * Prices on the position management page are shown in their **quote unit**
 * (#778).
 *
 * The open / close price of a coin-margined option (`BTC-…`) is **a premium in
 * the underlying coin** (0.0215 BTC). It used to go through `fmtUsd` and print
 * as `$0.02` — a 0.0215 BTC option looked like two cents, and opening at
 * 0.0215 and closing at 0.0205 read as "$0.02 → $0.02, no gain no loss". The
 * unit check shares its source with the options panel (`parseOptionSymbol`:
 * coin-margined → underlying coin, `_USD` family → USD); no separate
 * derivation here.
 */
export function fmtInstrumentPrice(
  ref: { marketType: MarketType; symbol: string },
  v: string | undefined,
): string {
  if (v === undefined) return '—';
  if (ref.marketType === 'option') {
    const { unit } = parseOptionSymbol(ref.symbol);
    if (unit !== 'USD') return `${fmtPx(v)} ${unit}`;
  }
  return fmtUsd(v);
}

/**
 * The "平仓价" (close price) of settlement rows is unified to **the USD index
 * price at settlement**.
 *
 * The stored `closePrice` has a different basis per exchange; printing it as is
 * would put $83,933 and 0 BTC in the same column: OKX bill `px` is the
 * settlement index (#774, checked against production data); Deribit ledger
 * `price` is the settlement value in coin, 0 when expiring OTM. So prefer the
 * rate recorded at conversion time, `pnlUsdRate` (which is the settlement
 * index), falling back to OKX's `closePrice`; when Deribit has neither, return
 * undefined and the page shows "—" instead of printing a coin-denominated 0 as
 * an index.
 */
export function settlementIndexPrice(r: PositionCloseRow): string | undefined {
  if (r.pnlUsdRate) return r.pnlUsdRate;
  return r.exchange === 'okx' ? r.closePrice : undefined;
}

/**
 * Close price for review rows: settlement rows show the settlement index
 * (USD), everything else follows the quote unit
 */
export function fmtClosePrice(r: PositionCloseRow): string {
  if (r.closeKind === 'settlement' && r.marketType === 'option') {
    const idx = settlementIndexPrice(r);
    return idx === undefined ? '—' : fmtUsd(idx);
  }
  return fmtInstrumentPrice(r, r.closePrice);
}
