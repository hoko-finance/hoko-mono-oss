import { schema } from '@hoko/db';
import {
  DELTA_RANGE_BY_TIER,
  type MatchRejectionReason,
  type NoviceMatchCard,
  type NoviceMatchRequest,
  type OptionChain,
} from '@hoko/schemas';
import { db } from './db';
import { decimalString } from './decimal';

const { optionMatchRecords } = schema;

/**
 * Simple-mode contract auto-matching pipeline (PRD P0): liquidity filter →
 * delta tier selection → budget feasibility → score tie-break.
 * Migrated from the frontend's matchCandidates (frontend/backend behavior
 * aligned); the motivation was auditing: the parameters, candidate set,
 * scoring basis and final choice of every match are all stored in
 * option_match_records — explainable, replayable, usable for customer
 * complaints.
 *
 * Quote freshness: chain data is guaranteed by on-demand REST fetch + 3s
 * process cache (lib/market.ts), no longer filtered by per-leg quoteTs —
 * exchange-side timestamps for illiquid strikes may go long un-updated while
 * the book snapshot itself is still valid, and hard-filtering by quoteTs
 * would wrongly kill the whole chain.
 */

/**
 * Snapshot of scoring and filter params: stored with each audit record so
 * results are replayable
 */
export const SCORING_PARAMS = {
  version: 1,
  /** Liquidity filter: max spread % (and two-sided quotes required) */
  maxSpreadPct: 10,
  /**
   * When the strike grid is coarse (especially daily expiries) the tier range
   * may contain none at all: prefer in-range; out of range, tolerate ±0.07 by
   * delta distance (the farther, the lower the score)
   */
  tierTolerance: 0.07,
  /**
   * Score tie-break: prefer low spread, high open interest, and delta close to
   * the tier range
   */
  weights: { spreadPct: -0.5, log10Oi: 1, tierDist: -40 },
  /**
   * Fee estimate: 0.03% of notional capped at 12.5% of premium (conservative
   * tier of OKX/Deribit option fee rates)
   */
  fee: { notionalRate: 0.0003, premiumCap: 0.125 },
  /**
   * Break-even move exceeding this multiple of the implied expected move →
   * strong frontend warning (not excluded)
   */
  breakevenWarnRatio: 1.5,
} as const;

/**
 * Number → decimal string (no scientific notation, trailing zeros trimmed).
 * Audit L1/L2: the implementation is consolidated in lib/decimal.ts (out of
 * range/underflow always throws RangeError); only an alias is kept here —
 * the exported name decimalString is unchanged (routes/options.ts uses it).
 * Display fields (percentages etc.) are first rounded to the target digits
 * and then formatted, so tiny values converge to 0 rather than tripping the
 * underflow guard (for display, "0.00%" is the correct answer, not an error
 * case).
 */
const dec = decimalString;

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * Audit candidate row: where each contract in the pool went in filtering and
 * its scoring basis
 */
interface AuditCandidate {
  symbol: string;
  /**
   * Best ask at match time (same basis as the exchange quote: a coin ratio for
   * coin-margined, USD for USD-margined).
   * Always stored with the candidate pool; audit M3's pre-order premium
   * recheck uses it as the reference price.
   */
  ask?: number;
  delta: number | null;
  spreadPct: number | null; // null = missing two-sided quotes
  oi: number;
  unitUsd: number; // Premium per contract (USD, at best ask)
  minQty: number;
  stepQty: number;
  quoteTs: number;
  /** Why it wasn't scored; null = scored */
  filteredBy: 'liquidity' | 'tier' | 'budget' | null;
  qty?: number;
  tierDist?: number;
  score?: number;
  picked?: 'best' | 'steadier' | 'aggressive';
}

export interface MatchComputation {
  spot: number;
  budgetUsd: number;
  impliedExpectedMovePct?: number;
  /**
   * Full candidate pool (including filtered ones and why) — raw material for
   * auditing "candidate set + scoring basis"
   */
  candidates: AuditCandidate[];
  cards: NoviceMatchCard[];
  rejection?: { reason: MatchRejectionReason; minBudgetUsd?: number };
}

/**
 * Implied expected move % (ATM straddle approximation: ATM call+put mark
 * price sum / spot)
 */
