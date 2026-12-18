import {
  type CandlePriceType,
  type ChartInterval,
  chartInterval,
  type OptionCandlePriceType,
  type OptionUnderlying,
} from '@hoko/schemas';
import { useMemo } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { TV_AVAILABLE } from '@/lib/chart-edition';
import { DEFAULT_PAGE_SIZE, isPageSize } from '@/lib/page-size';
import {
  resolveSessionMode,
  type SessionMode,
  type StoredSession,
  storedSessionOf,
} from '@/lib/vela/chart-session';
import {
  type DrawingTemplates,
  resolveDrawingTemplates,
  sameDrawingTemplates,
} from '@/lib/vela/drawing-templates';
import {
  type IndicatorPresets,
  resolveIndicatorPresets,
  sameIndicatorPresets,
} from '@/lib/vela/indicator-presets';
import type {
  SessionShadeKey,
  SessionShades,
} from '@/lib/vela/session-shading';
import {
  resolveShortcutOverrides,
  type ShortcutOverrides,
  sameShortcutOverrides,
} from '@/lib/vela/shortcut-overrides';
import {
  approxTimeframeMs,
  type ChartTimeframe,
  NATIVE_TIMEFRAMES,
  timeframeSpec,
} from '@/lib/vela/timeframes';

/**
 * Global UI state: theme (dark/light), selected underlying, page size for
 * paginated lists.
 * The UI language isn't here: it must be readable at module load time
 * (module-level copy tables everywhere), and switching reloads the whole
 * page, so the store's reactivity is no use — see i18n/lang.ts.
 * Binding state isn't kept here; the real data is in @/lib/exchange-accounts
 * (GET /exchange-accounts).
 * Design spec: the internal design handoff package design_handoff_hoko_ui
 * (State Management section).
 */
