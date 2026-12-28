import type { ExchangeId, PerpMarginMode } from '@hoko/schemas';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { PerpLeverageSides } from '@/components/perp-leverage-dialog';
import { parsePerpSymbol } from '@/lib/perp-format';
import { usePerpLeverageInfo, usePerpPositions } from '@/lib/perp-orders';
import { useTradeAccountId } from '@/lib/trade-account';
import type { QuickTradeForm } from '@/lib/vela/quick-trade-bridge';
import { useWindowTicker } from './window-ticker';

/**
 * The order parameters of one 「行情」 window (epic #2516, #2520). On the
 * perps page they are the order panel's; this page has none, so each window
 * works them out for its own contract:
 *
 * - margin mode: the one its position on this contract already uses (a
 *   second order in the other mode would open a separate position beside
 *   it), isolated without one — the order panel's default, for its reason:
 *   losses stop at this order's margin;
 * - leverage: the contract's setting on the exchange, as read. Placing sets
 *   the leverage it is given, so until both sides are read nothing can be
 *   placed: a default here would change the user's setting unseen. A
 *   contract never set on the exchange has nothing to read: the user sets it
 *   then (`leverageUnset`);
 * - size: not here. With no market popover on this page the chart's orders
 *   go by the trade settings' loss amount and stop distance, percent or ATR
 *   (`pickPopoverShown` false, quick-trade-qty.ts);
 * - no TP/SL strategy: only the market popover attaches one.
 */
export function windowMarginMode(
  positions:
    | readonly {
        accountId?: string | undefined;
        ref: { symbol: string };
        marginMode?: PerpMarginMode | undefined;
      }[]
    | undefined,
  accountId: string | undefined,
  symbol: string,
): PerpMarginMode {
  const held = positions?.find(
    (p) =>
      p.ref.symbol === symbol &&
      (p.accountId === undefined || p.accountId === accountId),
  );
  return held?.marginMode ?? 'isolated';
}

const UNITS: QuickTradeForm['qtyUnits'] = ['base'];
const keepUnit = () => {};

/**
 * Until the next read of a leverage that didn't come, after `misses` in a
 * row: 10, 20, 40, then every 60 s. It is private REST and six windows may
 * be asking; if a rate limit is why it didn't come, a steady beat keeps it
 * there
 */
export const leverageRetryMs = (misses: number) =>
  Math.min(60_000, 10_000 * 2 ** Math.max(0, misses - 1));

/**
 * How long a leverage already read stands in while later reads fail. Placing
 * sets the leverage it is given, so it can't stand in for ever: the user may
 * have changed it in the exchange's own app meanwhile
 */
export const LEVERAGE_KEEP_MS = 5 * 60_000;

/**
 * `form` undefined = not ready: every order entry says so and sends nothing.
 *
 * Two ways to have no leverage, told apart because only one mends itself:
 * - `leverageFailed`: it was asked for and couldn't be read (`error` in a 200,
 *   or the request itself);
 * - `leverageUnset`: it was read, and the exchange has none for this contract
 *   in this margin mode. Bitget lists only the pairs the user has set, per
 *   mode, so a contract never set — or set in cross only, asked in isolated —
 *   reads empty however often it is asked. The user has to set it.
 *
 * Both are asked again by themselves, since nothing can be ordered here until
 * it is known (the perps page's panel has a default to fall back on, this
 * page doesn't); an unset one may be set in the exchange's own app. By
 * react-query's own interval: it stops in a hidden tab, and windows on one
 * contract share one request.
 *
 * A failed read after a good one keeps the good one for `LEVERAGE_KEEP_MS`
 * (#2598): the api answers a failure with 200 and `error`, which replaces the
 * query's data, so one rate-limited refresh on focus used to stop ordering on
 * a chart that knew its leverage. It is still asked again meanwhile.
 *
 * `confirmLeverage`: what the user just set, used while the exchange still
 * reads empty. It normally reads back at once; an OKX portfolio-margin
 * account's cross leverage never does (getLeverage in the adapter), and
 * would send the user back to the dialog forever
 */
