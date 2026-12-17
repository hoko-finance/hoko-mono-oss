import type { PortfolioPositionRow } from '@hoko/schemas';
import { useState } from 'react';
import { ClosePerpPositionDialog } from '@/components/close-perp-position-dialog';
import { ClosePositionDialog } from '@/components/close-position-dialog';
import { DisabledHint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { useOptionOpenOrders } from '@/components/option-activity-panel';
import { OptionCloseAllDetail } from '@/components/option-close-all-detail';
import { useOptionWholeContracts } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { exchangeName } from '@/lib/exchanges';
import {
  type CloseOptionPositionRequest,
  useCloseOptionPosition,
} from '@/lib/option-orders';
import {
  optionMarketCloseVars,
  pendingCloseBaseQty,
  pendingCloseOrders,
} from '@/lib/option-position-close';
import { PERP_TRADE_EXCHANGES } from '@/lib/perp-orders';

/**
 * **In-place close** entry for position rows on the position management page.
 *
 * ## Why close can live on this page but amend can't
 * This page has everything both close dialogs need: the perp one only needs
 * tick/lot (`/perps/instrument`) plus the position's own `markPrice`; the
 * option one needs the order book, which is fetched per contract on demand
 * (`useOptionBook`) and doesn't depend on the trading page's market bar.
 * **Amend** is what genuinely needs the trading page — it fills in a new
 * price against the order book, see the comment in `activity-tables.tsx`.
 *
 * This page is the only place that can sort by "距爆仓距离" (distance to
 * liquidation). Seeing a row 4% from liquidation yet only being able to click
 * a link away, then find it again among dozens of rows on another page, is the
 * action this page most needed to close the loop on and didn't.
 *
 * ## Narrowed by exchange
 * This page is a merged view of **all bound accounts**, including exchanges
 * the order path isn't wired to at all (perps only OKX/Bitget, options only
 * OKX/Deribit). Rows not on the list get an explanatory note instead of a
 * button — a button that is bound to fail is worse than none.
 */

/**
 * Exchanges where options can be canceled/amended/closed (same definition as
 * ACTIONABLE_EXCHANGES in option-activity-panel)
 */
const OPTION_ACTIONABLE: readonly string[] = ['okx', 'deribit'];

const BTN =
  'tap-h rounded border border-input px-2.5 py-1 text-[11px] text-muted-foreground hover:border-destructive/60 hover:text-destructive disabled:opacity-60';
const BTN_DANGER =
  'tap-h rounded border border-destructive/60 px-2.5 py-1 text-[11px] font-semibold text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-60';

function NotActionable({ exchange }: { exchange: string }) {
  return (
    <span className='text-[11px] text-faint'>
      {t('positions-v0-positions-view-only-here-manage', {
        v0: exchangeName(exchange),
      })}
    </span>
  );
}

function PerpActions({ row }: { row: PortfolioPositionRow }) {
  const [closing, setClosing] = useState(false);
  if (!PERP_TRADE_EXCHANGES.includes(row.exchange)) {
    return <NotActionable exchange={row.exchange} />;
  }
  return (
    <>
      <button type='button' onClick={() => setClosing(true)} className={BTN}>
        {t('positions-close-reduce')}
      </button>
      {closing && (
        <ClosePerpPositionDialog
          position={{ ...row.position, accountId: row.accountId }}
          exchange={row.exchange}
          simulated={row.simulated}
          onClose={() => setClosing(false)}
        />
      )}
    </>
  );
}

function OptionActions({ row }: { row: PortfolioPositionRow }) {
  // The position snapshot carries no account; the row does (#830: close must
  // be sent with this row's account)
  const p = { ...row.position, accountId: row.accountId };
  const close = useCloseOptionPosition();
  /**
   * In-flight orders must be the **complete set** (the hook pages through the
   * cursor itself), not this page's paginated orders-tab data: undercounting
   * the closable qty would place orders exceeding the position, rejected by
   * the exchange with 51018; overcounting makes the user think there's still
   * something to close. Same query key as the option panel, so the two don't
   * each fetch separately.
   */
  const orders = useOptionOpenOrders().data?.orders ?? [];
  const [closingOpen, setClosingOpen] = useState(false);
  /**
   * Market close-all: the target is stored together with the order params
   * **computed at the moment of the click**; the confirm dialog doesn't
   * recompute
   */
  const [closeAll, setCloseAll] = useState<{
    qtyText: string;
    vars: CloseOptionPositionRequest;
  } | null>(null);
  const [closeAllOpen, setCloseAllOpen] = useState(false);
  const whole = useOptionWholeContracts(p.ref.exchange, p.ref.symbol);

  if (!OPTION_ACTIONABLE.includes(row.exchange)) {
    return <NotActionable exchange={row.exchange} />;
  }

  const pendingBase = pendingCloseBaseQty(p, orders);
  // Float residue converges at qty precision: fully used counts as all of it
  // placed, leaving nothing to market-close
  const fullyPending =
    pendingBase > 0 && Number(p.quantity) - pendingBase < 1e-12;

  return (
    <>
      <button
        type='button'
        disabled={close.isPending}
        onClick={() => setClosingOpen(true)}
        className={BTN}
      >
        {t('positions-close')}
      </button>
      {/* Direct: no dialog, no quantity prompt — a click immediately closes the
          closable position against the order book. Same pair of entries as
          the option panel — offering only the limit one would leave users in
          a hurry to exit without a way out on this page */}
      <DisabledHint
        text={
          fullyPending
            ? t('positions-full-size-already-working-close-orders')
            : undefined
        }
      >
        <button
          type='button'
          disabled={close.isPending || fullyPending}
          onClick={() => {
            setCloseAll(optionMarketCloseVars(p, pendingBase, whole));
            setCloseAllOpen(true);
          }}
          className={BTN_DANGER}
        >
          {close.isPending && close.variables?.execution === 'market'
            ? t('positions-closing')
            : t('perp-close-all-market')}
        </button>
      </DisabledHint>

      {closingOpen && (
        <ClosePositionDialog
          position={p}
          exchangeName={exchangeName(row.exchange)}
          pendingOrders={pendingCloseOrders(p, orders)}
          close={close}
          onClose={() => setClosingOpen(false)}
        />
      )}

      {closeAllOpen && (
        <ModalSheet
          onClose={() => {
            // Can't close while the close request is in flight, so the user
            // doesn't think it was canceled
            if (!close.isPending) setCloseAllOpen(false);
          }}
          closable={!close.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-close-whole-position-market')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('option-closes-closable-size-against-book-right')}
            </div>
            {closeAll && <OptionCloseAllDetail position={p} close={closeAll} />}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setCloseAllOpen(false)}
                disabled={close.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('perp-not-now')}
              </button>
              <button
                type='button'
                disabled={close.isPending}
                onClick={() => {
                  if (!closeAll) return;
                  close.mutate(closeAll.vars, {
                    onSuccess: () => setCloseAllOpen(false),
                  });
                }}
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {close.isPending ? t('positions-closing') : t('perp-close-all')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </>
  );
}

export function PositionRowActions({ row }: { row: PortfolioPositionRow }) {
  const mt = row.position.ref.marketType;
  if (mt === 'perp') return <PerpActions row={row} />;
  if (mt === 'option') return <OptionActions row={row} />;
  // Spot has no "平仓" (Close) action (selling is an ordinary order), so no
  // button
  return null;
}
