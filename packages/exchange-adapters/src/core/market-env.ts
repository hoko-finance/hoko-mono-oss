import type { ExchangeId } from '@hoko/schemas';
import type { AdapterConfig } from './registry';

/**
 * Environment dimension of public market data (demo trading / live).
 *
 * Demo trading is not "a copy of live market data" — each of the three
 * integrated exchanges has its own separate matching book:
 * - Deribit Test: separate domain test.deribit.com; underlying prices can
 *   differ noticeably from live;
 * - OKX Demo: same domain + `x-simulated-trading: 1` header (public WS on a
 *   separate wspap domain). Perp/spot quotes are fed from live and look the
 *   same, but **the order book is demo trading's own** — especially for
 *   options (dozens of levels live, often a lone single level in demo). The
 *   instrument table differs too: the BTC-USD option family has 648
 *   instruments live / 460 in demo, same expiries but strikes missing on
 *   both sides.
 * - Bitget Demo: same domain + `paptrading: 1` header (public WS on a separate
 *   wspap domain). **Public REST honors this header too** — tested
 *   2026-08-29, BTCUSDT at the same moment: without header last=77816 / with
 *   header last=77797.5, and the demo spread is clearly wider. bitget used to
 *   be missing from this table, so demo accounts' perp page was reading the
 *   live book all along (same class of problem as the one OKX had and fixed).
 *
 * So any public data "shown to demo accounts, or used to price demo orders"
 * must be fetched from the demo environment. This is the only place the
 * check lives; api / engine / fanout channel names share it — no separate
 * copies.
 */
export type MarketEnv = 'live' | 'demo';

/**
 * Exchanges with a separate public market-data environment → that
 * environment's connection overrides (absent = no separate environment)
 */
const DEMO_PUBLIC: Partial<
  Record<
    ExchangeId,
    AdapterConfig['endpoints'] & {
      headers?: Record<string, string>;
    }
  >
> = {
  deribit: {
    rest: 'https://test.deribit.com',
    ws: 'wss://test.deribit.com/ws/api/v2',
  },
  okx: {
    // REST is the same domain, environment switched by request header; public
    // WS is a separate domain
    ws: 'wss://wspap.okx.com:8443/ws/v5/public',
    headers: { 'x-simulated-trading': '1' },
  },
  bitget: {
    // Same shape as OKX: REST same domain via the `paptrading` header, public
    // WS on the wspap host (the WS side doesn't send this header; the
    // environment is decided entirely by host, see adapters/bitget/index.ts)
    ws: 'wss://wspap.bitget.com/v3/ws/public',
    headers: { paptrading: '1' },
  },
};

/**
 * Account demo flag → public market-data environment.
 * Exchanges without demo public market data always fall back to live (read
 * live data), keeping clients and cache buckets on the same check, so there
 * is never "a demo bucket holding live data".
 */
export function marketEnvFor(
  exchange: ExchangeId,
  simulated: boolean | undefined,
): MarketEnv {
  return simulated === true && DEMO_PUBLIC[exchange] !== undefined
    ? 'demo'
    : 'live';
}

/**
 * Environment overrides for the public client (live has none → undefined,
 * using the adapter's default endpoints)
 */
export function publicEnvConfig(
  exchange: ExchangeId,
  env: MarketEnv,
): AdapterConfig | undefined {
  if (env === 'live') return undefined;
  const demo = DEMO_PUBLIC[exchange];
  if (!demo) return undefined;
  const { headers, ...endpoints } = demo;
  return { endpoints, ...(headers ? { headers } : {}) };
}

/**
 * Environment bucket suffix for cache keys / fanout channel names (empty for
 * live, so existing keys stay unchanged)
 */
export function marketEnvTag(env: MarketEnv): string {
  return env === 'demo' ? ':demo' : '';
}
