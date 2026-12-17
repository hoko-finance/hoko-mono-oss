import type { OptionPanelPosition } from '@hoko/schemas';
import { Cell } from '@/components/activity-layout';
import { useOptionWholeContracts } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { fmtMarkPx, fmtPx } from '@/lib/option-format';
import { optionPositionQtyText } from '@/lib/option-position-close';

/**
 * Position size as the editor header prints it, in the **same unit as the
 * body below** (the close-size cells, `closeQtyUnits`): 张 only where a lot
 * is a whole number of contracts, coin otherwise. Deribit reports
 * `contracts` too (1 contract = 1 coin, 0.1 lot), and printing that as
 * "0.1 张" above a body that says "0.1 BTC" read as two different sizes
 * (2026-11-13 demo test). Until the instrument rules arrive (cached 5 min,
 * usually already warm from the order panels) the old rule stands: 张 when
 * the position carries a contract count.
 */
function useOptionSizeText(p: OptionPanelPosition): string {
  return optionPositionQtyText(
    p,
    undefined,
    useOptionWholeContracts(p.ref.exchange, p.ref.symbol),
  );
}

/**
 * Position size / average entry / mark price at the head of the option
 * protection set editor. Same source and formatting as the position row;
 * PnL is left out — the editor is about trigger prices.
 *
 * Moved out of the per-order position dialog when #1492 stage 7 deleted it.
 *
 * Size comes first (2026-11-09 user request): the close-size cell below is
 * entered in 张 / coin, and the user sizes it against what they hold.
 *
 * `mb-3`: the box is the last thing in the dialog head, and the editor's
 * "止盈" (TP) heading starts right under it with no gap of its own — without
 * the margin the two read as one block (2026-11-20). Same gap as the perp
 * editor's summary (`PositionTpslSummary`).
 */
export function OptionPositionPriceSummary({
  position: p,
}: {
  position: OptionPanelPosition;
}) {
  const sizeText = useOptionSizeText(p);
  return (
    <div className='mt-2 mb-3 grid grid-cols-3 gap-2 rounded-md border border-input p-2.5'>
      <Cell label={t('positions-position-size')} value={sizeText} />
      <Cell label={t('perp-avg-entry-price')} value={fmtPx(p.entryPrice)} />
      <Cell label={t('positions-mark-price')} value={fmtMarkPx(p.markPrice)} />
    </div>
  );
}
