import type { PerpMarginMode } from '@hoko/schemas';
import { useEffect, useState } from 'react';
import {
  PerpLeverageDialog,
  type PerpLeverageSides,
} from '@/components/perp-leverage-dialog';
import { t } from '@/i18n';
import type { useWindowForm } from '@/lib/markets/window-form';
import { perpAvailableMargin } from '@/lib/perp-max-open';
import { usePerpAccount, usePerpInstrument } from '@/lib/perp-orders';
import { decimalsOf } from '@/lib/price-format';
import { useTradeAccountId } from '@/lib/trade-account';
import type { QuickTradeForm } from '@/lib/vela/quick-trade-bridge';

/**
 * The perps page's leverage dialog for a 「行情」 window whose contract has no
 * leverage set on the exchange: opened by the order that needed it. Nothing
 * is picked for the user: an unset side starts at 1x, and only confirming
 * writes to the exchange.
 *
 * Read once more on opening, like the panel's own button does: the last read
 * may be a minute old and the user may have just set it in the exchange's
 * app. The editor waits for it and starts from what it says; a later re-read
 * (the retry while unset) doesn't take the draft away.
 */
export function MarketsLeverageDialog({
  form,
  marginMode,
  unset,
  leverageQ,
  onConfirm,
  onClose,
}: {
  form: QuickTradeForm;
  marginMode: PerpMarginMode;
  /** Still unset: false once a re-read finds it, and the note goes */
  unset: boolean;
  leverageQ: ReturnType<typeof useWindowForm>['leverageQ'];
  onConfirm: (next: PerpLeverageSides) => void;
  onClose: () => void;
}) {
  const { exchange, symbol, base } = form;
  const accountId = useTradeAccountId(exchange);
  const account = usePerpAccount(exchange).data;
  const inst = usePerpInstrument(exchange, symbol).data;
  const [checked, setChecked] = useState(false);
  const { refetch } = leverageQ;
  useEffect(() => {
    let gone = false;
    void refetch().finally(() => {
      if (!gone) setChecked(true);
    });
    return () => {
      gone = true;
    };
  }, [refetch]);
  return (
    <PerpLeverageDialog
      exchange={exchange}
      accountId={accountId}
      symbol={symbol}
      marginMode={marginMode}
      value={form.leverage}
      perSide={checked ? leverageQ.data?.perSide === true : undefined}
      perSideKnown={leverageQ.data?.perSide !== undefined}
      maxLeverage={inst?.perp?.maxLeverage ?? 0}
      availableMargin={perpAvailableMargin(account, marginMode)}
      price={form.lastPrice}
      markPrice={form.markPrice}
      // No size box on this page
      quantity={0}
      base={base}
      tickSize={inst?.tickSize}
      lotSize={Number(inst?.lotSize) > 0 ? Number(inst?.lotSize) : 0}
      qtyDp={decimalsOf(inst?.lotSize)}
      note={
        unset
          ? t('perp-leverage-not-set-v0', {
              v0: t(
                marginMode === 'cross'
                  ? 'positions-cross'
                  : 'positions-isolated',
              ),
            })
          : undefined
      }
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}
