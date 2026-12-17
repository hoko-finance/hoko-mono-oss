import { formatDecimal, formatGridDecimal } from './decimal-format';
import { alignTriggerToGrid } from './perp-leg-math';
import {
  breakevenTriggerPrice,
  fixedTriggerLevel,
  legFavorableUp,
  type TriggerLineSpec,
  type TriggerLineState,
} from './trailing-line';

/**
 * The perp breakeven line, one definition for the process that raises it
 * (engine's ratchet) and the one that has to know in advance where it will
 * land (api's protection-set check, #1586; the web preview asks api's
 * answer, and the web preview asks it too). Moved here from engine's
 * breakeven.ts unchanged: two copies of
 * the fee basis or the grid rounding would let the check pass a submit the
 * ratchet then lifts past the price, or refuse one it wouldn't.
 */

/**
 * The most favorable breakeven floor the group's fixed stops already hold
 * on this side (#1539 re-review B), 0 = none. A stop that joins the group
 * after TP1 — the user adds one while the backstop guards the rest — is
 * armed from this line, not from 0: the ratchet only ever moves a group's
 * breakeven the favorable way, and recomputing from the anchor as it is now
 * could put the new stop's line below the one the position already has
 * (e.g. after averaging down). Legs on the other side or trailing legs
 * (whose floor combines with a pullback, see ratchetPreviousFloor) don't
 * take part.
 */
export function groupHeldFloor(
  rows: readonly { spec: unknown; state: unknown }[],
  favorableUp: boolean,
): number {
  let held = 0;
  for (const r of rows) {
    const spec = r.spec as TriggerLineSpec & { kind?: string };
    if (spec.kind !== 'sl' || spec.trailing) continue;
    if (legFavorableUp(spec) !== favorableUp) continue;
    const floor = Number(
      (r.state as TriggerLineState | null)?.breakevenFloor ?? 0,
    );
    held = withHeldFloor(held, floor, favorableUp);
  }
  return held;
}

/**
 * `prev` raised (the favorable way) to `held`; 0 = unset on either side.
 * "The favorable way" is the one definition `fixedTriggerLevel` (#1484)
 */
export function withHeldFloor(
  prev: number,
  held: number,
  favorableUp: boolean,
): number {
  return (
    fixedTriggerLevel({ favorableUp, userPrice: prev, breakevenFloor: held }) ??
    0
  );
}

/**
 * Round-trip fee buffer (%) for perp breakeven. Worst-case taker on both
 * sides (OKX 0.05%/side, Bitget 0.06%/side → round trip ≤0.12%), so 0.12.
 * **Fallback only since #697**: the real basis is the open side's actual
 * rate + the account's taker rate (perpBreakevenFeePct); only a side that
 * can't be read uses one side (half) of this. For options see
 * optionBreakevenFeePct (#728).
 *
 * **Excludes funding fees** (audit M4, 2026-09-02). Perp positions settle
 * funding every 8 hours, and after a few settlements exiting at
 * `anchor × 1.0012` still loses — "breakeven" can't be honored on long
 * holds. Funding has to accumulate holding time × each period's rate, a
 * conversion that needs the funding ledger (it exists, see funding-ledger),
 * not something a constant here can fix. Until that's built, **the frontend
 * copy says so honestly**: "perps exclude funding fees" — a promise that
 * doesn't match the implementation is worse than a missing feature.
 */
export const PERP_BREAKEVEN_FEE_BUFFER_PCT = 0.12;

/**
 * Round-trip fee % for perp breakeven (Issue #697): open side + close side,
 * each falling back to **one side** of the constant above (0.06%, Bitget
 * worst-case taker) when unreadable.
 *
 * Previously both sides used the constant (worst-case taker round trip
 * 0.12%), so users on lower VIP fee tiers got a breakeven price that was too
 * high — the line sat further than true breakeven, and on a pullback the
 * stretch that should have exited at breakeven lost extra. Now:
 * - the **open side** uses the lot's **actual** open fee rate (lot ledger
 *   `entryFee / (openQty × entryPrice)`), see lotsOpenFeeRate;
 * - the **close side** uses the account's taker rate on the contract
 *   (adapter `getTakerFeeRate`; after breakeven triggers it's a market SL
 *   close, so taker).
 *
 * The fallback always errs **conservative**: unreadable means worst case —
 * better a slightly loose breakeven line than treating "unreadable" as a low
 * rate, which would make the breakeven price too low and an exit at it a
 * loss. Still **excludes funding fees** (audit M4).
 */