export function useWindowForm(
  exchange: ExchangeId,
  simulated: boolean,
  symbol: string,
): {
  form: QuickTradeForm | undefined;
  marginMode: PerpMarginMode;
  leverageFailed: boolean;
  leverageUnset: boolean;
  leverageQ: ReturnType<typeof usePerpLeverageInfo>;
  confirmLeverage: (next: PerpLeverageSides) => void;
} {
  const accountId = useTradeAccountId(exchange);
  const positions = usePerpPositions(exchange);
  const marginMode = windowMarginMode(
    positions.data?.positions,
    accountId,
    symbol,
  );
  /** The query's read count when it last had the leverage */
  const readAt = useRef(0);
  const leverageQ = usePerpLeverageInfo(
    exchange,
    symbol,
    marginMode,
    undefined,
    useCallback(({ state }) => {
      const reads = state.dataUpdateCount + state.errorUpdateCount;
      if (state.data?.long !== undefined && state.data.short !== undefined) {
        readAt.current = reads;
        return false;
      }
      return leverageRetryMs(reads - readAt.current);
    }, []),
  );
  const leverage = leverageQ.data;
  const readKey = `${exchange}|${accountId}|${symbol}|${marginMode}`;
  /** The last leverage read, and for what */
  const good = useRef<PerpLeverageSides & { key: string; at: number }>(null);
  if (leverage?.long !== undefined && leverage.short !== undefined)
    good.current = {
      key: readKey,
      at: leverageQ.dataUpdatedAt,
      long: leverage.long,
      short: leverage.short,
    };
  const kept =
    leverage?.error !== undefined &&
    good.current?.key === readKey &&
    leverageQ.dataUpdatedAt - good.current.at < LEVERAGE_KEEP_MS
      ? good.current
      : undefined;
  const { last, mark } = useWindowPrices(exchange, simulated, symbol);
  // Kept with its margin mode: cross and isolated are two settings
  const [confirmed, setConfirmed] = useState<
    PerpLeverageSides & { marginMode: PerpMarginMode }
  >();
  const own = confirmed?.marginMode === marginMode ? confirmed : undefined;
  const long = leverage?.long ?? own?.long ?? kept?.long;
  const short = leverage?.short ?? own?.short ?? kept?.short;
  const synced = long !== undefined && short !== undefined;
  /** Which mode to order in isn't known before the positions are */
  const known = positions.data !== undefined;
  const form = useMemo((): QuickTradeForm | undefined => {
    if (!known || !(last > 0)) return undefined;
    return {
      exchange,
      symbol,
      base: parsePerpSymbol(symbol).base,
      lastPrice: last,
      markPrice: mark > 0 ? mark : last,
      book: undefined,
      qtyUnit: 'base',
      qtyUnits: UNITS,
      setQtyUnit: keepUnit,
      marginMode,
      leverage: { long: long ?? 0, short: short ?? 0 },
      leverageSynced: synced,
      template: undefined,
      templatesUnready: undefined,
      templateBlocked: undefined,
    };
  }, [known, exchange, symbol, last, mark, marginMode, long, short, synced]);
  const failed = leverageQ.isError || leverage?.error !== undefined;
  return {
    form,
    marginMode,
    leverageFailed: !synced && failed,
    leverageUnset: !synced && !failed && leverage !== undefined,
    leverageQ,
    confirmLeverage: useCallback(
      (next) => setConfirmed({ ...next, marginMode }),
      [marginMode],
    ),
  };
}

/** Last and mark price of the window's ticker */
function useWindowPrices(
  exchange: ExchangeId,
  simulated: boolean,
  symbol: string,
): { last: number; mark: number } {
  const ticker = useWindowTicker(exchange, simulated, symbol);
  return { last: Number(ticker?.last), mark: Number(ticker?.markPrice) };
}
