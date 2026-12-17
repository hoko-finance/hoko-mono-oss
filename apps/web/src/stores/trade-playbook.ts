import { create } from 'zustand';

/**
 * Trade playbook window state (#2083): whether it's open, which playbook it
 * shows, and (#2084) which container it sits in on a wide screen. In a
 * store rather than the panel's own state because more than one thing
 * drives it — the chart toolbar buttons (basic chart and TradingView), the
 * chart's rebindable key, and the dock / float toggle in the panel's title
 * bar — and they must agree on "open" and on the selection.
 *
 * `open` is not persisted: a playbook window popping open by itself on
 * page load would cover the chart. `view` is, per device (a laptop may want
 * the window, a big monitor the column); the floating box and the docked
 * width are kept by their own containers (playbook-float-rect.ts,
 * playbook-dock-width.ts), not here.
 */

/**
 * The container the panel sits in on a wide screen: a floating window, or
 * a column docked to the right of the chart. The small-screen chart page
 * always uses a bottom sheet whatever this says, and a desktop chart area
 * too narrow for a column falls back to the window — without changing the
 * stored choice, so widening the window brings the column back
 */
export type PlaybookView = 'float' | 'dock';

export const PLAYBOOK_VIEW_KEY = 'hoko-playbook-view:v1';

/** The stored container; the window when there's none (the default) */
export function readPlaybookView(): PlaybookView {
  try {
    return localStorage.getItem(PLAYBOOK_VIEW_KEY) === 'dock'
      ? 'dock'
      : 'float';
  } catch {
    // Storage disabled (private mode, blocked cookies): the default
    return 'float';
  }
}

function writePlaybookView(view: PlaybookView): void {
  try {
    localStorage.setItem(PLAYBOOK_VIEW_KEY, view);
  } catch {
    // Not kept across reloads, nothing else lost
  }
}

export interface TradePlaybookState {
  open: boolean;
  /**
   * The playbook shown; null = none chosen yet (the panel then picks the
   * most recently edited one). Kept while closed, so reopening comes back
   * to it
   */
  playbookId: string | null;
  view: PlaybookView;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  select: (id: string | null) => void;
  /** Also remembered on this device for the next page load */
  setView: (view: PlaybookView) => void;
}

export const useTradePlaybookStore = create<TradePlaybookState>((set) => ({
  open: false,
  playbookId: null,
  view: readPlaybookView(),
  setOpen: (open) => set({ open }),
  toggle: () => set((s) => ({ open: !s.open })),
  select: (playbookId) => set({ playbookId }),
  setView: (view) => {
    writePlaybookView(view);
    set({ view });
  },
}));
