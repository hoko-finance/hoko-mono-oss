/**
 * Chart view state remembered on this device (#1763): whether the indicator
 * legend is folded, whether the perp page's chart is expanded, which split
 * cell and which pane inside a chart are maximized, and the heights the
 * user dragged the panes and the orders / positions window to.
 *
 * Device-local on purpose, in localStorage — **not** `chart-states` on the
 * server (`layout:v1` and friends follow the account across devices). These
 * are how the user is looking at the chart on this screen right now: a phone
 * and a 27" monitor want different answers, and a split cell maximized on
 * the desktop has no meaning on a phone that never splits. Writing them to
 * the server would also turn every fold click into a PUT.
 *
 * Every read and write is wrapped: private windows, blocked site data and
 * full quotas throw or come back empty, and the chart must then simply open
 * with its defaults. Stored values are user-writable, so malformed ones are
 * ignored rather than trusted.
 */

/** `hoko-` prefix like the other device-local keys (`hoko-lang`) */
const LEGEND_KEY = 'hoko-vela-legend-folded:v1';
const PANE_KEY = 'hoko-vela-pane-maximized:v1';
const CELL_KEY = 'hoko-vela-cell-maximized:v1';
const EXPANDED_KEY = 'hoko-chart-expanded:v1';
const HEIGHTS_KEY = 'hoko-vela-pane-heights:v1';
const ACTIVITY_HEIGHT_KEY = 'hoko-chart-activity-height:v1';

/**
 * Caps the per-cell maps: a handful of cells per chart kind, and up to six
 * for each of the Markets page's twenty layouts. Deleted layouts leave
 * theirs behind, so the cap is what stops the value growing forever
 */
const MAX_ENTRIES = 200;

/** The storage surface used here (`window.localStorage`; a fake in tests) */
export interface ViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): ViewStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // Accessing `localStorage` itself throws when site data is blocked
    return null;
  }
}

