import {
  type Candle,
  candleIntervalMs,
  type DraftRiskAtrInterval,
  type ExchangeId,
} from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, queryInit } from '@/lib/api';
import { marketEnvOf } from '@/lib/market-live';
import type { AtrStop, StopPct } from '@/lib/perp-loss-sizing';
import { usePerpSimulated } from '@/lib/perp-orders';
import { useDraftRisk } from '@/lib/trade-prefs';
import { atr } from '@/lib/vela/study-math';

/**
 * The trade settings' stop distance for one contract (#2514): the stop
 * percent, or multiple × ATR worked out from the contract's own candles.
 *
 * - Candles: the exchange and environment the order goes to, last price, at
 *   the interval picked in the settings — not the chart's bars, which may be
 *   Heikin Ashi, regular-hours only or another interval;
 * - **Closed bars only**, judged by when the request was sent: the bar still
 *   forming then is dropped for good, never counted as closed later just
 *   because the clock moved on. So the distance, and with it the size, holds
 *   still for a whole bar (and the server's one-off strategy dedupe reuses
 *   one row for it);
 * - No value → no order: loading, failed, too few bars. Never the stop
 *   percent instead — that is another stop and another size than the user set.
 */

/**
 * How long after its end a bar counts as closed. The api's latest page may be
 * up to 3 s old (`candlesCacheTtlMs`), i.e. hold the bar as it was just
 * before the end; the rest is room for a clock a little ahead
 */
export const ATR_CLOSE_GRACE_MS = 5_000;

/** Next try when one is overdue (a failed read, a tab back from sleep) */
const ATR_RETRY_MS = 15_000;

/** One page: the api's cap. ≥ 6 × the longest length, enough for the smoothing */
const ATR_BARS = 300;

export interface AtrCandles {
  /** Ascending; the last may still be forming */
  candles: readonly Candle[];
  /** When the request was sent (ms) */
  at: number;
}

/** The end of the last bar that counts as closed at `at` */
function lastCloseAt(at: number, ms: number): number {
  return Math.floor((at - ATR_CLOSE_GRACE_MS) / ms) * ms;
}

/**
 * Multiple × ATR ÷ the last closed price, in %. undefined with fewer than
 * length + 1 closed bars (the first true range needs a previous close)
 */
export function atrChangePct(
  data: AtrCandles,
  p: { mult: number; length: number; intervalMs: number },
): number | undefined {
  const end = lastCloseAt(data.at, p.intervalMs);
  const bars = data.candles
    .filter((c) => c.ts + p.intervalMs <= end)
    .map((c) => ({
      time: c.ts,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
    }));
  if (bars.length <= p.length) return undefined;
  const value = atr(bars, p.length).at(-1);
  const close = bars.at(-1)?.close;
  if (value === undefined || close === undefined || !(close > 0))
    return undefined;
  const pct = (p.mult * value * 100) / close;
  return Number.isFinite(pct) && pct > 0 ? pct : undefined;
}

/**
 * ms until the read after the next close; a fixed gap when overdue. Aimed at
 * an absolute moment because react-query restarts the timer on every render
 * (perp-positions-poll.ts)
 */
export function atrRefetchIn(
  at: number | undefined,
  intervalMs: number,
  now: number,
): number {
  if (at === undefined) return ATR_RETRY_MS;
  const due = lastCloseAt(at, intervalMs) + intervalMs + ATR_CLOSE_GRACE_MS;
  return due - now > 0 ? due - now : ATR_RETRY_MS;
}

/**
 * Whether candles read at `at` are too old to size on: two closes missed
 * (reads failing, or a machine back from sleep before the next one lands)
 */
export function atrStale(at: number, intervalMs: number, now: number): boolean {
  return (
    lastCloseAt(now, intervalMs) - lastCloseAt(at, intervalMs) > intervalMs
  );
}

function useAtrCandles(
  exchange: ExchangeId | undefined,
  symbol: string,
  interval: DraftRiskAtrInterval,
  enabled: boolean,
) {
  const simulated = usePerpSimulated(exchange);
  const ms = candleIntervalMs[interval];
  return useQuery({
    queryKey: [
      'perp-atr-candles',
      exchange,
      marketEnvOf(simulated),
      symbol,
      interval,
    ],
    queryFn: async ({ signal }): Promise<AtrCandles> => {
      const at = Date.now();
      const res = await api.perps.candles.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            symbol,
            interval,
            limit: String(ATR_BARS),
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return { candles: await res.json(), at };
    },
    enabled: enabled && exchange !== undefined && simulated !== undefined,
    staleTime: 60_000,
    refetchInterval: (q) => atrRefetchIn(q.state.data?.at, ms, Date.now()),
  });
}

/**
 * The stop distance every order path sizes and places its stop by: the
 * number (stop percent) or the ATR stop. Same query for every caller, so
 * they always hold the same distance
 */
export function useStopPct(
  exchange: ExchangeId | undefined,
  symbol: string,
): StopPct {
  const { stopBasis, costPct, atrMult, atrLength, atrInterval } =
    useDraftRisk();
  const on = stopBasis === 'atr';
  const q = useAtrCandles(exchange, symbol, atrInterval, on);
  const ms = candleIntervalMs[atrInterval];
  const data = q.data;
  const old = data !== undefined && atrStale(data.at, ms, Date.now());
  const failed = q.isError;
  return useMemo((): StopPct => {
    if (!on) return costPct;
    const base = { mult: atrMult, length: atrLength, interval: atrInterval };
    const none = (unready: AtrStop['unready'] & string): AtrStop => ({
      ...base,
      changePct: undefined,
      unready,
    });
    if (data === undefined || old) return none(failed ? 'failed' : 'loading');
    const changePct = atrChangePct(data, { ...base, intervalMs: ms });
    return changePct === undefined ? none('short') : { ...base, changePct };
  }, [on, costPct, atrMult, atrLength, atrInterval, data, old, failed, ms]);
}