interface UiState {
  theme: 'dark' | 'light';
  /**
   * Currently selected option underlying. Exchanges offer different
   * underlyings (OPTION_SETTLES_BY_EXCHANGE in schemas); reading pages narrow
   * it to their exchange's list and show the list's first entry if it's not
   * in the list. The persisted value may exist only on another exchange, or
   * may have been written by an old version: don't build requests from it
   * directly.
   */
  asset: OptionUnderlying;
  /**
   * Page size for paginated lists (one global value; rationale in
   * lib/page-size.ts)
   */
  pageSize: number;
  /**
   * Which chart the perps desktop candle view uses (#599). Read via
   * usePerpChartMode
   */
  perpChartMode: PerpChartMode;
  /**
   * Intervals pinned on the basic chart toolbar (#964), as canonical strings
   * (`15m`, `3H`, `1W`). Read via usePinnedTimeframes: the stored value may
   * be from an old version / hand-edited
   */
  perpPinnedTimeframes: ChartTimeframe[];
  /**
   * The basic chart's candle drawing style (Vela priceStyle). Read via
   * usePerpChartStyle
   */
  perpChartStyle: string;
  /**
   * The interval the basic chart opens with (#1027), as a canonical string.
   * Changed only via "设为默认" (Set as default) in the interval dropdown, not
   * by switching intervals on the chart.
   * Read via usePerpDefaultTimeframe.
   *
   * This, perpChartStyle and perpPinnedTimeframes follow the account
   * (chart-states `prefs:v1`); this is only a local cache, see
   * lib/vela/chart-prefs-sync.ts
   */
  perpDefaultTimeframe: ChartTimeframe;
  /**
   * Whether the basic chart's candles use last price, mark price or index
   * price (#1054). Follows the account (same `prefs:v1` as above). Read via
   * usePerpCandlePriceType: when the exchange doesn't support mark price
   * candles, that side computes by last price, and the value stored here is
   * left unchanged
   */
  perpCandlePriceType: CandlePriceType;
  /**
   * Cell 1's session mode on perps with market hours (#1919, epic #1921;
   * #1950): NONE (24 / 7, the default), ETH or RTH. One value for every
   * such contract, following the account (same `prefs:v1`, stored as
   * `storedSessionOf`); the split layout's other cells keep theirs in
   * `sessions:v1`. Read via usePerpChartSession
   */
  perpChartSession: SessionMode;
  /**
   * What gets overlaid on the basic chart (the toggles in the chart settings
   * drawer). Read via usePerpChartLayers.
   * This is only a local cache; the server (chart-states `layers:v1`) is
   * authoritative, see lib/vela/chart-layers-sync.ts
   */
  perpChartLayers: Partial<PerpChartLayers>;
  /**
   * Drawing tools starred in the basic chart's drawing toolbar flyouts (Vela
   * tool type ids, in the order they were starred). Shown as the floating
   * favorites bar (`lib/vela/drawing-favorites-bar.tsx`). Follows the account
   * (same `prefs:v1`); read via usePerpDrawingFavorites
   */
  perpDrawingFavorites: string[];
  /**
   * Indicators starred in the indicators dialog (Vela `nativeType`s, in the
   * order they were starred), listed under Personal → Favorites
   * (lib/vela/indicator-dialog.tsx). Keyed by type, not by the row's index
   * in `libraryRows()`: the index shifts whenever a Vela upgrade adds an
   * indicator. Follows the account (same `prefs:v1`)
   */
  perpIndicatorFavorites: string[];
  /**
   * Chart shortcuts the user rebound (#1809): Vela keymap id → chords, `[]`
   * = turned off; only the changed ones, so a default we change later
   * reaches everyone who never touched it. Replayed onto every chart's
   * keymap (lib/vela/chart-keys.ts). Follows the account (same `prefs:v1`)
   */
  perpShortcutOverrides: ShortcutOverrides;
  /**
   * Saved drawing templates (Vela's "styles"), by tool type. Vela keeps them
   * in memory only; this copy is what survives a reload or rebuild. Follows
   * the account (same `prefs:v1`); see lib/vela/drawing-templates.ts
   */
  perpDrawingTemplates: DrawingTemplates;
  /**
   * Saved indicator settings (Vela 0.11.3's indicator Templates and per-
   * indicator defaults), by indicator key. One set for the perps chart and
   * the Markets page; follows the account (same `prefs:v1`); see
   * lib/vela/indicator-presets.ts
   */
  perpIndicatorPresets: IndicatorPresets;
  /**
   * Share of a TP tier the chart's `+TP` drag forks off, in percent (#1432).
   * Follows the account (same `prefs:v1`); read via usePerpTpSplitPct
   */
  perpTpSplitPct: TpSplitPct;
  /**
   * Where the user dragged the floating favorites bar to, relative to the
   * chart's top-left corner; null = the default spot. Per device, not in
   * `prefs:v1`: chart sizes differ between devices, a spot picked on a wide
   * monitor means nothing on a laptop
   */
  perpDrawingFavoritesBarPos: { x: number; y: number } | null;
  /**
   * The same spot for the small-screen chart's vertical bar (#1765): kept
   * apart because the touch layout's bar is a column on a phone-sized
   * chart — a spot from the desktop's row would land somewhere meaningless
   */
  perpDrawingFavoritesBarPosTouch: { x: number; y: number } | null;
  /**
   * Whether the favorites bar shows at all (#1765: the ☆ at the bottom of
   * the drawing toolbar, and a switch in the chart settings drawer). Per
   * device like its spot. Read through `!== false`: on by default, and old
   * versions lack the field
   */
  perpDrawingFavoritesBarShown: boolean;
  /**
   * The favorites bar folded down to its grip and one expand button (#2215:
   * a tap on the grip). Per device and per layout like its spot: a phone's
   * column and a desktop's row are folded for different reasons. Read
   * through `=== true` (old versions lack the fields)
   */
  perpDrawingFavoritesBarCollapsed: boolean;
  perpDrawingFavoritesBarCollapsedTouch: boolean;
  /**
   * The drawing toolbar's trash menu (#1728): "Always remove locked
   * drawings". Off by default, like TradingView — a locked line is one the
   * user said to keep. Per device, like the favorites bar's spot: it's a
   * habit of this hand at this desk, not part of the chart the account
   * carries. Read through `=== true` (old versions lack the field)
   */
  perpRemoveLockedDrawings: boolean;
  /**
   * Session shading colors of TradFi perps (#1917): Vela's pre- / post-market
   * and extended-hours swatches plus our "closed" one, as last picked in the
   * chart settings dialog. Vela keeps its three in the renderer config, which
   * this page doesn't persist (`persist: false`). Per device, like the
   * chart's other looks kept here. Absent keys = the defaults
   */
  perpSessionShades: SessionShades;
  setPerpSessionShade: (key: SessionShadeKey, color: string) => void;
  /**
   * Chart settings drawer: paint user indicators above the candles
   * (`lib/vela/indicator-stacking.ts`). Vela mounts them below, so pattern
   * names and tags get covered by bodies and wicks. Off by default (Vela's
   * order, what everyone had); per device like the favorites bar. Read
   * through `=== true` (old versions lack the field)
   */
  perpIndicatorsAboveCandles: boolean;
  /**
   * The drawing toolbar's eye button (#1729): which of its menu options the
   * icon (and ⌘⌥H) runs — the one picked last, like TradingView. Per
   * device, same reason as the trash menu's switch. Read through
   * `resolvePerpHideOption` (old versions lack the field)
   */
  perpHideOption: PerpHideOption;
  /**
   * The drawing toolbar's lock button: which of its menu options the icon
   * runs — the one picked last, like the eye. Per device, same reason. Read
   * through `resolvePerpLockOption` (old versions lack the field)
   */
  perpLockOption: PerpLockOption;
  /**
   * The lock menu's "Lock indicators": the user's indicators can't be
   * removed, re-configured or moved to another pane from the chart (legend
   * ×, ⚙, move, double-click, middle click; the trash and right-click
   * "remove all indicators"; the indicator dialog's remove) until unlocked —
   * see lib/vela/indicator-lock.ts. Vela has no lock on indicators, so it is
   * a flag of ours over every chart of the page, not a property of each
   * indicator, and covers ones added while it is on. Per device like the
   * other toolbar habits. Read through `=== true`
   */
  perpIndicatorsLocked: boolean;
  /**
   * The magnet menu's "Snap to indicators" (lib/vela/indicator-snap.ts): with
   * the magnet on, drawings also snap to indicator lines. Off by default
   * (Vela's magnet: candles only). Per device like the magnet itself, which
   * Vela keeps in memory. Read through `=== true`
   */
  perpSnapToIndicators: boolean;
  /**
   * The drawing toolbar's cursor menu (lib/vela/cursor-mode.ts, after
   * TradingView): cross (Vela's crosshair, the default), horizontal or
   * vertical line only, dot, arrow. Per device, like the magnet. Read
   * through `resolveCursorMode`
   */
  perpCursorMode: CursorMode;
  /**
   * The cursor menu's "Values tooltip on long press"
   * (lib/vela/values-tooltip.ts). Off by default: on, a mouse held still
   * on the chart no longer starts a pan when it then moves. Read through
   * `=== true`
   */
  perpValuesTooltip: boolean;
  /** Its settings (the lookback count / ATR it draws). Read through `resolveValuesTooltipSettings` */
  perpValuesTooltipSettings: Partial<ValuesTooltipSettings>;
  /**
   * Desktop: the top bar is unpinned (auto-hide; the nav hangs on the
   * "clothesline" when the pointer reaches the top centre, see
   * components/clothesline-nav.tsx). Per device, like the theme: it's about
   * this window, not the account. Ignored outside the desktop auto-hide mode
   * (the installed app and, since #1767, a browser tab: same origin, same
   * localStorage, so an unpin in one shows in the other)
   */
  topBarHidden: boolean;
  /**
   * Pro options: which tab the book card shows (#1369). Defaults to the book
   * (it's where order prices are picked); remembers the last choice. Per
   * device, like the other plain UI choices here — not in the chart `prefs:v1`
   */
  optionBookTab: 'book' | 'chart';
  /**
   * Last options mode the user was on (简版 / 专业版): the 期权 nav entry
   * reopens it instead of always landing on 简版. Set by each options page
   * on mount
   */
  optionMode: 'novice' | 'pro';
  setOptionMode: (m: UiState['optionMode']) => void;
  /**
   * Pro options chart interval and price basis (#1369). The interval is read
   * through `resolveOptionInterval` against the exchange's list
   * (option-timeframe-picker): a stored value can be stale, hand-edited, or
   * one the current exchange / basis doesn't serve
   */
  optionChartTimeframe: ChartInterval;
  optionCandlePriceType: OptionCandlePriceType;
  /**
   * Intervals on the small-screen option chart's row ("周期偏好"; the rest
   * sit behind "更多"). Read through `useOptionPinnedTimeframes`
   */
  optionPinnedTimeframes: ChartInterval[];
  setTheme: (t: UiState['theme']) => void;
  setAsset: (a: UiState['asset']) => void;
  setPageSize: (n: number) => void;
  setPerpChartMode: (m: PerpChartMode) => void;
  /** Pin / unpin an interval (`on` omitted = toggle) */
  togglePinnedTimeframe: (tf: ChartTimeframe, on?: boolean) => void;
  setPerpChartStyle: (style: string) => void;
  setPerpDefaultTimeframe: (tf: ChartTimeframe) => void;
  setPerpCandlePriceType: (v: CandlePriceType) => void;
  setPerpChartSession: (v: SessionMode) => void;
  setPerpChartLayer: (layer: keyof PerpChartLayers, on: boolean) => void;
  setPerpDrawingFavorites: (types: readonly string[]) => void;
  /** Star / unstar an indicator type (`on` omitted = toggle) */
  togglePerpIndicatorFavorite: (type: string, on?: boolean) => void;
  /** Replace the rebound shortcuts (`{}` = all back to default) */
  setPerpShortcutOverrides: (overrides: ShortcutOverrides) => void;
  setPerpDrawingTemplates: (templates: unknown) => void;
  setPerpIndicatorPresets: (presets: unknown) => void;
  setPerpTpSplitPct: (pct: TpSplitPct) => void;
  setPerpDrawingFavoritesBarPos: (
    pos: UiState['perpDrawingFavoritesBarPos'],
  ) => void;
  setPerpDrawingFavoritesBarPosTouch: (
    pos: UiState['perpDrawingFavoritesBarPosTouch'],
  ) => void;
  setPerpDrawingFavoritesBarShown: (shown: boolean) => void;
  setPerpDrawingFavoritesBarCollapsed: (collapsed: boolean) => void;
  setPerpDrawingFavoritesBarCollapsedTouch: (collapsed: boolean) => void;
  setTopBarHidden: (hidden: boolean) => void;
  setPerpRemoveLockedDrawings: (on: boolean) => void;
  setPerpIndicatorsAboveCandles: (on: boolean) => void;
  setPerpHideOption: (option: PerpHideOption) => void;
  setPerpLockOption: (option: PerpLockOption) => void;
  setPerpIndicatorsLocked: (locked: boolean) => void;
  setPerpSnapToIndicators: (on: boolean) => void;
  setPerpCursorMode: (mode: CursorMode) => void;
  setPerpValuesTooltip: (on: boolean) => void;
  setPerpValuesTooltipSettings: (s: Partial<ValuesTooltipSettings>) => void;
  setOptionBookTab: (tab: UiState['optionBookTab']) => void;
  setOptionChartTimeframe: (tf: ChartInterval) => void;
  setOptionCandlePriceType: (v: OptionCandlePriceType) => void;
  setOptionPinnedTimeframes: (tfs: ChartInterval[]) => void;
}

