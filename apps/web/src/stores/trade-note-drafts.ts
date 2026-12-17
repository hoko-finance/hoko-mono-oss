import type { TradeNoteDoc } from '@hoko/schemas';
import { create } from 'zustand';

/**
 * Unsent trade-reason drafts of the order forms (#1983), keyed by
 * `tradeNoteDraftKey` (market + account + instrument).
 *
 * A store rather than component state: the perp panel remounts on layout
 * switches (desktop / mobile sheet) and the option pages are left and
 * re-entered while shopping for a strike, and a reason typed before that
 * shouldn't vanish. **Not persisted** across a refresh (#1983 allows either):
 * a note is free text the user wrote about one specific trade, and leaving it
 * in localStorage on a shared or borrowed device after the tab is gone is a
 * worse surprise than retyping a few lines; a stale draft resurfacing days
 * later on the same symbol would also read as if it belonged to a new order.
 */
interface TradeNoteDraftState {
  drafts: Readonly<Record<string, TradeNoteDoc>>;
  /** null = drop the draft */
  set: (key: string, doc: TradeNoteDoc | null) => void;
  /**
   * Drops the draft only if it is still `sent` (by reference): the user may
   * have edited it while the order was in flight, and that newer text is
   * meant for the next order, not swallowed by the previous ack
   */
  clearIfSent: (key: string, sent: TradeNoteDoc) => void;
}

export const useTradeNoteDrafts = create<TradeNoteDraftState>((set, get) => ({
  drafts: {},
  set: (key, doc) => {
    const { [key]: _old, ...rest } = get().drafts;
    set({ drafts: doc ? { ...rest, [key]: doc } : rest });
  },
  clearIfSent: (key, sent) => {
    if (get().drafts[key] === sent) get().set(key, null);
  },
}));

/**
 * The draft slot of one order form.
 *
 * - perps: account + symbol — one reason per contract.
 * - options: account + **underlying** (`BTC`), not the contract: the novice
 *   match swaps contracts as the budget / tier changes and the pro page as
 *   strikes are browsed, while the reason ("expecting a breakout above
 *   100k") is about the underlying. Novice and pro share the slot, so the
 *   "open in pro view" hop keeps what was written.
 *
 * `account` falls back to the exchange id while no trading account is
 * resolved (the server does the same: no account = the exchange's default).
 */
export function tradeNoteDraftKey(
  market: 'perp' | 'option',
  account: string,
  instrument: string,
): string {
  return `${market}:${account}:${instrument}`;
}