export function perpBreakevenFeePct(args: {
  /** Open side's actual rate (fraction); undefined = unreadable */
  openRate?: number | undefined;
  /** Close side's taker rate (fraction); undefined = unreadable */
  closeRate?: number | undefined;
}): number {
  const side = PERP_BREAKEVEN_FEE_BUFFER_PCT / 2 / 100;
  const usable = (r: number | undefined) =>
    r !== undefined && Number.isFinite(r) && r >= 0 ? r : side;
  return (usable(args.openRate) + usable(args.closeRate)) * 100;
}

/**
 * Actual open fee rate (fraction) of a set of lots: Σfees / Σopening
 * notional.
 *
 * Only fees in the **quote currency** count (USDT-margined perps charge
 * USDT): coin-denominated fees would need conversion at the price of the
 * time, which isn't done here; fall back to the constant. The `entryFee`
 * column defaults to `'0'` — it's also 0 while fees haven't been written
 * back — so a total ≤ 0 is likewise treated as "unreadable", not a zero rate
 * (promo contracts with a truly zero rate keep a bit of extra buffer as a
 * result; the safe direction). Any lot missing entry price / qty is
 * unreadable too.
 *
 * Options use the same formula (#728): a lot's entry price is the premium,
 * and fees are in the premium's currency (coin-margined charges the
 * underlying coin), so the ratio is "fees as a share of opening premium".
 * The quote currency can go by several names (USD-margined USD / USDC, see
 * optionPremiumCcys), hence a set.
 */
export function lotsOpenFeeRate(
  lots: readonly {
    entryFee: string;
    feeCurrency: string | null;
    openQty: string;
    entryPrice: string | null;
  }[],
  quoteCcy: string | readonly string[],
): number | undefined {
  if (!lots.length) return undefined;
  const ccys: readonly string[] =
    typeof quoteCcy === 'string' ? [quoteCcy] : quoteCcy;
  let fee = 0;
  let notional = 0;
  for (const l of lots) {
    if (l.feeCurrency === null || !ccys.includes(l.feeCurrency))
      return undefined;
    const f = Number(l.entryFee);
    const n = Number(l.openQty) * Number(l.entryPrice);
    if (!Number.isFinite(f) || !(n > 0)) return undefined;
    fee += f;
    notional += n;
  }
  const rate = fee / notional;
  return rate > 0 && Number.isFinite(rate) ? rate : undefined;
}

/**
 * The breakeven floor as stored (#1542): on the contract's tick grid,
 * rounded **protectively** — towards the position's profit side (a long
 * stop up, a short stop down), so rounding never puts the line back under
 * the fee-adjusted breakeven price. Without a tick (options, or the perp
 * grid unreadable) it's stored as computed, through decStr (#399).
 */
export function breakevenFloorOnGrid(
  raw: number,
  favorableUp: boolean,
  tick: number | undefined,
): string {
  return tick && tick > 0
    ? formatGridDecimal(alignTriggerToGrid(raw, favorableUp, tick), tick)
    : formatDecimal(raw, 12);
}

/**
 * The line the ratchet writes for a perp stop (#1586): breakeven of `anchor`
 * with the round-trip fee, never less favorable than `current` (the floor
 * the leg — or its group — already holds), on the contract's tick grid,
 * rounded protectively. Exactly engine's `applyBreakeven` arithmetic for a
 * fixed perp leg; api asks it before writing a set that the sweep will
 * raise.
 */
export function perpBreakevenLine(args: {
  anchor: number;
  /** Floor already held (withHeldFloor of the leg's and the group's); 0 = none */
  current: number;
  feePct: number;
  favorableUp: boolean;
  tick: number | undefined;
}): string {
  return breakevenFloorOnGrid(
    breakevenTriggerPrice(
      args.anchor,
      args.current,
      args.feePct,
      args.favorableUp,
    ),
    args.favorableUp,
    args.tick,
  );
}

/**
 * Is a stop line already past the price — would a stop at `line` trigger
 * now? A long stop (favorable up) fires when the price is at or below it, a
 * short stop at or above. The same comparison engine's trigger check makes.
 */
export function stopLineCrossed(args: {
  line: number;
  price: number;
  favorableUp: boolean;
}): boolean {
  return args.favorableUp ? args.price <= args.line : args.price >= args.line;
}