function impliedExpectedMovePct(
  chain: OptionChain,
  spot: number,
): number | undefined {
  // Aggregate call/put mark prices by strike; take the level nearest spot
  // with both sides present.
  // Mark price basis varies by settlement: coin-margined is already "a ratio
  // of spot", USD-margined is an absolute USD price, so divide by spot first
  // to unify as a ratio.
  const toRatio = (px: number) =>
    chain.settle === 'usd' ? (spot > 0 ? px / spot : 0) : px;
  const byStrike = new Map<number, { c?: number; p?: number }>();
  for (const q of chain.quotes) {
    const [, , strikeStr, cp] = q.ref.symbol.split('-');
    const strike = Number(strikeStr);
    if (!Number.isFinite(strike)) continue;
    const row = byStrike.get(strike) ?? {};
    if (cp === 'C') row.c = toRatio(Number(q.markPrice));
    else row.p = toRatio(Number(q.markPrice));
    byStrike.set(strike, row);
  }
  let best: { dist: number; move: number } | undefined;
  for (const [strike, { c, p }] of byStrike) {
    if (c === undefined || p === undefined) continue;
    const dist = Math.abs(strike - spot);
    if (!best || dist < best.dist) best = { dist, move: (c + p) * 100 };
  }
  // Audit L2: display values uniformly converge to 4 digits (consumers all
  // format to 4), tiny values go straight to 0, so decimalString's underflow
  // guard doesn't throw spuriously on a display-only field
  return best === undefined ? undefined : round(best.move, 4);
}

/** delta → risk tier (same delta ranges as the three-tier styles) */
const riskLevel = (delta: number): NoviceMatchCard['riskLevel'] =>
  delta >= 0.45 ? 'low' : delta >= 0.3 ? 'medium' : 'high';

