import { isUsdCurrency } from '@hoko/position-risk';
import type { PositionFundingSource } from '@hoko/schemas';

/**
 * Per-position funding for the review (#1285). Pure: the inputs are loaded
 * by position-history.ts; everything that decides a number lives here so the
 * rules are testable without a database.
 *
 * ## Order of evidence
 * 1. **The exchange's own per-position record** (exchange_position_history,
 *    #1284): the exchange already totals funding per lifecycle, so this is
 *    the answer whenever one pairs.
 * 2. **funding_payments summed over the holding window**, only when the
 *    bills can only belong to this position and are known to be all there:
 *    - Bills carry no position side (OKX bills give mgnMode, Bitget only a
 *      positionType, and the table stores neither), measured 2026-10-28:
 *      with long and short of one symbol open at the same settlement, the
 *      two show up only as two signs. So any **other** position on the same
 *      account and symbol overlapping the window — opposite side, or the
 *      same side in the other margin mode — disqualifies the sum.
 *    - The account's ledger coverage (`exchange_accounts.funding_covered_*`,
 *      maintained by the funding sync) must contain the window: "no bill"
 *      has to mean "paid none", not "not read yet" or "fell in a gap".
 *    - A position holding a genesis lot (seeded at bind, cost and open time
 *      unknown) has a made-up open time: the window would start at the seed.
 *    - A bill of exactly 0 is a pre-#1281 Bitget isolated row (the amount
 *      sat in `positionAmount`); one in the window means the sum is short.
 * 3. Otherwise **unknown**. Not apportioned, not estimated from rates.
 */

/**
 * Pairing tolerance between the local position's first open (a fill's
 * exchange timestamp) and the record's creation time (OKX cTime / Bitget
 * createdTime). Measured on the demo accounts: at most 7.7s apart, usually
 * well under a second; pairing is nearest-first anyway.
 */
export const FUNDING_PAIR_TOLERANCE_MS = 10_000;

/** A local position as far as funding is concerned */
export interface PositionSpan {
  id: string;
  accountId: string;
  symbol: string;
  side: 'long' | 'short';
  marginMode: 'cross' | 'isolated';
  openedAt: number;
  /** undefined = still open (counts as overlapping everything after it) */
  closedAt?: number | undefined;
  /** Holds a genesis (bind-seeded) lot: the open time isn't real */
  seeded?: boolean;
}

export interface ExchangeFundingRecord {
  /** Stable identity (account + record key), for one-record-one-position */
  key: string;
  accountId: string;
  symbol: string;
  side: 'long' | 'short';
  marginMode: 'cross' | 'isolated';
  openedAt: number;
  funding: string;
  currency: string;
}

/** Bills summed over one position's window (in SQL) */
export interface LedgerSum {
  /** Sum of USD-family amounts */
  usd: number;
  /** Rows not in a USD currency, or not a number */
  unusable: number;
  /** Rows of exactly 0 (pre-#1281 Bitget isolated) */
  zero: number;
}

export interface PositionFunding {
  source: PositionFundingSource;
  /** USD, signed (negative = paid); absent when unknown */
  usd?: number;
}

const groupKey = (accountId: string, symbol: string) =>
  `${accountId}|${symbol}`;

/**
 * Pair closed perp positions with exchange records. **Always over the full
 * set** of closed perps, never a page of them: with A closing and B opening
 * five seconds later, a page holding only B would let B take A's record —
 * and the next page would hand the same record to A again.
 *
 * Every candidate pair within tolerance, nearest first, each side used once.
 */
export function pairExchangeRecords(
  candidates: PositionSpan[],
  records: ExchangeFundingRecord[],
): Map<string, PositionFunding> {
  const byGroup = new Map<string, ExchangeFundingRecord[]>();
  for (const r of records) {
    const k = groupKey(r.accountId, r.symbol);
    const list = byGroup.get(k) ?? [];
    list.push(r);
    byGroup.set(k, list);
  }
  const pairs: { t: PositionSpan; r: ExchangeFundingRecord; d: number }[] = [];
  for (const t of candidates) {
    for (const r of byGroup.get(groupKey(t.accountId, t.symbol)) ?? []) {
      if (r.side !== t.side || r.marginMode !== t.marginMode) continue;
      const d = Math.abs(r.openedAt - t.openedAt);
      if (d <= FUNDING_PAIR_TOLERANCE_MS) pairs.push({ t, r, d });
    }
  }
  pairs.sort((a, b) => a.d - b.d);
  const out = new Map<string, PositionFunding>();
  const used = new Set<string>();
  for (const { t, r } of pairs) {
    if (out.has(t.id) || used.has(r.key)) continue;
    used.add(r.key);
    const n = Number(r.funding);
    // A coin-margined record has no rate here; a non-USD record can't be
    // rescued by the ledger either (same currency), so it's unknown outright
    out.set(
      t.id,
      isUsdCurrency(r.currency) && Number.isFinite(n)
        ? { source: 'exchange', usd: n }
        : { source: 'unknown' },
    );
  }
  return out;
}

/**
 * Overlap index: positions by account + symbol (open ones included — a
 * position open beside the target poisons the bill sum as much as a closed
 * one)
 */
export function overlapIndex(all: PositionSpan[]): Map<string, PositionSpan[]> {
  const idx = new Map<string, PositionSpan[]>();
  for (const p of all) {
    const k = groupKey(p.accountId, p.symbol);
    const list = idx.get(k) ?? [];
    list.push(p);
    idx.set(k, list);
  }
  return idx;
}

/**
 * Whether bills may be summed for this closed position (see the file
 * comment, rule 2). `coverage` is the account's complete-ledger span.
 */
export function ledgerEligible(
  t: PositionSpan,
  overlap: ReadonlyMap<string, PositionSpan[]>,
  coverage: { from: number; to: number } | undefined,
): boolean {
  const closedAt = t.closedAt;
  if (closedAt === undefined || t.seeded) return false;
  if (!coverage || coverage.from > t.openedAt || coverage.to < closedAt) {
    return false;
  }
  return !(overlap.get(groupKey(t.accountId, t.symbol)) ?? []).some(
    (p) =>
      p.id !== t.id &&
      // Strict: a one-way reversal closes the long and opens the short on the
      // same fill — touching at one instant is not holding together
      p.openedAt < closedAt &&
      (p.closedAt ?? Number.POSITIVE_INFINITY) > t.openedAt,
  );
}

/** A ledger sum → funding (the sum's window is (open, close]) */
export function ledgerFunding(sum: LedgerSum | undefined): PositionFunding {
  // No row at all is a real 0 here: eligibility already checked coverage
  if (!sum) return { source: 'ledger', usd: 0 };
  if (sum.unusable > 0 || sum.zero > 0) return { source: 'unknown' };
  return { source: 'ledger', usd: sum.usd };
}