/**
 * Overlay toggles for the basic chart (Vela; one copy shared by the desktop
 * panel and the small-screen chart page). TradingView mode doesn't read
 * them: it has its own chart settings, and entry / liquidation / resting
 * order lines are locked horizontal lines drawn as usual
 */
export interface PerpChartLayers {
  /**
   * Order lines (including drag-to-amend price / × to cancel on the chart —
   * turned off, there are no lines to drag)
   */
  orders: boolean;
  /** Average entry price and liquidation price */
  positions: boolean;
  /** Breakeven price (from the exchange, fees included) */
  breakeven: boolean;
  /** The position's TP/SL lines (exchange legs + platform legs, #1021) */
  tpsl: boolean;
  /** Fill markers */
  fills: boolean;
  /** Highest / lowest price in the visible range */
  highLow: boolean;
  /**
   * The background watermark "合约 · 周期" (contract · interval) in the
   * center of the chart (#1028). Controls only that line: the "Hoko Terminal"
   * line below it is always shown, see lib/vela/watermark.ts
   */
  symbolWatermark: boolean;
  /**
   * The paper host's large 「模拟交易」 line in the chart's background
   * watermark (#1926; lib/vela/watermark.ts `chartMarkLine`). On by
   * default — a screenshot from the paper host should say it is practice —
   * but the user may turn it off. The row only appears on the paper host;
   * the live host has no such line, so the value is ignored there
   */
  paperWatermark: boolean;
  /**
   * The small buttons next to the entry line (`TP` `SL` to drag out TP/SL
   * #1046, "⇅" to reverse #1043) are **always shown**. Off by default = they
   * appear only when hovering that entry line (decided in #1035 item 6;
   * Bitget always shows them, hence the toggle). Not an overlay, but likewise
   * a "what to draw on the chart" preference that likewise follows the
   * account, so it's stored in `layers:v1` rather than adding a new key for
   * one toggle
   */
  entryButtons: boolean;
  /**
   * Whether the small-screen full-page chart draws position and protection
   * lines (entry / liquidation / breakeven / TP/SL, #1050). On by default;
   * turn it off if it's too cluttered at phone width, leaving only resting
   * order lines. Desktop isn't affected
   */
  sheetLines: boolean;
  /**
   * Best bid / ask from the order book as chips on the basic chart's price
   * scale, and as dotted lines across it (Vela 0.11.3's `bidAskLabels` /
   * `bidAskLines`, lib/vela/bid-ask.ts). Off by default, like Vela's; kept
   * here rather than in Vela's renderer config, which the perps chart
   * doesn't persist
   */
  bidAskLabels: boolean;
  bidAskLines: boolean;
}

