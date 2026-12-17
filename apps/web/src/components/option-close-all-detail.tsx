import type { Position } from '@hoko/schemas';
import { ConfirmDetail } from '@/components/confirm-detail';
import { useOptionInstrument, useOptionQuote } from '@/hooks/use-option-market';
import { parseOptionSymbol } from '@/lib/option-format';
import type { CloseOptionPositionRequest } from '@/lib/option-orders';
import { optionCloseDetailRows } from '@/lib/option-position-close';

/**
 * Summary of the option "市价全平" (Market close all) confirm dialog, with the
 * coin-margined Est. PnL's `≈ $` reference (`approxPnlUsdText`).
 *
 * A component of its own so the index price is fetched only while a confirm
 * dialog is open: both callers (the option panel, the position management
 * rows) render one row per position, and a quote hook per row would follow
 * every position's expiry chain all the time. USD-margined positions pass no
 * instrument to the quote hook (nothing to convert, nothing fetched). Until
 * the quote arrives (or if it never does) the rows are the plain coin ones.
 */
export function OptionCloseAllDetail({
  position: p,
  close,
}: {
  position: Position;
  close: { qtyText: string; vars: CloseOptionPositionRequest };
}) {
  const coin = parseOptionSymbol(p.ref.symbol).unit !== 'USD';
  const instQ = useOptionInstrument(p.ref.exchange, p.ref.symbol);
  const quoteQ = useOptionQuote(
    p.ref.exchange,
    p.ref.symbol,
    coin ? instQ.data?.option : undefined,
  );
  const spot = Number(quoteQ.data?.underlyingPrice);
  return (
    <ConfirmDetail
      rows={optionCloseDetailRows(p, close, spot > 0 ? spot : undefined)}
    />
  );
}
