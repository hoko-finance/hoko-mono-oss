import { type ReactNode, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/i18n';
import { fmtPrice } from '@/lib/price-format';
import {
  type DraftSlEstimate,
  type DraftTpEstimate,
  estimateDraftSlCost,
  estimateDraftTpProfit,
} from '@/lib/vela/draft-sl-estimate';
import {
  draftLegKey,
  draftLegOfKey,
  draftRatioText,
} from '@/lib/vela/draft-tpsl';
import type { LabelAnchor } from '@/lib/vela/perp-vela-chart';
import type { PriceBand } from '@/lib/vela/pick-orders';
import type { ChartPick } from './perp-chart-pick-order';
import { EstRow, feeRateText, PriceTagPopover } from './perp-chart-tpsl-pnl';

const SL_KEY = draftLegKey({ leg: 'sl' });

/**
 * Hovering a draft line's SL price tag (#1826) shows what that stop costs
 * all in: the loss before fees, both fees, and — on a stop limit only — the
 * most the entry can slip (calculation and decisions in
 * lib/vela/draft-sl-estimate.ts). Same card and placement as #1044's TP/SL
 * popover. Desktop mouse only, like the draft line itself; with the preset
 * on or off alike — the size is whatever the draft would send.
 *
 * A TP tier's price tag shows the mirror (user, 2026-12-07): what that tier
 * earns, on its share of the size, after the same fees and slippage
 * (`estimateDraftTpProfit`).
 */
export function useChartDraftSlCost({
  draft,
  qty,
  exchange,
  feeRate,
  tick,
  slippagePct,
  band,
  busy,
}: {
  draft: ChartPick | undefined;
  /** The size the draft would send (base); undefined / 0 = no popover */
  qty: number | undefined;
  exchange: string | undefined;
  /** The account's real taker rate (#2225); undefined = default tier */
  feeRate?: number | undefined;
  tick: string | undefined;
  slippagePct: number;
  band: PriceBand | undefined;
  /**
   * A leg or the draft line is being dragged: the popover would quote the
   * SL / anchor from before the drag, so it stays hidden
   */
  busy: boolean;
}): {
  hover: (key: string | undefined, anchor?: LabelAnchor) => void;
  popover: ReactNode;
} {
  const [at, setAt] = useState<{ key: string; anchor: LabelAnchor } | null>(
    null,
  );
  const sl = draft?.tpsl?.sl;
  const slEst = useMemo(
    () =>
      draft && !draft.confirmed && sl !== undefined && exchange
        ? estimateDraftSlCost({
            order: draft.order,
            anchor: Number(draft.price),
            sl: Number(sl),
            qty,
            exchange,
            feeRate,
            tick,
            slippagePct,
            band,
          })
        : undefined,
    [draft, sl, qty, exchange, feeRate, tick, slippagePct, band],
  );
  /** The hovered TP tier (by its line key), while it's still on the draft */
  const ref = at ? draftLegOfKey(at.key) : undefined;
  const tier =
    ref?.leg === 'tp'
      ? draft?.tpsl?.tp?.find((x) => x.id === ref.id)
      : undefined;
  const tpEst =
    tier && draft && !draft.confirmed && exchange
      ? estimateDraftTpProfit({
          order: draft.order,
          anchor: Number(draft.price),
          tp: Number(tier.price),
          ratio: Number(tier.ratio),
          qty,
          exchange,
          feeRate,
          tick,
          slippagePct,
          band,
        })
      : undefined;
  const hover = (key: string | undefined, anchor?: LabelAnchor) =>
    setAt((cur) =>
      key && anchor && (key === SL_KEY || draftLegOfKey(key)?.leg === 'tp')
        ? { key, anchor }
        : cur === null
          ? cur
          : null,
    );
  const body =
    !at || busy ? null : at.key === SL_KEY ? (
      slEst && sl !== undefined ? (
        <DraftSlCostRows est={slEst} sl={Number(sl)} tick={tick} />
      ) : null
    ) : tpEst && tier ? (
      <DraftTpProfitRows
        est={tpEst}
        tp={Number(tier.price)}
        share={draftRatioText(tier.ratio)}
        tick={tick}
      />
    ) : null;
  const popover =
    at && body
      ? createPortal(
          <PriceTagPopover anchor={at.anchor}>{body}</PriceTagPopover>,
          document.body,
        )
      : null;
  return { hover, popover };
}

function DraftSlCostRows({
  est,
  sl,
  tick,
}: {
  est: DraftSlEstimate;
  sl: number;
  tick: string | undefined;
}) {
  const rate = feeRateText(est.feeRate);
  return (
    <>
      <div className='mb-1.5 font-medium'>
        {t('perp-chart-draft-sl-cost-title', { price: fmtPrice(sl, tick) })}
      </div>
      <div className='flex flex-col gap-1'>
        <EstRow
          label={t('perp-chart-draft-sl-cost-loss')}
          value={-est.loss}
          tone
        />
        <EstRow
          label={t('perp-chart-draft-sl-cost-open-fee', { rate })}
          value={-est.openFee}
        />
        <EstRow
          label={t('perp-chart-tpsl-pnl-fee', { rate })}
          value={-est.closeFee}
        />
        {est.slippage !== undefined && (
          <EstRow
            label={t('perp-chart-draft-sl-cost-slippage')}
            value={-est.slippage}
          />
        )}
        <EstRow
          label={t('perp-chart-draft-sl-cost-total')}
          value={-est.total}
          strong
          tone
        />
      </div>
      {/* No "the fill may slip" note here (unlike #1044): only the stop
          limit's slippage is ours to quote, and it's a row (issue #1826) */}
      {est.feeDefault && (
        <div className='mt-1.5 text-[10px] text-faint leading-snug'>
          {t('perp-chart-tpsl-pnl-default-fee')}
        </div>
      )}
    </>
  );
}

function DraftTpProfitRows({
  est,
  tp,
  share,
  tick,
}: {
  est: DraftTpEstimate;
  tp: number;
  /** A tier's share ("50"), absent for a single full TP */
  share: string | undefined;
  tick: string | undefined;
}) {
  const rate = feeRateText(est.feeRate);
  const price = fmtPrice(tp, tick);
  return (
    <>
      <div className='mb-1.5 font-medium'>
        {share
          ? t('perp-chart-draft-tp-profit-title-share', { price, share })
          : t('perp-chart-draft-tp-profit-title', { price })}
      </div>
      <div className='flex flex-col gap-1'>
        <EstRow
          label={t('perp-chart-draft-tp-profit-gain')}
          value={est.profit}
          tone
        />
        <EstRow
          label={t('perp-chart-draft-sl-cost-open-fee', { rate })}
          value={-est.openFee}
        />
        <EstRow
          label={t('perp-chart-tpsl-pnl-fee', { rate })}
          value={-est.closeFee}
        />
        {est.slippage !== undefined && (
          <EstRow
            label={t('perp-chart-draft-sl-cost-slippage')}
            value={-est.slippage}
          />
        )}
        <EstRow
          label={t('perp-chart-draft-sl-cost-total')}
          value={est.total}
          strong
          tone
        />
      </div>
      {est.feeDefault && (
        <div className='mt-1.5 text-[10px] text-faint leading-snug'>
          {t('perp-chart-tpsl-pnl-default-fee')}
        </div>
      )}
    </>
  );
}
