import { type InstrumentRef, isOptionListed } from '@hoko/schemas';
import { useNavigate } from 'react-router-dom';
import { parseOptionExpiryTs } from '@/lib/option-format';
import { usePerpExchangeChoice } from '@/lib/perp-orders';
import type { OptionExchangeId, ProCarryState } from '@/pages/options-pro';
import type { PerpCarryState } from '@/pages/perps';
import { useUiStore } from '@/stores/ui';

/**
 * Landing tab that can be specified from outside, shared by the bottom panels
 * of both trade pages. Only "当前仓位" (Current positions) is exposed: the
 * other tabs currently have no case of being navigated to from elsewhere.
 */
export type TradePanelTab = 'positions';

/**
 * "Go to the trade page carrying this contract".
 *
 * The position management page and the cross-product orders table both jump
 * to the two trade pages, and **just jumping isn't enough**: the trade page
 * lands on its own default contract (BTC for perps, the stored underlying for
 * options), and the user has to find the row they just saw again in a
 * dropdown of hundreds — especially for amending, where the point of jumping
 * is comparing against the order book; landing on the wrong contract makes the
 * jump pointless.
 *
 * Carrying follows the repo's existing `location.state` convention (see the
 * options-novice → options-pro jump): **mount-time initial value only**, not
 * written to the URL and not replayed. Each page keeps part of its selection
 * in the global store (perps' order exchange, options' underlying); that part
 * is written directly here, and state carries the page's own local selection.
 *
 * Writing the store has a side effect: after jumping from a Bitget position
 * row, the perp page's order exchange stays on Bitget. That's the same as the
 * user clicking the exchange switcher themselves, and exactly what they want
 * at that moment — they want the order book of the exchange that row is on.
 *
 * `panel` sets which tab the bottom panel lands on. Both pages' panels default
 * to "当前委托" (Open orders); jumping from a **position** row and landing on
 * orders makes the user look for it again (workbench position card, #234).
 */
export function useGoToTradePage(): (
  ref: InstrumentRef,
  opts?: { panel?: TradePanelTab },
) => void {
  const navigate = useNavigate();
  const setPerpExchange = usePerpExchangeChoice();
  const setAsset = useUiStore((s) => s.setAsset);

  return (ref, opts) => {
    const panel = opts?.panel;
    if (ref.marketType === 'perp') {
      setPerpExchange(ref.exchange);
      void navigate('/perps', {
        state: { symbol: ref.symbol, panel } satisfies PerpCarryState,
      });
      return;
    }
    // Options: the underlying lives in the global store (the pro carry doesn't
    // include it); without setting it, the carried expiry and strike land on a
    // different chain and the page only shows "这个档位报不出价" (no quote for
    // this strike)
    const [head = ''] = ref.symbol.split('-');
    const [asset] = head.split('_');
    if (asset && isOptionListed(ref.exchange, asset)) setAsset(asset);
    void navigate('/options/pro', {
      state: {
        exchange: ref.exchange as OptionExchangeId,
        settle: head.includes('_USD') ? 'usd' : 'coin',
        expiryTs: parseOptionExpiryTs(ref.symbol),
        strike: Number(ref.symbol.split('-')[2]),
        side: ref.symbol.split('-')[3] === 'P' ? 'put' : 'call',
        panel,
      } satisfies ProCarryState,
    });
  };
}