export const DEFAULT_PERP_CHART_LAYERS: PerpChartLayers = {
  orders: true,
  positions: true,
  breakeven: true,
  tpsl: true,
  fills: true,
  highLow: true,
  symbolWatermark: true,
  paperWatermark: true,
  entryButtons: false,
  sheetLines: true,
  bidAskLabels: false,
  bidAskLines: false,
};

/**
 * The interval used when no default was set (the one formerly hard-coded in
 * perp-chart-panel)
 */
export const DEFAULT_PERP_TIMEFRAME: ChartTimeframe = '15m';

/**
 * `basic` = the basic chart drawn by Vela's open-source core (#941), `tv` =
 * TradingView Advanced Charts
 */
export type PerpChartMode = 'basic' | 'tv';

/** The option chart's row by default: the four that were on it before (#1369) */
export const DEFAULT_OPTION_PINNED_TIMEFRAMES = [
  '15m',
  '1H',
  '4H',
  '1D',
] as const satisfies readonly ChartInterval[];

/**
 * The split ratios the chart settings offer for the `+TP` drag-out (#1432,
 * Discussion #1426), in percent. Stored as the percent, not the fraction: 33
 * means a third (`tpSplitRatioOf`), and a float like 0.33 in the row would
 * read as a different choice from 1/3 the day either side is recomputed
 */
export const TP_SPLIT_PCTS = [25, 33, 50, 75] as const;
export type TpSplitPct = (typeof TP_SPLIT_PCTS)[number];
export const DEFAULT_TP_SPLIT_PCT: TpSplitPct = 50;

/**
 * Stored split ratio → one of the offered choices: anything else (rows from
 * before #1432, hand-edited, a choice a later version dropped) is 50%
 */
export function resolveTpSplitPct(stored: unknown): TpSplitPct {
  return TP_SPLIT_PCTS.find((p) => p === stored) ?? DEFAULT_TP_SPLIT_PCT;
}

/**
 * The drawing toolbar's hide menu (#1729), in menu order. `trading` hides
 * the trading layers below (session only, see usePerpChartSessionStore);
 * `all` is the three together
 */
export const PERP_HIDE_OPTIONS = [
  'drawings',
  'indicators',
  'trading',
  'all',
] as const;
export type PerpHideOption = (typeof PERP_HIDE_OPTIONS)[number];
/** TradingView's default for the eye: hide all drawings */
export const DEFAULT_PERP_HIDE_OPTION: PerpHideOption = 'drawings';

export function resolvePerpHideOption(stored: unknown): PerpHideOption {
  return (
    PERP_HIDE_OPTIONS.find((o) => o === stored) ?? DEFAULT_PERP_HIDE_OPTION
  );
}

/**
 * The drawing toolbar's lock menu, in menu order: drawings (Vela's own
 * `locked` on each drawing), indicators (our flag, `perpIndicatorsLocked`),
 * both
 */
export const PERP_LOCK_OPTIONS = ['drawings', 'indicators', 'all'] as const;
export type PerpLockOption = (typeof PERP_LOCK_OPTIONS)[number];
/** What the button did before it had a menu: lock all drawings */
export const DEFAULT_PERP_LOCK_OPTION: PerpLockOption = 'drawings';

/** The drawing toolbar's cursor modes, in menu order (lib/vela/cursor-mode.ts) */
export const CURSOR_MODES = [
  'cross',
  'horizontal',
  'vertical',
  'dot',
  'arrow',
] as const;
export type CursorMode = (typeof CURSOR_MODES)[number];
export const DEFAULT_CURSOR_MODE: CursorMode = 'cross';

export function resolveCursorMode(stored: unknown): CursorMode {
  return CURSOR_MODES.find((m) => m === stored) ?? DEFAULT_CURSOR_MODE;
}

/**
 * The long-press values tooltip's settings (user, 2026-12-18: after the
 * hover lookback + ATR study's — whether to draw the lookback count and how
 * many bars, whether to show the ATR, its length and multiple)
 */
export interface ValuesTooltipSettings {
  showCount: boolean;
  lookback: number;
  showAtr: boolean;
  atrLength: number;
  atrMult: number;
}

/** The hover ruler study's defaults (hover-ruler.ts `DEFAULT_HOVER_RULER`) */
export const DEFAULT_VALUES_TOOLTIP_SETTINGS: ValuesTooltipSettings = {
  showCount: true,
  lookback: 20,
  showAtr: true,
  atrLength: 14,
  atrMult: 0.5,
};

const clampNum = (v: unknown, min: number, max: number, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, v))
    : dflt;

/** Stored (maybe old, partial or hand-edited) → usable settings */
export function resolveValuesTooltipSettings(
  stored: unknown,
): ValuesTooltipSettings {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Record<
    string,
    unknown
  >;
  const d = DEFAULT_VALUES_TOOLTIP_SETTINGS;
  return {
    showCount: typeof s.showCount === 'boolean' ? s.showCount : d.showCount,
    lookback: Math.round(clampNum(s.lookback, 1, 500, d.lookback)),
    showAtr: typeof s.showAtr === 'boolean' ? s.showAtr : d.showAtr,
    atrLength: Math.round(clampNum(s.atrLength, 1, 200, d.atrLength)),
    atrMult: clampNum(s.atrMult, 0.1, 10, d.atrMult),
  };
}