function readRaw(key: string, store: ViewStorage | null): string | null {
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(
  key: string,
  value: string | null,
  store: ViewStorage | null,
): void {
  if (!store) return;
  try {
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    // Quota / blocked storage: the state just isn't remembered
  }
}

function readMap(
  key: string,
  store: ViewStorage | null,
): Record<string, unknown> {
  const raw = readRaw(key, store);
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeMapEntry(
  key: string,
  entry: string,
  value: unknown,
  store: ViewStorage | null,
): void {
  const map = readMap(key, store);
  delete map[entry];
  if (value !== undefined) map[entry] = value;
  // Insertion order = recency (the entry was deleted and re-added above):
  // past the cap, the oldest go first
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
    delete map[k];
  }
  writeRaw(key, Object.keys(map).length ? JSON.stringify(map) : null, store);
}

/**
 * Which chart a cell belongs to: the perp page's and the option page's
 * charts both have a cell called `main`, and they are different charts;
 * the Markets page's windows are `m1`…`m6`, in every one of its layouts
 */
export type ChartScope = 'perp' | 'option' | MarketsScope;

/** One of the Markets page's layouts (#2488); bare = the default one */
export type MarketsScope = 'markets' | `markets:${string}`;
export const marketsScope = (layoutId: string | null): MarketsScope =>
  layoutId === null ? 'markets' : `markets:${layoutId}`;

/** The per-cell map key */
export function cellViewKey(scope: ChartScope, cellId: string): string {
  return `${scope}:${cellId}`;
}

/**
 * Whether the user last left this cell's indicator legend folded; null =
 * never touched here (the caller's default applies)
 */
export function readLegendFolded(
  key: string,
  store = defaultStorage(),
): boolean | null {
  const v = readMap(LEGEND_KEY, store)[key];
  return typeof v === 'boolean' ? v : null;
}

export function writeLegendFolded(
  key: string,
  folded: boolean,
  store = defaultStorage(),
): void {
  writeMapEntry(LEGEND_KEY, key, folded, store);
}

/** The pane maximized in this cell's chart, or null */
export function readMaximizedPane(
  key: string,
  store = defaultStorage(),
): string | null {
  const v = readMap(PANE_KEY, store)[key];
  return typeof v === 'string' && v ? v : null;
}

export function writeMaximizedPane(
  key: string,
  paneId: string | null,
  store = defaultStorage(),
): void {
  writeMapEntry(PANE_KEY, key, paneId ?? undefined, store);
}

/**
 * The pane heights the user dragged in a cell's chart (lib/vela/pane-heights.ts):
 * the price pane's weight and each sub-pane's, a sub-pane named by its first
 * native indicator's type (in top-to-bottom order, so two RSIs pair by
 * occurrence). Weights are Vela's relative `heightWeight`s
 */
export interface SavedPaneHeights {
  price?: number;
  studies: Array<[type: string, weight: number]>;
}

/** Room for every sub-pane a chart can hold (the ledger keeps 32 indicators) */
const MAX_PANE_HEIGHTS = 32;

const isWeight = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1000;

/** A cell's saved pane heights; null = never dragged here (or malformed) */
export function readPaneHeights(
  key: string,
  store = defaultStorage(),
): SavedPaneHeights | null {
  const v = readMap(HEIGHTS_KEY, store)[key];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { price, studies } = v as { price?: unknown; studies?: unknown };
  if (!Array.isArray(studies)) return null;
  const out: SavedPaneHeights = { studies: [] };
  if (isWeight(price)) out.price = price;
  for (const e of studies.slice(0, MAX_PANE_HEIGHTS)) {
    if (!Array.isArray(e)) continue;
    const [type, weight] = e as unknown[];
    if (
      typeof type === 'string' &&
      type &&
      type.length <= 64 &&
      isWeight(weight)
    )
      out.studies.push([type, weight]);
  }
  return out.price === undefined && out.studies.length === 0 ? null : out;
}

export function writePaneHeights(
  key: string,
  heights: SavedPaneHeights | null,
  store = defaultStorage(),
): void {
  writeMapEntry(HEIGHTS_KEY, key, heights ?? undefined, store);
}

/**
 * Whose split grid: the perp chart's (`main`, `c<N>`) or the Markets page's
 * (`m1`…`m6`). Separate values — one page's maximized window isn't the
 * other's, nor one Markets layout's another's. The perp one keeps its
 * original key
 */
export type GridScope = 'perp' | MarketsScope;
const cellKeyOf = (scope: GridScope) =>
  scope === 'perp' ? CELL_KEY : `hoko-vela-cell-maximized:${scope}:v1`;

/**
 * The split cell maximized over the grid, or null. One value, not per
 * layout: Vela un-maximizes on every layout switch, so what's stored is
 * always about the layout that was showing
 */
export function readMaximizedCell(
  store = defaultStorage(),
  scope: GridScope = 'perp',
): string | null {
  const v = readRaw(cellKeyOf(scope), store);
  return v ? v : null;
}

export function writeMaximizedCell(
  id: string | null,
  store = defaultStorage(),
  scope: GridScope = 'perp',
): void {
  writeRaw(cellKeyOf(scope), id, store);
}

/** Whether the perp page's chart was last expanded by hand */
export function readChartExpanded(store = defaultStorage()): boolean {
  return readRaw(EXPANDED_KEY, store) === '1';
}

export function writeChartExpanded(
  expanded: boolean,
  store = defaultStorage(),
): void {
  writeRaw(EXPANDED_KEY, expanded ? '1' : null, store);
}

/**
 * The height the orders / positions window over the expanded chart was
 * dragged to (components/perp-activity-float.tsx); null = never
 */
export function readActivityHeight(store = defaultStorage()): number | null {
  const v = Number(readRaw(ACTIVITY_HEIGHT_KEY, store));
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function writeActivityHeight(
  height: number,
  store = defaultStorage(),
): void {
  writeRaw(ACTIVITY_HEIGHT_KEY, String(Math.round(height)), store);
}
