import { create } from 'zustand';

/**
 * Linked highlighting between order lines on the candle chart and the order
 * table below (#951): hover one side and the matching line / row on the other
 * side lights up.
 *
 * Used only by the perp Vela basic chart and the perp order table: options
 * and TradingView mode don't read it (unaffected). `source` records which side
 * initiated: only "the other side" lights up; the initiating side already has
 * its own hover style, and highlighting it again is noise.
 * Not persisted: purely transient state.
 */
interface OrderHoverState {
  /**
   * Order ids for the current hover (a group merged at the same price has as
   * many as it has orders)
   */
  ids: readonly string[];
  source: 'chart' | 'table' | null;
  set: (ids: readonly string[], source: 'chart' | 'table') => void;
  clear: (source: 'chart' | 'table') => void;
}

export const useOrderHover = create<OrderHoverState>((set, get) => ({
  ids: [],
  source: null,
  set: (ids, source) => set({ ids, source }),
  // Only clear what we initiated: the table's mouseleave shouldn't wipe a
  // hover that just started on the chart
  clear: (source) => {
    if (get().source === source) set({ ids: [], source: null });
  },
}));
