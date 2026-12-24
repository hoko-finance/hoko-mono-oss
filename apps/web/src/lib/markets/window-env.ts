import type { ExchangeAccount, ExchangeId } from '@hoko/schemas';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { modeScopedKey } from '@/lib/paper-mode';
import { pickTradeAccountId } from '@/lib/trade-account-store';

/**
 * Which account, and so which environment's prices, a 「行情」 window is on
 * (epic #2516, #2518).
 *
 * The page began as a watch screen on live prices only. Once orders are
 * placed on it, the price drawn has to be the price the order meets: an
 * exchange's demo environment has a book of its own (Bitget's is a thin
 * market several dollars away), so a demo account's windows show the demo
 * feed. "Only watch" (`viewOnly`, per venue, on this device) and a venue
 * with no account bound stay on live prices with nothing traded.
 *
 * One account per venue, the perps page's own choice
 * (`trade-account-store`): the same window setup never trades on an account
 * the perps page isn't showing.
 *
 * **Saved documents know nothing of this**: `okx_demo` appears only in the
 * running workspace. What is stored (layouts, popped-out windows) always
 * says `okx`, and the environment is worked out from the account when it is
 * opened (`docWithEnv`): another device may have another account selected,
 * and an older build doesn't know the demo names.
 */
export interface VenueEnv {
  /** The account orders go to; undefined = nothing is traded here */
  accountId: string | undefined;
  /** The exchange's demo environment: its feed, its tick sizes, its alerts */
  simulated: boolean;
}

/** Live prices, nothing traded */
export const WATCH_ENV: VenueEnv = { accountId: undefined, simulated: false };

interface MarketsTradeState {
  /** Venues the user only watches here */
  viewOnly: Partial<Record<ExchangeId, true>>;
  setViewOnly: (exchange: ExchangeId, on: boolean) => void;
}

export const useMarketsTradeStore = create<MarketsTradeState>()(
  persist(
    (set) => ({
      viewOnly: {},
      setViewOnly: (exchange, on) =>
        set((s) => {
          const { [exchange]: _was, ...rest } = s.viewOnly;
          return { viewOnly: on ? { ...rest, [exchange]: true } : rest };
        }),
    }),
    { name: modeScopedKey('hoko-markets-trade') },
  ),
);

export function venueEnvOf(
  exchange: ExchangeId,
  /** undefined = not loaded yet: watch until it is */
  accounts: readonly ExchangeAccount[] | undefined,
  /** The account picked for the venue (trade-account-store) */
  stored: string | undefined,
  viewOnly: boolean,
): VenueEnv {
  if (viewOnly) return WATCH_ENV;
  const accountId = pickTradeAccountId(accounts, exchange, stored);
  if (!accountId) return WATCH_ENV;
  return {
    accountId,
    simulated: accounts?.find((a) => a.id === accountId)?.simulated === true,
  };
}

/**
 * The key a window's trading layers are stored under (chart-trading.ts):
 * one per window, they live as long as its chart does
 */
export const windowTradeKey = (cellId: string) => `markets:${cellId}`;

// ---------- Vela symbols ----------

/** As `velaProviderName(exchange, true)` spells it (lib/vela/provider.ts) */
const DEMO = '_demo';
const SYMBOL = /^([A-Za-z0-9.]+?)(_demo)?(_sess)?:(.+)$/;

/** Whether a window's Vela symbol is on a venue's demo feed */
export function isDemoSymbol(symbol: string | undefined): boolean {
  return SYMBOL.exec(symbol ?? '')?.[2] !== undefined;
}

/**
 * The same contract and session mode on the venue's live or demo feed
 * (`okx_sess:BTC-USDT-PERP` ⇄ `okx_demo_sess:BTC-USDT-PERP`). A symbol that
 * isn't one of the venues' comes back as it is
 */
export function symbolWithEnv(
  symbol: string,
  simulatedOf: (exchange: string) => boolean,
): string {
  const m = SYMBOL.exec(symbol);
  if (!m) return symbol;
  const [, venue = '', , sess = '', ticker] = m;
  return `${venue}${simulatedOf(venue) ? DEMO : ''}${sess}:${ticker}`;
}

const live = () => false;

/** The name a symbol is saved and shared under */
export const savedSymbolOf = (symbol: string) => symbolWithEnv(symbol, live);

/**
 * A workspace document with every window put on the feed of its venue's
 * environment. Unreadable, or nothing to change: the very same text (the
 * store compares documents by it)
 */
export function docWithEnv(
  raw: string,
  simulatedOf: (exchange: string) => boolean,
): string {
  return mapCharts(raw, (c) => {
    const symbol = c.symbol;
    if (typeof symbol !== 'string') return c;
    const to = symbolWithEnv(symbol, simulatedOf);
    if (to === symbol) return c;
    return {
      ...c,
      symbol: to,
      // Vela writes the symbol's provider beside it
      ...(typeof c.provider === 'string'
        ? { provider: to.slice(0, to.indexOf(':')) }
        : {}),
    };
  });
}

/**
 * A workspace document as it is saved: live names, and without the layers a
 * trading window mounts (`natives`, chart-trading.ts `TRADING_NATIVES`) —
 * they belong to an account, and a build that doesn't know them couldn't
 * open the layout
 */
export function docToSave(raw: string, natives: readonly string[]): string {
  const ours = (n: unknown) =>
    natives.includes(
      typeof n === 'string'
        ? n
        : String((n as { type?: unknown } | null)?.type),
    );
  return mapCharts(docWithEnv(raw, live), (c) => {
    const ind = c.indicators as { natives?: unknown } | null | undefined;
    if (!Array.isArray(ind?.natives) || !ind.natives.some(ours)) return c;
    const kept = ind.natives.filter((n) => !ours(n));
    return { ...c, indicators: { ...ind, natives: kept } };
  });
}

function mapCharts(
  raw: string,
  map: (chart: Record<string, unknown>) => Record<string, unknown>,
): string {
  let doc: { charts?: unknown } | null;
  try {
    doc = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!Array.isArray(doc?.charts)) return raw;
  let changed = false;
  const charts = doc.charts.map((c: unknown) => {
    if (typeof c !== 'object' || c === null) return c;
    const next = map(c as Record<string, unknown>);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? JSON.stringify({ ...doc, charts }) : raw;
}
