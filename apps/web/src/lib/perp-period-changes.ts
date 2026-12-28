import type { Candle, ExchangeId } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { api, queryInit } from '@/lib/api';
import { type DirectDeps, withDirectHistory } from '@/lib/direct-candles';
import { marketEnvOf } from '@/lib/market-live';

/**
 * The "Today / 7D / 30D / 90D / 180D" change row at the bottom of the
 * small-screen chart page (#609).
 *
 * Definition (computed on daily candles; the exchange's 1D opens at UTC+8):
 * - **Today**: relative to **today's daily candle open**;
 * - **N days**: relative to **the close of the daily candle N days ago** —
 *   i.e. "N full trading days + today's progress so far".
 * The numerator is always the latest price (the live price passed by the
 * caller, falling back to the last candle's close), so this row's numbers
 * move together with the price at the top.
 *
 * Not enough data (a new coin listed under 180 days) gives undefined and the
 * UI shows "—", rather than padding with the earliest candle — then 180D
 * would really be "since listing": the number right, the meaning wrong.
 */

export const PERIODS = [
  { key: 'today', days: 0 },
  { key: '7d', days: 7 },
  { key: '30d', days: 30 },
  { key: '90d', days: 90 },
  { key: '180d', days: 180 },
] as const;

export type PeriodKey = (typeof PERIODS)[number]['key'];

/** Daily candles needed for 180D: today's + the 180 before it */
const DAILY_BARS_NEEDED = 181;

/**
 * `daily` is ascending by time, the last one is today (still forming);
 * returns a fraction (0.0123 = +1.23%)
 */
export function periodChanges(
  daily: Candle[],
  last?: number,
): Record<PeriodKey, number | undefined> {
  const n = daily.length;
  const today = daily[n - 1];
  const price =
    last !== undefined && Number.isFinite(last) && last > 0
      ? last
      : Number(today?.close);
  const change = (base: number | undefined) =>
    base !== undefined && base > 0 && Number.isFinite(price)
      ? price / base - 1
      : undefined;
  const out = {} as Record<PeriodKey, number | undefined>;
  for (const p of PERIODS) {
    if (p.days === 0) {
      out[p.key] = change(today ? Number(today.open) : undefined);
      continue;
    }
    const bar = daily[n - 1 - p.days];
    out[p.key] = change(bar ? Number(bar.close) : undefined);
  }
  return out;
}

/**
 * Fetch 181 daily candles: the latest page first, then page back from the
 * earliest one if short (#597's `before`). One page can't be relied on:
 * Bitget's daily page has only 90 candles (each request covers only 90 days),
 * so 180D needs two more pages. At most 3 pages, enough for Bitget's 270;
 * coins listed under 180 days stop on an empty page.
 */
export async function fetchDailyForPeriods(
  fetchPage: (before?: number) => Promise<Candle[]>,
): Promise<Candle[]> {
  let rows = await fetchPage();
  for (let i = 0; i < 3 && rows.length < DAILY_BARS_NEEDED; i++) {
    const first = rows[0];
    if (!first) break;
    const older = (await fetchPage(first.ts)).filter((c) => c.ts < first.ts);
    if (!older.length) break;
    rows = [...older, ...rows];
  }
  return rows;
}

/**
 * `fetchDailyForPeriods` for one contract: the latest page from the api, the
 * older ones straight from the exchange like the charts' (#2602) — this row
 * used to send its two Bitget history pages through our one egress IP on
 * every small-screen chart opened
 */
export function fetchPerpDaily(
  c: { exchange: ExchangeId; simulated: boolean; symbol: string },
  viaApi: (args: {
    symbol: string;
    interval: '1D';
    limit: number;
    before?: number;
  }) => Promise<Candle[]>,
  deps?: DirectDeps,
): Promise<Candle[]> {
  const fetchPage = withDirectHistory(
    { exchange: c.exchange, simulated: c.simulated, priceType: 'last' },
    viaApi,
    deps,
  );
  return fetchDailyForPeriods((before) =>
    fetchPage({
      symbol: c.symbol,
      interval: '1D',
      limit: 300,
      ...(before === undefined ? {} : { before }),
    }),
  );
}

export function usePerpDailyCandles(
  exchange: ExchangeId | undefined,
  simulated: boolean | undefined,
  symbol: string,
) {
  const env = marketEnvOf(simulated);
  return useQuery({
    queryKey: ['perp-daily-periods', exchange, env, symbol],
    queryFn: ({ signal }) =>
      fetchPerpDaily(
        {
          exchange: exchange as ExchangeId,
          simulated: simulated === true,
          symbol,
        },
        async ({ interval, limit, before }) => {
          const res = await api.perps.candles.$get(
            {
              query: {
                exchange: exchange as ExchangeId,
                symbol,
                interval,
                limit: String(limit),
                simulated: simulated ? 'true' : 'false',
                ...(before === undefined ? {} : { before: String(before) }),
              },
            },
            queryInit(signal),
          );
          if (!res.ok) throw new Error((await res.json()).error);
          return res.json();
        },
      ),
    enabled: exchange !== undefined && simulated !== undefined,
    // The bases are closed daily candles that change once a day; the
    // numerator (latest price) is passed live by the caller
    staleTime: 5 * 60_000,
    retry: false,
  });
}