export function resolvePerpLockOption(stored: unknown): PerpLockOption {
  return (
    PERP_LOCK_OPTIONS.find((o) => o === stored) ?? DEFAULT_PERP_LOCK_OPTION
  );
}

export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      theme: 'dark',
      asset: 'BTC',
      pageSize: DEFAULT_PAGE_SIZE,
      // Basic chart by default: the first switch to TradingView downloads
      // about 100 files, 4.7MB (about 1.2MB gzipped, measured 2026-09-27);
      // let users opt in rather than downloading it for everyone
      perpChartMode: 'basic',
      // Pinned by default: the six buttons formerly on the toolbar (the six
      // native tiers of our own endpoint)
      perpPinnedTimeframes: [...NATIVE_TIMEFRAMES],
      perpChartStyle: 'candles',
      perpDefaultTimeframe: DEFAULT_PERP_TIMEFRAME,
      perpCandlePriceType: 'last',
      perpChartSession: 'none',
      perpChartLayers: {},
      perpDrawingFavorites: [],
      perpIndicatorFavorites: [],
      perpShortcutOverrides: {},
      perpDrawingTemplates: {},
      perpIndicatorPresets: {},
      perpTpSplitPct: DEFAULT_TP_SPLIT_PCT,
      perpDrawingFavoritesBarPos: null,
      perpDrawingFavoritesBarPosTouch: null,
      perpDrawingFavoritesBarShown: true,
      perpDrawingFavoritesBarCollapsed: false,
      perpDrawingFavoritesBarCollapsedTouch: false,
      topBarHidden: false,
      perpRemoveLockedDrawings: false,
      perpSessionShades: {},
      perpIndicatorsAboveCandles: false,
      perpHideOption: DEFAULT_PERP_HIDE_OPTION,
      perpLockOption: DEFAULT_PERP_LOCK_OPTION,
      perpIndicatorsLocked: false,
      perpSnapToIndicators: false,
      perpCursorMode: DEFAULT_CURSOR_MODE,
      perpValuesTooltip: false,
      perpValuesTooltipSettings: {},
      optionBookTab: 'book',
      optionMode: 'novice',
      optionChartTimeframe: '1H',
      // Mark price by default: an option's trade-price candles are mostly
      // flat dashes (it trades a few times a day); falls back to trade price
      // on exchanges without mark candles (Deribit)
      optionCandlePriceType: 'mark',
      optionPinnedTimeframes: [...DEFAULT_OPTION_PINNED_TIMEFRAMES],
      setTheme: (theme) => set({ theme }),
      setAsset: (asset) => set({ asset }),
      setPageSize: (pageSize) => set({ pageSize }),
      setPerpChartMode: (perpChartMode) => set({ perpChartMode }),
      togglePinnedTimeframe: (tf, on) =>
        set((st) => {
          const cur = resolvePinnedTimeframes(st.perpPinnedTimeframes);
          const has = cur.includes(tf);
          const want = on ?? !has;
          if (want === has) return {};
          return {
            perpPinnedTimeframes: want
              ? resolvePinnedTimeframes([...cur, tf])
              : cur.filter((x) => x !== tf),
          };
        }),
      setPerpChartStyle: (perpChartStyle) => set({ perpChartStyle }),
      setPerpDefaultTimeframe: (tf) =>
        set({ perpDefaultTimeframe: resolvePerpDefaultTimeframe(tf) }),
      setPerpCandlePriceType: (v) =>
        set({ perpCandlePriceType: resolveCandlePriceType(v) }),
      setPerpChartSession: (v) =>
        set({ perpChartSession: resolveSessionMode(storedSessionOf(v)) }),
      setPerpChartLayer: (layer, on) =>
        set((st) => ({
          perpChartLayers: {
            ...resolvePerpChartLayers(st.perpChartLayers),
            [layer]: on,
          },
        })),
      setPerpDrawingFavorites: (types) =>
        set({ perpDrawingFavorites: resolveDrawingFavorites(types) }),
      togglePerpIndicatorFavorite: (type, on) =>
        set((st) => {
          const cur = resolveIndicatorFavorites(st.perpIndicatorFavorites);
          const has = cur.includes(type);
          const want = on ?? !has;
          if (want === has || !type) return {};
          return {
            perpIndicatorFavorites: want
              ? [...cur, type]
              : cur.filter((v) => v !== type),
          };
        }),
      // An unchanged set keeps the old reference (no echo to the prefs sync)
      setPerpShortcutOverrides: (overrides) =>
        set((st) => {
          const next = resolveShortcutOverrides(overrides);
          const cur = resolveShortcutOverrides(st.perpShortcutOverrides);
          return sameShortcutOverrides(cur, next)
            ? {}
            : { perpShortcutOverrides: next };
        }),
      // An unchanged set keeps the old reference: the chart writes back on
      // every `drawing:templates`, including the one Vela emits when a pulled
      // set is restored into it, and a fresh object would read as a user
      // change to the prefs sync and echo the row straight back to the server
      setPerpDrawingTemplates: (templates) =>
        set((s) => {
          const next = resolveDrawingTemplates(templates);
          return sameDrawingTemplates(next, s.perpDrawingTemplates)
            ? s
            : { perpDrawingTemplates: next };
        }),
      // Same reason as drawing templates: the charts write back on every
      // `indicator:presets`, including the ones restoring the set fires
      setPerpIndicatorPresets: (presets) =>
        set((s) => {
          const next = resolveIndicatorPresets(presets);
          return sameIndicatorPresets(next, s.perpIndicatorPresets)
            ? s
            : { perpIndicatorPresets: next };
        }),
      setPerpTpSplitPct: (pct) =>
        set({ perpTpSplitPct: resolveTpSplitPct(pct) }),
      setPerpDrawingFavoritesBarPos: (perpDrawingFavoritesBarPos) =>
        set({ perpDrawingFavoritesBarPos }),
      setPerpDrawingFavoritesBarPosTouch: (perpDrawingFavoritesBarPosTouch) =>
        set({ perpDrawingFavoritesBarPosTouch }),
      setPerpDrawingFavoritesBarShown: (perpDrawingFavoritesBarShown) =>
        set({ perpDrawingFavoritesBarShown }),
      setPerpDrawingFavoritesBarCollapsed: (perpDrawingFavoritesBarCollapsed) =>
        set({ perpDrawingFavoritesBarCollapsed }),
      setPerpDrawingFavoritesBarCollapsedTouch: (
        perpDrawingFavoritesBarCollapsedTouch,
      ) => set({ perpDrawingFavoritesBarCollapsedTouch }),
      setTopBarHidden: (topBarHidden) => set({ topBarHidden }),
      setPerpRemoveLockedDrawings: (perpRemoveLockedDrawings) =>
        set({ perpRemoveLockedDrawings }),
      setPerpSessionShade: (key, color) =>
        set((s) => ({
          perpSessionShades: { ...s.perpSessionShades, [key]: color },
        })),
      setPerpIndicatorsAboveCandles: (perpIndicatorsAboveCandles) =>
        set({ perpIndicatorsAboveCandles }),
      setPerpHideOption: (option) =>
        set({ perpHideOption: resolvePerpHideOption(option) }),
      setPerpLockOption: (option) =>
        set({ perpLockOption: resolvePerpLockOption(option) }),
      setPerpIndicatorsLocked: (perpIndicatorsLocked) =>
        set({ perpIndicatorsLocked }),
      setPerpSnapToIndicators: (perpSnapToIndicators) =>
        set({ perpSnapToIndicators }),
      setPerpCursorMode: (mode) =>
        set({ perpCursorMode: resolveCursorMode(mode) }),
      setPerpValuesTooltip: (perpValuesTooltip) => set({ perpValuesTooltip }),
      setPerpValuesTooltipSettings: (patch) =>
        set((s) => ({
          perpValuesTooltipSettings: resolveValuesTooltipSettings({
            ...resolveValuesTooltipSettings(s.perpValuesTooltipSettings),
            ...patch,
          }),
        })),
      setOptionBookTab: (optionBookTab) => set({ optionBookTab }),
      setOptionMode: (optionMode) => set({ optionMode }),
      setOptionChartTimeframe: (optionChartTimeframe) =>
        set({ optionChartTimeframe }),
      setOptionCandlePriceType: (optionCandlePriceType) =>
        set({ optionCandlePriceType }),
      setOptionPinnedTimeframes: (optionPinnedTimeframes) =>
        set({ optionPinnedTimeframes }),
    }),
    { name: 'hoko-ui' },
  ),
);