/**
 * Should the ratchet **hold** a perp stop at the line its group already has
 * instead of raising it (#1586, rule C)? Only a later raise: the group (or
 * the leg) already holds a breakeven line (`current > 0`), and the new line
 * would be past the price — an add re-anchored the average higher (fill
 * re-anchoring of an order that keeps filling), or a stop joined the group
 * after TP1 on a higher average. Raised there, the stop fired on the spot
 * and closed the whole rest at market, the added part included.
 *
 * Held = the floor stays where it is (never lowered) and the leg is marked
 * provisional, so the sweep tries again and raises once the price is back
 * on the safe side. A price that can't be read holds too: the cost is a
 * raise one sweep later, the alternative a market close on a guess.
 *
 * The **first** raise after TP1 (`current === 0`) is never held: the price
 * is on the safe side of breakeven at that moment by construction, and a
 * pullback afterwards closing at breakeven is the feature.
 *
 * "By construction" is about the **breakeven** line only. A ladder stop
 * (#2232) with no line held can be due straight for rung ≥ 2 — its first
 * raise is then to TP(k−1), which the price may have fallen back through —
 * and this function still answers "don't hold". That is left as is on
 * purpose, not overlooked (release #2243 review): the one path that writes
 * such a leg, the protection-set editor, refuses the submit while that line
 * is past the price (api `perpBreakevenAhead` → `breakeven_line_crossed`),
 * and a stop that had been at TP(k−1) in time would have fired on the same
 * pullback. Before relying on this for a new writer of ladder legs, see
 * #2247.
 */
export function perpBreakevenHold(args: {
  current: number;
  next: number;
  price: number | undefined;
  favorableUp: boolean;
}): boolean {
  if (!(args.current > 0)) return false;
  // Not a raise: the line doesn't move
  if (args.next === args.current) return false;
  if (args.price === undefined || !Number.isFinite(args.price)) return true;
  return stopLineCrossed({
    line: args.next,
    price: args.price,
    favorableUp: args.favorableUp,
  });
}

/**
 * How many ticks the ladder leaves between a rung's trigger price and the
 * stop it moves there (#2232, Discussion #2231 point 4), toward the entry. A
 * stop exactly on TP(k−1) sits where price just traded through and is the
 * first thing a wick back sweeps; two ticks is the smallest step that isn't
 * on the line, small enough that the locked profit is still TP(k−1)'s. A
 * constant on purpose — not a user setting — so it can be tuned in one
 * place.
 */
export const LADDER_BUFFER_TICKS = 2;

/**
 * Where the breakeven ladder (#2232) puts the stop, one definition for the
 * ratchet (engine) and the prediction (api / web): `undefined` = no rung
 * filled yet.
 *
 * - Rungs are the position's fixed TP prices (the group's legs plus
 *   `state.ladderFilledRungs` carried from earlier groups), ordered by
 *   distance from the anchor, nearest = TP1 (point 2). Duplicates collapse;
 *   prices on the losing side of the anchor are not rungs.
 * - The farthest filled rung decides (point 3: any fill counts, and limit
 *   TPs can fill out of order — what matters is how far price has gone).
 *   TP1 → `breakeven` (the fee-adjusted line, exactly what `entry` mode
 *   moves to); TPk (k ≥ 2) → TP(k−1)'s price, `LADDER_BUFFER_TICKS` toward
 *   the anchor, never less favorable than `breakeven`.
 *
 * `rung` is 1-based and is what `state.ladderRungApplied` stores. `line` is
 * raw: the caller combines it with the floor already held (only ever the
 * favorable way) and puts it on the grid with `breakevenFloorOnGrid`.
 */
export function ladderTarget(args: {
  rungs: readonly { price: number; filled: boolean }[];
  anchor: number;
  favorableUp: boolean;
  /** Contract tick; absent / ≤ 0 = no buffer */
  tick: number | undefined;
  /** The fee-adjusted breakeven line (rung 1), raw */
  breakeven: number;
}): { rung: number; line: number } | undefined {
  const { anchor, favorableUp } = args;
  const byPrice = new Map<number, boolean>();
  for (const r of args.rungs) {
    if (!Number.isFinite(r.price) || r.price <= 0) continue;
    if (favorableUp ? r.price <= anchor : r.price >= anchor) continue;
    byPrice.set(r.price, (byPrice.get(r.price) ?? false) || r.filled);
  }
  const ordered = [...byPrice.entries()].sort(
    ([a], [b]) => Math.abs(a - anchor) - Math.abs(b - anchor),
  );
  let farthest = -1;
  ordered.forEach(([, filled], i) => {
    if (filled) farthest = i;
  });
  if (farthest < 0) return undefined;
  if (farthest === 0) return { rung: 1, line: args.breakeven };
  const prev = ordered[farthest - 1]?.[0];
  if (prev === undefined) return undefined;
  const buffer =
    args.tick && args.tick > 0 ? LADDER_BUFFER_TICKS * args.tick : 0;
  const line = favorableUp ? prev - buffer : prev + buffer;
  return {
    rung: farthest + 1,
    line: favorableUp
      ? Math.max(line, args.breakeven)
      : Math.min(line, args.breakeven),
  };
}

