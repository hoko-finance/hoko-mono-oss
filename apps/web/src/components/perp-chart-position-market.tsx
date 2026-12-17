import { cn } from '@hoko/ui';
import { useRef } from 'react';
import { toast } from 'react-toastify';
import { ConfirmDetail } from '@/components/confirm-detail';
import { ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { exchangeName } from '@/lib/exchanges';
import { decStr, fmtSize } from '@/lib/perp-format';
import {
  isDeterministicPerpReject,
  usePerpIdempotencyKey,
  usePlacePerpOrder,
} from '@/lib/perp-orders';
import { toastPerpPlaced } from '@/lib/perp-place-toast';
import { fmtPrice } from '@/lib/price-format';
import { useCreatePerpAdhocTemplate } from '@/lib/tpsl-templates';
import { tradeAccountLabel } from '@/lib/trade-account';
import { tradeEnvLabel } from '@/lib/trade-env-label';
import { useSlippagePct } from '@/lib/trade-prefs';
import {
  draftMargin,
  draftRiskBlock,
  draftRiskState,
  marginText,
} from '@/lib/vela/draft-risk';
import { draftTpslTemplate } from '@/lib/vela/draft-tpsl';
import {
  marketRefusal,
  type PositionTool,
  positionTpsl,
} from '@/lib/vela/position-order';
import type { QuickTradeForm } from '@/lib/vela/quick-trade-bridge';
import { useQuickTradeSizing } from '@/lib/vela/quick-trade-sizing';

/** The sizing hook wants a popover size; this order never reads it */
const NO_QTY = { kind: 'input', value: '' } as const;

/**
 * "市价开多 / 市价开空" from the long / short position drawing (#2077,
 * position-order.ts says which prices offer it). Always a dialog (user,
 * 2026-12-08): there's no line to confirm on, and the quick-order switch
 * that skips the ⊕ dialog is about picking a price, not about opening at
 * market from a drawing.
 *
 * - Size: the drawing's loss ÷ |last price − stop|, on the lot — measured
 *   from where it fills, not from the drawn entry: chasing above the entry
 *   would otherwise lose more than the drawing says at the stop;
 * - Legs: the drawing's stop and target as a one-off strategy, the same
 *   one a draft line carries (`draftTpslTemplate`). The server anchors a
 *   market order's legs on the **mark price** (perp-order.ts,
 *   `tpslAnchorPrice` with no limit), so the change % is worked out from
 *   the mark the order panel shows — the legs land on the drawn prices,
 *   off by however far the mark moves before the server reads it (its
 *   ticker cache is 1.5s);
 * - Checked again on Confirm (the dialog can sit open while the price
 *   moves): past the stop / target or beyond the slippage → a toast and
 *   nothing placed. If the strategy can't be saved nothing is placed — an
 *   order without the stop the user drew is worse than no order.
 *
 * `mutateAsync`, never `mutate` callbacks (StrictMode drops those, #1049).
 */
export function ChartPositionMarket({
  exchange,
  symbol,
  tool,
  onClose,
}: {
  exchange: QuickTradeForm['exchange'];
  symbol: string;
  tool: PositionTool;
  onClose: () => void;
}) {
  const { side } = tool;
  const sizing = useQuickTradeSizing({
    exchange,
    symbol,
    qty: NO_QTY,
    order: { kind: 'market' },
    minFallback: true,
  });
  const {
    form,
    inst,
    base,
    quote,
    simulated,
    account,
    accountId,
    lastPrice,
    leverage,
    marginMode,
    qtyDp,
    lotSize,
    minSize,
  } = sizing;
  const slippagePct = useSlippagePct();
  const tick = inst?.tickSize;
  const lev = side === 'buy' ? leverage.long : leverage.short;
  const tpsl = inst ? positionTpsl(tool, tick) : undefined;
  const state =
    tpsl && lastPrice > 0
      ? draftRiskState({
          side,
          anchor: lastPrice,
          tpsl,
          sizing: { lossAmount: tool.lossAmount },
          leverage: lev,
          grid: { lotSize, qtyDp },
          feeRate: sizing.lossFeeRate,
        })
      : undefined;
  const qty = state?.qty;
  const loading =
    !form?.leverageSynced ||
    !inst ||
    !sizing.accountReady ||
    !sizing.maxOpenReady;
  const block =
    sizing.commonBlock ??
    (inst && !tpsl ? t('perp-chart-position-order-invalid') : undefined) ??
    marketRefusal(tool, lastPrice > 0 ? lastPrice : undefined, slippagePct) ??
    (state
      ? draftRiskBlock({
          state,
          marginMode,
          minSize,
          maxQty: sizing.maxFor(side),
          base,
        })
      : undefined);

  const place = usePlacePerpOrder();
  const createTpsl = useCreatePerpAdhocTemplate();
  const pending = place.isPending || createTpsl.isPending;
  const idem = usePerpIdempotencyKey([
    'chart-position-market',
    exchange,
    accountId,
    symbol,
    side,
    qty ?? '',
    marginMode,
    leverage,
    tpsl?.sl ?? '',
    tpsl?.tp?.[0]?.price ?? '',
  ]);

  const submitted = useRef(false);
  const submit = async () => {
    if (submitted.current || block || loading || !tpsl || !qty) return;
    // The price moved while the dialog was open: the same checks as the menu
    const why = marketRefusal(tool, lastPrice, slippagePct);
    if (why) {
      toast.info(why);
      onClose();
      return;
    }
    const mark = form?.markPrice && form.markPrice > 0 ? form.markPrice : 0;
    if (!(mark > 0)) {
      toast.error(t('perp-chart-position-order-none'));
      return;
    }
    submitted.current = true;
    let templateId: string;
    try {
      templateId = (
        await createTpsl.mutateAsync(
          draftTpslTemplate(
            { side, kind: 'limit' },
            tpsl,
            mark,
            Number(tick) || 0,
          ),
        )
      ).id;
    } catch (e) {
      toast.error(
        t('perp-loss-tpsl-failed', { v0: String((e as Error).message) }),
      );
      onClose();
      return;
    }
    try {
      const r = await place.mutateAsync({
        idempotencyKey: `${idem.key}-${side}`,
        exchange,
        accountId,
        symbol,
        side,
        type: 'market',
        quantity: decStr(Number(qty), qtyDp || 8),
        marginMode,
        leverage: lev,
        templateId,
      });
      toastPerpPlaced(r, { side, reducing: false, base });
      idem.reset();
    } catch (e) {
      toast.error(String((e as Error).message));
      // Deterministic rejects get a new key (ackUnknown doesn't, so a retry
      // can't become a duplicate order)
      if (isDeterministicPerpReject(e as Error)) idem.reset();
    }
    onClose();
  };

  const label = t(
    side === 'buy'
      ? 'perp-chart-position-order-buy-market'
      : 'perp-chart-position-order-sell-market',
  );
  const q = Number(qty);
  const margin = draftMargin(q, lastPrice, lev);
  const rows: [string, string][] = [
    [
      t('perp-quick-row-account'),
      `${exchangeName(exchange)}${account ? ` · ${tradeAccountLabel(account)}` : ''} · ${tradeEnvLabel(simulated)}`,
    ],
    [t('order-contract'), symbol],
    [t('perp-quick-row-type'), label],
    [
      t('order-quantity'),
      t('perp-chart-pick-loss-size-v0-v1', {
        v0: `${q > 0 ? fmtSize(q) : '—'} ${base}`,
        v1: `${Number(tool.lossAmount.toFixed(2))} ${quote}`,
      }),
    ],
    [
      t('perp-quick-row-margin'),
      `${marginMode === 'cross' ? t('positions-cross') : t('positions-isolated')} · ${lev}x${margin === undefined ? '' : ` · ${marginText(margin, quote)}`}`,
    ],
    [
      t('perp-chart-position-order-row-entry'),
      `${fmtPrice(tool.entry, tick)} ${quote}`,
    ],
    [
      t('perp-last-price'),
      lastPrice > 0 ? `${fmtPrice(lastPrice, tick)} ${quote}` : '—',
    ],
    ...(tpsl
      ? ([
          [
            t('perp-chart-position-order-row-tp'),
            `${fmtPrice(Number(tpsl.tp?.[0]?.price), tick)} ${quote}`,
          ],
          [
            t('perp-chart-position-order-row-sl'),
            `${fmtPrice(Number(tpsl.sl), tick)} ${quote}`,
          ],
        ] satisfies [string, string][])
      : []),
  ];

  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className='flex flex-col gap-3 p-4'>
        <div className='font-semibold text-sm'>
          {t('perp-chart-position-order-confirm-v0', { v0: label })}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('perp-chart-position-order-market-hint')}
        </div>
        <ConfirmDetail rows={rows} />
        {block && !loading ? (
          <div className='text-[11px] text-destructive'>{block}</div>
        ) : null}
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
          >
            {t('order-cancel')}
          </button>
          <button
            type='button'
            disabled={Boolean(block) || pending || loading || !qty}
            onClick={() => void submit()}
            className={cn(
              'flex-1 rounded-lg py-2.5 font-bold text-sm text-white hover:brightness-110 disabled:opacity-60',
              side === 'buy' ? 'bg-up' : 'bg-down',
            )}
          >
            {label}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