/**
 * The **only read entry point** for page size: the stored value goes through
 * tier validation here.
 *
 * Reading the store directly would carry any number from localStorage into
 * queryKey and request params: the server schema accepts 1..200, out of range
 * is a 400, and the user only sees "加载失败" (Failed to load).
 */
export function usePageSize(): number {
  const n = useUiStore((s) => s.pageSize);
  return isPageSize(n) ? n : DEFAULT_PAGE_SIZE;
}

/**
 * The **only read entry point** for the perps chart mode, same reasoning as
 * usePageSize: localStorage may hold anything (old versions lack the field,
 * hand-edited); anything unrecognized means the basic chart; when this build
 * has no TradingView it's always the basic chart too (see
 * resolvePerpChartMode).
 */
export function usePerpChartMode(): PerpChartMode {
  const m = useUiStore((s) => s.perpChartMode);
  return resolvePerpChartMode(m, TV_AVAILABLE);
}

/**
 * Stored preference → which chart actually renders (pure function, so tests
 * can drive it directly).
 *
 * When this build has no TradingView (open-source edition,
 * lib/chart-edition.oss.ts) it's always the basic chart: users switching over
 * from the hosted edition who still have `tv` stored locally mustn't land on
 * a blank area. The preference itself is **not rewritten**: when the same
 * browser goes back to the hosted edition, it's still what they chose.
 */
export function resolvePerpChartMode(
  stored: unknown,
  tvAvailable: boolean,
): PerpChartMode {
  return tvAvailable && stored === 'tv' ? 'tv' : 'basic';
}

/**
 * Pinned intervals → the row on the toolbar (pure function): keeps only
 * recognized canonical strings, deduped, sorted by duration (like Vela's own
 * interval favorites). If the stored value isn't an array (old versions lack
 * the field), use the default six native tiers; users may unpin all of them
 * (an empty array is kept as is, leaving only the dropdown on the toolbar).
 */
export function resolvePinnedTimeframes(stored: unknown): ChartTimeframe[] {
  if (!Array.isArray(stored)) return [...NATIVE_TIMEFRAMES];
  const specs = new Map<string, number>();
  for (const v of stored) {
    if (typeof v !== 'string') continue;
    const spec = timeframeSpec(v);
    if (spec) specs.set(spec.tf, approxTimeframeMs(spec));
  }
  return [...specs.entries()].sort((a, b) => a[1] - b[1]).map(([tf]) => tf);
}

/**
 * Stored option-chart pins → a clean list (pure): known interval strings
 * only, deduped, in duration order. Not an array (old versions lack the
 * field) or nothing usable → the default four. Which of them a given
 * exchange / basis shows is decided at render (option-timeframe-picker);
 * the stored set spans exchanges, so a pin OKX has and Deribit lacks
 * (1W) just stays hidden on Deribit
 */