export function runNoviceMatch(
  chain: OptionChain,
  req: NoviceMatchRequest,
): MatchComputation {
  const spot = Number(chain.quotes[0]?.underlyingPrice ?? 0);
  const expectedMovePct = impliedExpectedMovePct(chain, spot);
  const budget = Number(req.budget);
  const budgetUsd = req.budgetCcy === 'coin' ? budget * spot : budget;
  const base = {
    spot,
    budgetUsd,
    impliedExpectedMovePct: expectedMovePct,
  };

  if (!chain.quotes.length) {
    return {
      ...base,
      candidates: [],
      cards: [],
      rejection: { reason: 'NO_EXPIRY_AVAILABLE' },
    };
  }

  const cp = req.direction === 'up' ? 'C' : 'P';
  const pool: (AuditCandidate & {
    strike: number;
    ask: number;
    multiplier: number;
  })[] = [];
  for (const q of chain.quotes) {
    const [, , strikeStr, type] = q.ref.symbol.split('-');
    if (type !== cp) continue;
    const strike = Number(strikeStr);
    const ask = Number(q.ask?.price ?? 0);
    if (!(strike > 0) || !(ask > 0) || !(spot > 0)) continue;
    const bid = Number(q.bid?.price ?? 0);
    const spreadPct = bid > 0 ? ((ask - bid) / ((ask + bid) / 2)) * 100 : null;
    const delta = q.greeks ? Math.abs(Number(q.greeks.delta)) : null;
    const multiplier = Number(q.contractMultiplier ?? '1') || 1;
    // Premium per contract (USD): coin-margined quotes are "a ratio of spot"
    // and must be multiplied by spot; USD-margined quotes are already USD
    const unitUsd = (chain.settle === 'usd' ? ask : ask * spot) * multiplier;
    pool.push({
      symbol: q.ref.symbol,
      strike,
      ask,
      multiplier,
      delta,
      spreadPct,
      oi: Number(q.openInterest) || 0,
      unitUsd,
      // Qty step (contracts)
      stepQty: (Number(q.lotSize ?? '0') || multiplier) / multiplier,
      // Min order size (contracts)
      minQty: (Number(q.minTradeSize ?? '0') || multiplier) / multiplier,
      quoteTs: q.quoteTs,
      filteredBy: null,
    });
  }

  const liquid = pool.filter((c) => {
    const ok =
      c.spreadPct !== null && c.spreadPct <= SCORING_PARAMS.maxSpreadPct;
    if (!ok) c.filteredBy = 'liquidity';
    return ok;
  });
  if (!liquid.length) {
    return {
      ...base,
      candidates: pool,
      cards: [],
      rejection: { reason: 'LIQUIDITY_FILTER_FAILED' },
    };
  }

  const range = DELTA_RANGE_BY_TIER[req.tier];
  const lo = Number(range.min);
  const hi = Number(range.max);
  const rangeDist = (delta: number) =>
    delta < lo ? lo - delta : delta > hi ? delta - hi : 0;
  const inRange = liquid.filter((c) => {
    const ok =
      c.delta !== null && rangeDist(c.delta) <= SCORING_PARAMS.tierTolerance;
    if (ok) c.tierDist = rangeDist(c.delta!);
    else c.filteredBy = 'tier';
    return ok;
  });
  if (!inRange.length) {
    return {
      ...base,
      candidates: pool,
      cards: [],
      rejection: { reason: 'TIER_FILTER_FAILED' },
    };
  }

  // Budget feasibility: contractMultiplier / minTradeSize (varies by exchange)
  let minBudget = Number.POSITIVE_INFINITY;
  const feasible: typeof pool = [];
  for (const c of inRange) {
    minBudget = Math.min(minBudget, c.minQty * c.unitUsd);
    const qty = round(
      Math.floor(budgetUsd / c.unitUsd / c.stepQty) * c.stepQty,
      4,
    );
    if (qty > 0 && qty + 1e-9 >= c.minQty) {
      c.qty = qty;
      feasible.push(c);
    } else {
      c.filteredBy = 'budget';
    }
  }
  if (!feasible.length) {
    return {
      ...base,
      candidates: pool,
      cards: [],
      rejection: {
        reason: 'BUDGET_BELOW_MIN_SIZE',
        minBudgetUsd: Number.isFinite(minBudget)
          ? Math.ceil(minBudget)
          : undefined,
      },
    };
  }

  // Score tie-break: prefer low spread, high open interest, delta inside the
  // tier range (out of range penalized by distance)
  const { weights } = SCORING_PARAMS;
  for (const c of feasible) {
    c.score =
      c.spreadPct! * weights.spreadPct +
      Math.log10(c.oi + 1) * weights.log10Oi +
      c.tierDist! * weights.tierDist;
  }
  const sorted = [...feasible].sort((a, b) => b.score! - a.score!);
  const best = sorted[0]!;
  const rest = sorted.slice(1);
  // Alternatives: the level within the tier range closer to ATM (steadier)
  // and the more OTM one (more aggressive)
  const steadier = rest.length
    ? rest.reduce((m, c) => (c.delta! > m.delta! ? c : m))
    : undefined;
  const restForAggressive = rest.filter((c) => c !== steadier);
  const aggressive = restForAggressive.length
    ? restForAggressive.reduce((m, c) => (c.delta! < m.delta! ? c : m))
    : undefined;

  best.picked = 'best';
  if (steadier) steadier.picked = 'steadier';
  if (aggressive) aggressive.picked = 'aggressive';
  const picks = [best, steadier, aggressive].filter(
    (c): c is NonNullable<typeof c> => c !== undefined,
  );

  const sign = req.direction === 'up' ? 1 : -1;
  const cards = picks.map((c): NoviceMatchCard => {
    const premium = round(c.qty! * c.unitUsd, 2);
    // Premium per 1 unit of underlying (USD): same basis as unitUsd, just
    // without the contract multiplier
    const perBaseUsd = chain.settle === 'usd' ? c.ask : c.ask * spot;
    // Notional/premium reduces to spot / premium per 1 unit of underlying,
    // independent of contract count
    const leverage = perBaseUsd > 0 ? spot / perBaseUsd : 0;
    const breakevenPrice = c.strike + sign * perBaseUsd;
    // Signed: negative for put → shown as "需下跌 -x%" (needs to fall -x%)
    const breakevenMovePct = ((breakevenPrice - spot) / spot) * 100;
    const fee = round(
      Math.min(
        SCORING_PARAMS.fee.notionalRate * c.qty! * c.multiplier * spot,
        SCORING_PARAMS.fee.premiumCap * premium,
      ),
      2,
    );
    return {
      ref: { exchange: req.exchange, marketType: 'option', symbol: c.symbol },
      strike: dec(c.strike),
      expiryTs: chain.expiryTs,
      delta: dec(c.delta!, 4),
      // Audit L2: round to display digits before formatting — a 1-tick
      // spread on a high-priced contract can be as low as 0.003%, and
      // dec(…, 2) directly would be thrown by the underflow guard as an
      // invalid value
      spreadPct: dec(round(c.spreadPct!, 2), 2),
      openInterest: dec(c.oi, 4),
      quantity: dec(c.qty!, 4),
      baseQty: dec(round(c.qty! * c.multiplier, 4), 4),
      unitPremium: dec(c.unitUsd, 4),
      estPremium: dec(premium, 2),
      feeEst: dec(fee, 2),
      maxLoss: dec(premium, 2),
      leverage: dec(round(leverage, 1), 1),
      lambda: dec(round(c.delta! * leverage, 1), 1),
      breakevenPrice: dec(breakevenPrice, 2),
      // Audit L2: same as above; when break-even is close to spot the
      // percentage can be tiny, so round before formatting
      breakevenMovePct: dec(round(breakevenMovePct, 2), 2),
      riskLevel: riskLevel(c.delta!),
      rationale: `Δ${c.delta!.toFixed(2)} 贴合${req.tier === 'steady' ? '稳健' : req.tier === 'balanced' ? '平衡' : '激进'}档目标区间，点差 ${c.spreadPct!.toFixed(1)}%、持仓量 ${c.oi} 综合评分靠前`,
    };
  });

  return { ...base, candidates: pool, cards };
}

