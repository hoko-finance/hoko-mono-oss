import { schema } from '@hoko/db';
import type { AccountTransfer } from '@hoko/exchange-adapters';
import type { Balance, TodayPnlView } from '@hoko/schemas';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db';
import { utcDay } from './utc-day';

/**
 * Today's PnL (#230) = Σ per account (current equity − day-rollover equity −
 * net transfers in since the snapshot).
 *
 * ## Why on the server, in `/exchange-accounts/portfolio`
 * Of the three inputs, "current equity" and "net transfers in" must be taken
 * at **the same moment**: if equity already sees a transfer in that the
 * records don't yet, that transfer shows on the panel as a round of
 * "profit". portfolio already hits exchanges live per account, so transfer
 * records are fetched in the same request, leaving only the exchange's own
 * booking delay between the two. The previous version (#781) put the
 * baseline in `/positions/summary` and the subtraction on the frontend, two
 * queries on one screen each at its own cadence — exactly the old shape of
 * "each number right on its own, wrong together".
 *
 * ## Why per account
 * With only totals, binding a new live account today would add that
 * account's entire equity to today's PnL out of thin air, and unbinding
 * would lose it — the same class of error as "a deposit counted as profit".
 * Subtracting per account:
 * - accounts absent from the snapshot but present now (bound today) are
 *   excluded;
 * - accounts in the snapshot but absent now (unbound today) are excluded;
 * - accounts whose equity can't be fetched now are excluded — subtracting per
 *   account, one missing account is just one term fewer, rather than an
 *   invented chunk of loss as with total subtraction; all three kinds are
 *   counted truthfully and sent down, and the page states them on the card.
 *
 * ## When net transfers are unknown
 * If the exchange has no transfer records wired up (the adapter doesn't
 * implement getAccountTransfers) or this round's query failed, the account is
 * still subtracted as usual, but `transfers.unknownAccounts` is counted — the
 * page then labels it "未扣除当日充提" (Today's deposits/withdrawals not
 * deducted). **Don't deduct as 0**: 0 means "there really were no
 * transfers", which is an assertion.
 */

/** One account's transfer result this round */
export type TransfersOutcome =
  | { status: 'ok'; netUsd: number }
  /**
   * unsupported: the exchange isn't wired up; failed: query failed or timed
   * out; unpriced: a non-stablecoin transfer whose currency now has no balance
   * to derive a rate from (the whole currency was withdrawn)
   */
  | { status: 'unknown'; reason: 'unsupported' | 'failed' | 'unpriced' };

/**
 * Currencies treated as 1:1. Same list as the Deribit adapter's usdRate;
 * don't widen to `USD*`
 */
const PAR_USD = new Set(['USDT', 'USDC']);

/**
 * Sum transfer records converted to USD (pure function).
 *
 * Rates come from **the balances fetched in the same call** (usdValue /
 * total), without a separate market-data call: equity itself is converted
 * this way, and both sides must use the same price to cancel out. The cost is
 * that non-stablecoins convert at the **current price** rather than the price
 * at transfer time — transfer in 1 ETH at 10:00 today, ETH then rises 2%, and
 * that 2% won't appear in today's PnL. Stablecoins (the vast majority of
 * transfers) are unaffected; precision would need historical index prices at
 * transfer time, left for later.
 *
 * Currencies present in balances but not convertible to USD (obscure Deribit
 * coins without an index) were never in the equity total, so their
 * transfers' effect on equity is also 0: skipped rather than judged unknown.
 */
export function transfersNetUsd(
  transfers: readonly AccountTransfer[],
  balances: readonly Balance[],
): TransfersOutcome {
  const rates = new Map<string, number | null>();
  for (const b of balances) {
    const total = Number(b.total);
    const usd = b.usdValue === undefined ? Number.NaN : Number(b.usdValue);
    const ccy = b.currency.toUpperCase();
    if (Number.isFinite(total) && total !== 0 && Number.isFinite(usd)) {
      rates.set(ccy, usd / total);
    } else if (b.usdValue === undefined && Number(b.total) !== 0) {
      // Has a balance but no conversion: not in equity (see above)
      rates.set(ccy, null);
    }
  }
  let net = 0;
  for (const t of transfers) {
    // Values the adapter converted in place (Bitget, see
    // AccountTransfer.usdValue) take precedence
    if (t.usdValue !== undefined) {
      const usd = Number(t.usdValue);
      if (!Number.isFinite(usd)) return { status: 'unknown', reason: 'failed' };
      net += usd;
      continue;
    }
    const amount = Number(t.amount);
    if (!Number.isFinite(amount))
      return { status: 'unknown', reason: 'failed' };
    const ccy = t.currency.toUpperCase();
    const rate = rates.has(ccy)
      ? rates.get(ccy)
      : PAR_USD.has(ccy)
        ? 1
        : undefined;
    if (rate === null) continue;
    if (rate === undefined) return { status: 'unknown', reason: 'unpriced' };
    net += amount * rate;
  }
  return { status: 'ok', netUsd: net };
}

/** Day-rollover baseline (that day's row) */
export interface TodayBaseline {
  equityUsd: number;
  capturedAt: number;
  /** Rows written before #230 have no breakdown */
  accounts?: { accountId: string; equityUsd: number; currencies: string[] }[];
}