export function resolveOptionPinnedTimeframes(
  stored: unknown,
): ChartInterval[] {
  const picked = Array.isArray(stored)
    ? chartInterval.options.filter((tf) => stored.includes(tf))
    : [];
  return picked.length ? picked : [...DEFAULT_OPTION_PINNED_TIMEFRAMES];
}

/**
 * Where the 期权 nav entry points: `/options/pro` once the user was last on
 * 专业版. Anything else stored (old versions lack the field) is 简版
 */
export function useOptionsNavPath(): string {
  return useUiStore((s) => s.optionMode) === 'pro'
    ? '/options/pro'
    : '/options';
}

export function useOptionPinnedTimeframes(): ChartInterval[] {
  const stored = useUiStore((s) => s.optionPinnedTimeframes);
  return useMemo(() => resolveOptionPinnedTimeframes(stored), [stored]);
}

export function usePinnedTimeframes(): ChartTimeframe[] {
  const stored = useUiStore((s) => s.perpPinnedTimeframes);
  return useMemo(() => resolvePinnedTimeframes(stored), [stored]);
}

/**
 * The drawing styles built into Vela's open-source core (its
 * BUILTIN_PRICE_STYLES, not exported). A stored value not among them
 * (hand-edited, or removed in a later version) falls back to candles: given a
 * style it doesn't recognize, Vela draws candles but the top bar shows that id.
 *
 * Kept by hand rather than imported: this store is in the main bundle and
 * Vela (~1MB) is lazy-loaded. A style Vela adds but this list lacks is worse
 * than a missing feature — picking it from Vela's style menu saves it, and
 * this falls it back to candles (0.10.5 added linemarkers / stepline /
 * columns and that is what happened). `ui.test.ts` compares the list with
 * the installed dist, so an upgrade that changes Vela's set fails there.
 */
export const PRICE_STYLES: ReadonlySet<string> = new Set([
  'candles',
  'bars',
  'line',
  'linemarkers',
  'stepline',
  'area',
  'baseline',
  'columns',
  'heikinashi',
]);
export function resolvePerpChartStyle(stored: unknown): string {
  return typeof stored === 'string' && PRICE_STYLES.has(stored)
    ? stored
    : 'candles';
}

export function usePerpChartStyle(): string {
  return resolvePerpChartStyle(useUiStore((s) => s.perpChartStyle));
}

/**
 * Stored default interval → the interval actually used (pure function): if
 * it isn't a recognized canonical string (old versions lack the field,
 * hand-edited, or the aggregatable range was later narrowed), fall back to
 * 15m — handing the chart an interval it can't aggregate opens a blank area
 */
export function resolvePerpDefaultTimeframe(stored: unknown): ChartTimeframe {
  return typeof stored === 'string' && timeframeSpec(stored)
    ? stored
    : DEFAULT_PERP_TIMEFRAME;
}

export function usePerpDefaultTimeframe(): ChartTimeframe {
  return resolvePerpDefaultTimeframe(useUiStore((s) => s.perpDefaultTimeframe));
}

/**
 * Stored candle price basis: only `mark` / `index` are recognized; anything
 * else (absent in old versions, hand-edited) is last price
 */
export function resolveCandlePriceType(stored: unknown): CandlePriceType {
  return stored === 'mark' || stored === 'index' ? stored : 'last';
}

/**
 * The locally stored price basis (ignoring the exchange). Which one the chart
 * actually uses also depends on exchange support, see `effectivePriceType` in
 * perp-chart-panel
 */
export function usePerpCandlePriceType(): CandlePriceType {
  return resolveCandlePriceType(useUiStore((s) => s.perpCandlePriceType));
}

/** Cell 1's session mode (#1919, #1950); see `perpChartSession` */
export function usePerpChartSession(): SessionMode {
  return resolveSessionMode(
    storedSessionOf(useUiStore((s) => s.perpChartSession)),
  );
}

/**
 * Stored favorite drawing tools: only strings, deduped, starring order kept.
 * Tool ids aren't checked here — Vela's `setFavorites` drops types it
 * doesn't know (a tool removed in a later version), and the store has no
 * Vela loaded to check against
 */
export function resolveDrawingFavorites(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return [...new Set(stored.filter((v) => typeof v === 'string' && v))];
}

export function usePerpDrawingFavorites(): string[] {
  const stored = useUiStore((s) => s.perpDrawingFavorites);
  return useMemo(() => resolveDrawingFavorites(stored), [stored]);
}

/**
 * Stored favorite indicators: the same rules as the drawing tools (strings,
 * deduped, starring order). Types Vela no longer has are kept, just not
 * listed (the dialog shows only favorites found in the library)
 */
export function resolveIndicatorFavorites(stored: unknown): string[] {
  return resolveDrawingFavorites(stored);
}

export function usePerpIndicatorFavorites(): string[] {
  const stored = useUiStore((s) => s.perpIndicatorFavorites);
  return useMemo(() => resolveIndicatorFavorites(stored), [stored]);
}

export function usePerpShortcutOverrides(): ShortcutOverrides {
  const stored = useUiStore((s) => s.perpShortcutOverrides);
  return useMemo(() => resolveShortcutOverrides(stored), [stored]);
}

export function usePerpTpSplitPct(): TpSplitPct {
  return resolveTpSplitPct(useUiStore((s) => s.perpTpSplitPct));
}

/**
 * The set of basic chart preferences that follow the account (chart-states
 * `prefs:v1`, #1027). `candlePriceType` was added in #1054,
 * `drawingFavorites`, `drawingTemplates`, `indicatorFavorites`,
 * `shortcutOverrides` and `indicatorPresets` later: old rows lack the field
 * and read as the default (last price / no favorites / no templates), so
 * adding one needs no migration and no bump to `prefs:v2`. The flip side: a
 * client built before a field existed rewrites the whole row without it
 * (a stale PWA bundle changing its default interval drops the templates);
 * accepted, since that window closes once the bundle updates
 */
