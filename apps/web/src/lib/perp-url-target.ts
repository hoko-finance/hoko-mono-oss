import type { ExchangeId } from '@hoko/schemas';
import { PERP_TRADE_EXCHANGES } from '@/lib/perp-orders';

/**
 * `/perps?ex=<exchange>&symbol=<symbol>` (#1901): the live ⇄ paper links
 * (lib/paper-mode.ts `perpsUrl`) carry the venue and contract across
 * origins, so a hop lands on the same market instead of the defaults.
 *
 * Anything else in those params is ignored rather than trusted: an exchange
 * outside the perps venues would select a venue the page can't trade, and a
 * malformed symbol would fetch a contract that 404s (the page then falls
 * back to the top contract anyway, but with a flash of "—").
 */
const SYMBOL_RE = /^[A-Z0-9]{1,20}-[A-Z0-9]{1,10}-PERP$/;

export interface PerpUrlTarget {
  exchange?: ExchangeId;
  symbol?: string;
}

export function readPerpUrlTarget(search: string): PerpUrlTarget {
  const params = new URLSearchParams(search);
  const ex = params.get('ex');
  const symbol = params.get('symbol')?.toUpperCase();
  return {
    exchange: PERP_TRADE_EXCHANGES.find((e) => e === ex),
    symbol: symbol && SYMBOL_RE.test(symbol) ? symbol : undefined,
  };
}

/**
 * The search string with the two params removed: they're a one-shot
 * hand-off, and left in the address bar they'd re-apply on every refresh
 * after the user has switched elsewhere
 */
export function withoutPerpUrlTarget(search: string): string {
  const params = new URLSearchParams(search);
  params.delete('ex');
  params.delete('symbol');
  const rest = params.toString();
  return rest ? `?${rest}` : '';
}