/**
 * Baseline for today's PnL: that day's (UTC) day-rollover snapshot row.
 *
 * Only today's: if today's rollover hasn't succeeded yet, using yesterday's
 * row would count two days of movement as today's PnL (exactly why this is
 * written separately from the gross-leverage denominator
 * `latestEquityUsd`). Incomplete rows are likewise rejected.
 */
export async function loadTodayBaseline(
  userId: string,
): Promise<TodayBaseline | undefined> {
  const s = schema.equitySnapshots;
  const [row] = await db
    .select({
      equityUsd: s.equityUsd,
      capturedAt: s.capturedAt,
      accounts: s.accounts,
    })
    .from(s)
    .where(
      and(
        eq(s.userId, userId),
        eq(s.day, utcDay()),
        sql`${s.incompleteAccounts}::numeric = 0`,
      ),
    )
    .limit(1);
  const equityUsd = Number(row?.equityUsd);
  if (!row || !Number.isFinite(equityUsd)) return undefined;
  return {
    equityUsd,
    capturedAt: row.capturedAt.getTime(),
    ...(row.accounts
      ? {
          accounts: row.accounts.map((a) => ({
            accountId: a.accountId,
            equityUsd: Number(a.equityUsd),
            currencies: a.currencies,
          })),
        }
      : {}),
  };
}

/** One account's current state used in the subtraction */
export interface LiveAccount {
  accountId: string;
  simulated: boolean;
  /** Absent when it can't be fetched */
  equityUsd?: number;
  /** Absent when not requested (not in the baseline) */
  transfers?: TransfersOutcome;
}

/**
 * Today's PnL (pure function). Rules in the file header; live only (the
 * baseline only records live accounts anyway).
 */
export function computeTodayPnl(
  baseline: TodayBaseline | undefined,
  live: readonly LiveAccount[],
): TodayPnlView {
  if (!baseline) return { status: 'no_baseline' };
  const real = live.filter((a) => !a.simulated);

  let pnl = 0;
  let net = 0;
  let included = 0;
  let unknownAccounts = 0;
  let failed = 0;
  let added = 0;
  let removed = 0;

  const addTransfers = (t: TransfersOutcome | undefined) => {
    if (t?.status === 'ok') net += t.netUsd;
    else unknownAccounts += 1;
  };

  if (baseline.accounts) {
    const now = new Map(real.map((a) => [a.accountId, a]));
    for (const b of baseline.accounts) {
      const a = now.get(b.accountId);
      now.delete(b.accountId);
      if (!a) {
        removed += 1;
        continue;
      }
      if (a.equityUsd === undefined || !Number.isFinite(b.equityUsd)) {
        failed += 1;
        continue;
      }
      pnl += a.equityUsd - b.equityUsd;
      addTransfers(a.transfers);
      included += 1;
    }
    added = now.size;
    if (included === 0) return { status: 'no_live' };
  } else {
    // Rows before #230 only have totals: none of the three per-account
    // exclusions is possible, so fall back to the old rule — give no number
    // if any live account can't be fetched (one account missing = an invented
    // chunk of loss)
    if (real.length === 0) return { status: 'no_live' };
    if (real.some((a) => a.equityUsd === undefined))
      return { status: 'no_live' };
    for (const a of real) {
      pnl += a.equityUsd as number;
      addTransfers(a.transfers);
    }
    pnl -= baseline.equityUsd;
  }

  return {
    status: 'ok',
    // Deduct net transfers only when all included accounts know theirs:
    // deducting half is harder to read than not deducting
    pnlUsd: (unknownAccounts === 0 ? pnl - net : pnl).toFixed(2),
    sinceTs: baseline.capturedAt,
    transfers:
      unknownAccounts === 0
        ? { known: true, netUsd: net.toFixed(2) }
        : { known: false },
    excluded: { added, removed, failed },
  };
}

// ---------- Short cache for transfer records ----------

/**
 * The workbench and the assets page both mount `usePortfolio` (react-query
 * already dedupes the same key); only with several tabs open does it hit
 * several rounds within a minute. Deribit's transaction_log is rate-limited to
 * a sustained 1/s and must be queried per currency, so results are kept 15
 * seconds per (account, start point).
 *
 * Only **completed** results are cached, in-flight Promises aren't shared: an
 * in-flight request hangs off the initiator's AbortController, whose finally
 * aborts it, and a piggybacking caller would get a "request cancelled" out of
 * nowhere. 15 seconds is also the longest window in which "a transfer just
 * happened and the panel briefly counts it as profit".
 */
const TRANSFERS_TTL_MS = 15_000;
const transfersCache = new Map<
  string,
  { at: number; value: AccountTransfer[] }
>();

export async function cachedTransfers(
  accountId: string,
  since: number,
  fetch: () => Promise<AccountTransfer[]>,
  now: () => number = Date.now,
): Promise<AccountTransfer[]> {
  const key = `${accountId}:${since}`;
  const hit = transfersCache.get(key);
  if (hit && now() - hit.at < TRANSFERS_TTL_MS) return hit.value;
  const value = await fetch();
  // The start point changes daily; sweep old keys along the way so the
  // in-process map doesn't grow unbounded
  for (const [k, v] of transfersCache) {
    if (now() - v.at >= TRANSFERS_TTL_MS) transfersCache.delete(k);
  }
  transfersCache.set(key, { at: now(), value });
  return value;
}