export interface PerpChartPrefs {
  defaultTimeframe: ChartTimeframe;
  chartStyle: string;
  pinnedTimeframes: ChartTimeframe[];
  candlePriceType: CandlePriceType;
  /**
   * Cell 1's session mode as stored (#1919, #1950, `storedSessionOf`):
   * absent in older rows, and their `extended`, = NONE
   */
  chartSession: StoredSession;
  drawingFavorites: string[];
  indicatorFavorites: string[];
  shortcutOverrides: ShortcutOverrides;
  drawingTemplates: DrawingTemplates;
  indicatorPresets: IndicatorPresets;
  tpSplitPct: TpSplitPct;
}

/**
 * Stored preferences (the server's copy or the local store) → the effective
 * set (pure function): each field passes its own validation; one bad field
 * falls back alone without dragging down the other two
 */
export function resolvePerpChartPrefs(stored: unknown): PerpChartPrefs {
  const o =
    stored && typeof stored === 'object'
      ? (stored as Record<string, unknown>)
      : {};
  return {
    defaultTimeframe: resolvePerpDefaultTimeframe(o.defaultTimeframe),
    chartStyle: resolvePerpChartStyle(o.chartStyle),
    pinnedTimeframes: resolvePinnedTimeframes(o.pinnedTimeframes),
    candlePriceType: resolveCandlePriceType(o.candlePriceType),
    chartSession: storedSessionOf(resolveSessionMode(o.chartSession)),
    drawingFavorites: resolveDrawingFavorites(o.drawingFavorites),
    indicatorFavorites: resolveIndicatorFavorites(o.indicatorFavorites),
    shortcutOverrides: resolveShortcutOverrides(o.shortcutOverrides),
    drawingTemplates: resolveDrawingTemplates(o.drawingTemplates),
    indicatorPresets: resolveIndicatorPresets(o.indicatorPresets),
    tpSplitPct: resolveTpSplitPct(o.tpSplitPct),
  };
}

/** The prefs fields in the local store → PerpChartPrefs */
export function perpChartPrefsOf(
  st: Pick<
    UiState,
    | 'perpDefaultTimeframe'
    | 'perpChartStyle'
    | 'perpPinnedTimeframes'
    | 'perpCandlePriceType'
    | 'perpChartSession'
    | 'perpDrawingFavorites'
    | 'perpIndicatorFavorites'
    | 'perpShortcutOverrides'
    | 'perpDrawingTemplates'
    | 'perpIndicatorPresets'
    | 'perpTpSplitPct'
  >,
): PerpChartPrefs {
  return resolvePerpChartPrefs({
    defaultTimeframe: st.perpDefaultTimeframe,
    chartStyle: st.perpChartStyle,
    pinnedTimeframes: st.perpPinnedTimeframes,
    candlePriceType: st.perpCandlePriceType,
    chartSession: storedSessionOf(st.perpChartSession),
    drawingFavorites: st.perpDrawingFavorites,
    indicatorFavorites: st.perpIndicatorFavorites,
    shortcutOverrides: st.perpShortcutOverrides,
    drawingTemplates: st.perpDrawingTemplates,
    indicatorPresets: st.perpIndicatorPresets,
    tpSplitPct: st.perpTpSplitPct,
  });
}

export const DEFAULT_PERP_CHART_PREFS: PerpChartPrefs =
  resolvePerpChartPrefs(undefined);

/**
 * Stored overlay toggles → the effective set (pure function): only booleans
 * are recognized; missing ones (absent in old versions, toggles added later)
 * take the default. Adding a layer needs no migration of stored data, and
 * existing users see it by default
 */
export function resolvePerpChartLayers(stored: unknown): PerpChartLayers {
  const out = { ...DEFAULT_PERP_CHART_LAYERS };
  if (!stored || typeof stored !== 'object') return out;
  for (const k of Object.keys(out) as (keyof PerpChartLayers)[]) {
    const v = (stored as Record<string, unknown>)[k];
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function usePerpChartLayers(): PerpChartLayers {
  const stored = useUiStore((s) => s.perpChartLayers);
  return useMemo(() => resolvePerpChartLayers(stored), [stored]);
}

/**
 * The layers the eye menu's "隐藏仓位与委托" (Hide positions and orders,
 * #1729) takes off the chart: the trading objects, as TradingView means it.
 * Not `highLow` (a reading of the candles, not something the user holds),
 * not the watermark, not `entryButtons` (a "how to draw" preference; with
 * the entry lines gone there is nothing to put them on anyway)
 */
export const TRADING_LAYERS = [
  'orders',
  'positions',
  'breakeven',
  'tpsl',
  'fills',
] as const satisfies readonly (keyof PerpChartLayers)[];

/**
 * The effective layers with the session's master switch on top: hidden =
 * every trading layer off, whatever the user's per-layer choice; shown =
 * the choice untouched (same object)
 */
export function withTradingHidden(
  layers: PerpChartLayers,
  hidden: boolean,
): PerpChartLayers {
  if (!hidden) return layers;
  const out = { ...layers };
  for (const k of TRADING_LAYERS) out[k] = false;
  return out;
}

/**
 * Chart state that lives for this page only (#1729): not persisted, not
 * synced to the account.
 *
 * `tradingHidden` is the eye menu's "hide positions and orders" switch. It
 * is a master flag over `layers:v1` rather than a write into it: turning it
 * off must bring back exactly the layers the user had (with five per-layer
 * prefs rewritten, the drawer's own choices would be lost, and the account
 * sync would push the blackout to every device). Not persisted on purpose:
 * after a refresh the order lines are back, so nobody comes back to a chart
 * with no orders on it and thinks they are gone
 */
export const usePerpChartSessionStore = create<{
  tradingHidden: boolean;
  setTradingHidden: (hidden: boolean) => void;
}>()((set) => ({
  tradingHidden: false,
  setTradingHidden: (tradingHidden) => set({ tradingHidden }),
}));