/**
 * The position's ladder rungs (#2232), one reading for the ratchet (engine
 * `groupLadderRungs`) and the preview (api's conditional-order view, #2244):
 * the group's fixed TP legs (any status — a filled TP is usually done) with
 * "filled" = its child orders have fills (Discussion #2231 point 3), plus the
 * rungs api carried over from earlier groups (`state.ladderFilledRungs`, on
 * any leg of the group). Trailing TPs have no price and are not rungs (the
 * save gate refuses them with the ladder; a leg that got here anyway just
 * doesn't count). Moved here from engine unchanged: a preview that read the
 * rungs another way would announce a stop the ratchet then doesn't move to.
 */
export function ladderRungsOf(args: {
  tpRows: readonly { id: string; spec: unknown }[];
  closedByTp: ReadonlyMap<string, number>;
  carried: readonly (readonly string[] | undefined)[];
}): { price: number; filled: boolean }[] {
  const out: { price: number; filled: boolean }[] = [];
  for (const tp of args.tpRows) {
    const spec = tp.spec as {
      kind?: string;
      trailing?: unknown;
      trigger?: { price?: string } | undefined;
    };
    if (spec.kind !== 'tp' || spec.trailing) continue;
    const price = Number(spec.trigger?.price);
    if (!(price > 0)) continue;
    out.push({ price, filled: (args.closedByTp.get(tp.id) ?? 0) > 0 });
  }
  for (const list of args.carried)
    for (const p of list ?? []) {
      const price = Number(p);
      if (price > 0) out.push({ price, filled: true });
    }
  return out;
}

/**
 * Where the ladder will put the stop when the **next** rung fills (#2244):
 * the chart's "after the next TP, the stop moves to X". The next rung is the
 * nearest unfilled one beyond the farthest filled (TP1 when none filled);
 * marked filled, `ladderTarget` gives its line, which — like the ratchet —
 * only ever moves the favorable way from the line the stop already holds
 * (`held`, 0 = none) and is put on the grid protectively. `undefined` = no
 * rung left to fill (the last one filled, or no fixed TP at all).
 *
 * `breakeven` is the fee-adjusted line (raw). Engine reads the open side's
 * real fee rate from the lot ledger, which the chart doesn't have — callers
 * that pass an estimate get an estimate for rung 1 (and for the rare rung
 * that `ladderTarget` clamps to breakeven); every other rung is exact.
 */
export function ladderNextTarget(args: {
  rungs: readonly { price: number; filled: boolean }[];
  anchor: number;
  favorableUp: boolean;
  tick: number | undefined;
  breakeven: number;
  /** Line the stop already holds (breakeven floor), 0 = none */
  held: number;
}): { rung: number; tpPrice: number; line: string } | undefined {
  const { anchor, favorableUp } = args;
  const byPrice = new Map<number, boolean>();
  for (const r of args.rungs) {
    if (!Number.isFinite(r.price) || r.price <= 0) continue;
    if (favorableUp ? r.price <= anchor : r.price >= anchor) continue;
    byPrice.set(r.price, (byPrice.get(r.price) ?? false) || r.filled);
  }
  const ordered = [...byPrice.entries()].sort(
    ([a], [b]) => Math.abs(a - anchor) - Math.abs(b - anchor),
  );
  let farthest = -1;
  ordered.forEach(([, filled], i) => {
    if (filled) farthest = i;
  });
  const next = ordered[farthest + 1];
  if (!next) return undefined;
  const target = ladderTarget({
    rungs: [...args.rungs, { price: next[0], filled: true }],
    anchor,
    favorableUp,
    tick: args.tick,
    breakeven: args.breakeven,
  });
  if (!target) return undefined;
  return {
    rung: target.rung,
    tpPrice: next[0],
    line: breakevenFloorOnGrid(
      withHeldFloor(args.held, target.line, favorableUp),
      favorableUp,
      args.tick,
    ),
  };
}