// ---------- Audit storage ----------

/**
 * Polling dedup: the frontend re-matches every 5s; same params with the same
 * result (same candidate contract set / same rejection reason) reuse the
 * previous audit record's id within the window instead of storing again —
 * auditing cares about "the decision and its basis", and small quote moves
 * under the same decision don't constitute a new decision.
 * In-process implementation; switch to Redis for multi-instance deployment
 * (same premise as rate-limit).
 *
 * ⚠️ When reusing an id, **the cards stored back then must be reused with
 * it** (audit R4-10).
 * The order path treats the audit row's `cards` as the single source of
 * truth for "the card the user confirmed" — contract count, baseQty and
 * estimated premium all come from there (see option-order's
 * placeNoviceOptionOrder). Recycling only the id while returning this
 * round's freshly computed cards to the frontend leads to "the UI shows 0.4
 * contracts, the order really fills 0.38 contracts from the audit 60 seconds
 * ago": neither number is wrong, they just aren't the same copy. Reuse means
 * reusing the whole copy, which keeps the UI and fill basis identical.
 */
const AUDIT_DEDUP_TTL_MS = 60_000;
const auditDedup = new Map<
  string,
  { exp: number; auditId: string; cards: NoviceMatchCard[] }
>();

/**
 * Audit storage result: `cards` are the **authoritative** cards (when reused,
 * the copy originally stored)
 */
export interface MatchAudit {
  auditId: string;
  cards: NoviceMatchCard[];
}

export async function persistMatchAudit(
  userId: string,
  req: NoviceMatchRequest,
  comp: MatchComputation,
): Promise<MatchAudit> {
  const outcome = comp.rejection
    ? `!${comp.rejection.reason}`
    : comp.cards.map((c) => c.ref.symbol).join(',');
  const key = `${userId}:${JSON.stringify(req)}:${outcome}`;
  const now = Date.now();
  const hit = auditDedup.get(key);
  if (hit && hit.exp > now) {
    return { auditId: hit.auditId, cards: hit.cards };
  }

  const [row] = await db
    .insert(optionMatchRecords)
    .values({
      userId,
      request: req,
      candidates: comp.candidates,
      // Orders are validated by symbol within cards (the user may confirm an
      // alternative card that isn't the top recommendation)
      cards: comp.cards.length ? comp.cards : null,
      selected: comp.cards[0] ?? null,
      rejectionReason: comp.rejection?.reason ?? null,
      scoringParams: SCORING_PARAMS,
      impliedExpectedMovePct:
        comp.impliedExpectedMovePct !== undefined
          ? dec(comp.impliedExpectedMovePct, 4)
          : null,
    })
    .returning({ id: optionMatchRecords.id });
  if (!row) throw new Error('failed to persist match audit');

  auditDedup.set(key, {
    exp: now + AUDIT_DEDUP_TTL_MS,
    auditId: row.id,
    cards: comp.cards,
  });
  // Prevent keys from accumulating forever: purge expired entries past the
  // threshold
  if (auditDedup.size > 10_000) {
    for (const [k, v] of auditDedup) if (v.exp <= now) auditDedup.delete(k);
  }
  return { auditId: row.id, cards: comp.cards };
}

export { dec as decimalString };

/**
 * Audit M3: from the stored candidate pool, take this symbol's best ask at
 * match time (quote basis). A simple-mode order pairs an audit card's
 * quantity from 15 minutes ago with the current live price, so "the price
 * back then" must be retrievable to recheck whether the total premium is
 * still within budget. The candidate pool is jsonb (no compile-time type), so
 * this narrows at runtime; returns undefined when unavailable, and the caller
 * decides whether to let it through (doesn't block the order).
 */
export function auditCandidateAsk(
  candidates: unknown,
  symbol: string,
): number | undefined {
  if (!Array.isArray(candidates)) return undefined;
  for (const c of candidates as AuditCandidate[]) {
    if (c && typeof c === 'object' && c.symbol === symbol) {
      const ask = Number(c.ask);
      return Number.isFinite(ask) && ask > 0 ? ask : undefined;
    }
  }
  return undefined;
}
