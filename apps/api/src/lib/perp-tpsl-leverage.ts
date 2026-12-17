import type { PerpLeverageSetting } from '@hoko/exchange-adapters';
import { type PerpTpslRule, perpRulesNeedLeverage } from '@hoko/schemas';

/**
 * ROE-based TP/SL must be converted into a price-move percentage using the
 * leverage of **this particular order** (Issue #924). The three entry points
 * (regular order / plan order / attaching to a position) each know where
 * "this order's" leverage comes from; how to fetch it and how to fail live
 * here, not in a copy per entry point.
 *
 * Lookup order:
 * 1. `known`: the multiplier carried in the request (the exchange is set to
 *    it before placing the order), or the multiplier on the position
 *    snapshot;
 * 2. only when absent, read the exchange's current setting (`getLeverage`),
 *    taking the long or short side according to the opening direction.
 *
 * If the rules contain no ROE, **don't fetch** — no extra exchange call for
 * a number nobody uses, and an exchange that can't report leverage (Deribit
 * has no per-contract leverage) doesn't get an order rejected that only uses
 * price-move percentages.
 *
 * fail-closed: if leverage is needed but unavailable, reject the whole
 * order. A stop-loss placed at a guessed multiplier lands at the wrong price,
 * which, like "place the order now, add protection later", leaves the user
 * believing they are protected. A read that throws gives 502 (most likely
 * transient; the user can just retry); a read that returns no multiplier for
 * this side gives 422 (the contract never had one set; the user sets it once
 * in the panel).
 */
export type TpslLeverageResult =
  | { ok: true; leverage?: number }
  | { ok: false; status: 422 | 502; reason: 'tpsl_leverage_unavailable' };

export async function tpslLeverage(args: {
  rules: readonly PerpTpslRule[] | null | undefined;
  known: number | undefined;
  side: 'long' | 'short';
  /**
   * Reads the exchange's current setting; resolves to undefined when the
   * exchange doesn't implement getLeverage
   */
  read: () => Promise<PerpLeverageSetting | undefined>;
}): Promise<TpslLeverageResult> {
  if (!args.rules || !perpRulesNeedLeverage(args.rules)) return { ok: true };
  if (validLeverage(args.known)) return { ok: true, leverage: args.known };
  let setting: PerpLeverageSetting | undefined;
  try {
    setting = await args.read();
  } catch (e) {
    console.warn(
      `[perp-tpsl-leverage] getLeverage failed: ${e instanceof Error ? e.message : e}`,
    );
    return { ok: false, status: 502, reason: 'tpsl_leverage_unavailable' };
  }
  const lev = args.side === 'long' ? setting?.long : setting?.short;
  return validLeverage(lev)
    ? { ok: true, leverage: lev }
    : { ok: false, status: 422, reason: 'tpsl_leverage_unavailable' };
}

function validLeverage(n: number | undefined): n is number {
  return n !== undefined && Number.isFinite(n) && n > 0;
}
