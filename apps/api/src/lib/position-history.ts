import type {
  ExchangeId,
  MarketType,
  PositionCloseRow,
  PositionHistoryResult,
  PositionHistoryRow,
  PositionHistoryStats,
  TradeNoteView,
} from '@hoko/schemas';
import { type SQL, sql } from 'drizzle-orm';
import { db } from './db';
import { amountString, formatDecimal } from './decimal';
import {
  decodeCursor,
  encodeCursor,
  inTimeRange,
  pageSize,
  type TimeRange,
} from './keyset';
import {
  type ExchangeFundingRecord,
  type LedgerSum,
  ledgerEligible,
  ledgerFunding,
  overlapIndex,
  type PositionFunding,
  type PositionSpan,
  pairExchangeRecords,
} from './position-funding';
import { lotGroupsSql } from './position-groups';
import { notesForPositions } from './trade-notes';

/**
 * Review (`GET /positions/history`): **one row = one fully closed position**
 * (#1285; Discussion #1279), derived from the lot ledger.
 *
 * ## What a position is
 * Within one (account, market type, symbol, side, margin mode), lots ordered
 * by open time are chained while their holding intervals overlap: a lot
 * opened while an earlier one is still held joins that position; a lot
 * opened after every earlier one has closed starts a new one. So "from the
 * first open until the holding returns to zero" — independent of any
 * exchange, which is why Deribit / Hyperliquid and history past the
 * exchanges' retention still list. A one-way reversal (one order closing the
 * long and opening the short) needs no special case: the two lots have
 * different sides and land in different groups, cut at the same fill the
 * exchange cuts at (measured on OKX, Discussion #1279). Cross and isolated
 * on the same symbol are separate groups, as the exchange holds them.
 *
 * Positions with any lot still open are not listed (the partial result lives
 * on "当前仓位" (Current positions)). Options are grouped the same way so the
 * list and the stats share one sample definition; funding only exists on
 * perps.
 *
 * ## Numbers per position
 * Closing PnL and fees are the lot closes' (unchanged basis); entry / close
 * prices are volume-weighted; any unattributable close makes the whole
 * position's PnL unknown (#781's rule — half a result printed would be read
 * as the whole trade). Funding comes from position-funding.ts (exchange
 * record → bill sum → unknown) and is **added** to the realized PnL; when
 * unknown the PnL excludes it and says so (`fundingIncluded: false`).
 *
 * ## Why the grouping runs over the user's whole history every request
 * Position boundaries depend on every lot before them, so a page can't be
 * cut out of the ledger the way close orders could (#785's candidate scan).
 * The query aggregates to one row **per position** in SQL — the lot / close
 * rows never come back to JS — and the stats need all positions anyway. The
 * close-order detail is fetched only for the page's positions.
 */

interface PositionFilter {
  marketType?: MarketType;
  symbol?: string;
  /**
   * The agent API's filter (#2183). Safe to drop the other exchanges before
   * grouping: a position never spans accounts, so neither its boundaries
   * nor its funding pairing (per account + symbol) see them
   */
  exchange?: ExchangeId;
}

/**
 * Parameters are cast explicitly: bound parameters in a bare `sql` template
 * don't get the column type mapping (see keysetAfter in keyset.ts)
 */
function lotFilterSql(userId: string, f: PositionFilter): SQL {
  return sql`l.user_id = ${userId}::uuid
       ${f.marketType ? sql`and l.market_type = ${f.marketType}::hoko.market_type` : sql``}
       ${f.symbol ? sql`and l.symbol = ${f.symbol}` : sql``}
       ${f.exchange ? sql`and l.exchange = ${f.exchange}::hoko.exchange_id` : sql``}`;
}

/** One position as aggregated in SQL */
interface PositionAgg {
  pid: string;
  account_id: string;
  exchange: PositionHistoryRow['exchange'];
  market_type: MarketType;
  symbol: string;
  side: 'long' | 'short';
  margin_mode: 'cross' | 'isolated';
  simulated: boolean;
  /** Every lot ended */
  closed: boolean;
  lot_ids: string[];
  qty: string;
  entry_price: string | null;
  opened_at: Date | string;
  /** Last lot end; null while open */
  closed_at: Date | string | null;
  source: PositionHistoryRow['source'];
  template_id: string | null;
  open_order_id: string | null;
  // Close aggregates (null when the position has no close rows yet)
  attributed: boolean | null;
  pnl_usd: string | null;
  /** Sum of the attributed closes only — the stats' total keeps these */
  attributed_pnl_usd: string | null;
  fee_usd: string | null;
  close_price: string | null;
  pnl_ccy_amt: string | null;
  pnl_ccy: string | null;
  pnl_usd_rate: string | null;
}

/**
 * Lots → positions, one row per position (open ones included: the funding
 * overlap check needs them)
 */
function positionsSql(userId: string, f: PositionFilter): SQL {
  return sql`
    with ${lotGroupsSql(lotFilterSql(userId, f))},
    pl as (
      select pid,
             min(acc::text) as account_id,
             min(exchange::text) as exchange,
             min(market_type::text) as market_type,
             min(symbol) as symbol,
             min(side) as side,
             min(margin_mode) as margin_mode,
             bool_or(simulated) as simulated,
             bool_and(ended_at is not null) as closed,
             array_agg(id::text order by opened_at, id) as lot_ids,
             trim_scale(sum(qty))::text as qty,
             case when bool_and(entry_price is not null)
               then trim_scale(round(sum(qty * entry_price) / nullif(sum(qty), 0), 12))::text
             end as entry_price,
             min(opened_at) as opened_at,
             case when bool_and(ended_at is not null) then max(ended_at) end as closed_at,
             case when bool_or(source = 'genesis') then 'genesis'
                  when bool_or(source = 'external') then 'external'
                  else 'hoko' end as source,
             case when bool_and(template_id is not null)
                   and count(distinct template_id) = 1
               then min(template_id::text) end as template_id,
             case when bool_and(order_id is not null)
                   and count(distinct order_id) = 1
               then min(order_id::text) end as open_order_id
        from lp
       group by pid
    ),
    pc as (
      select lp.pid,
             bool_and(c.pnl_basis = 'attributed') as attributed,
             case when bool_and(c.realized_pnl_usd is not null)
               then trim_scale(sum(c.realized_pnl_usd::numeric))::text end as pnl_usd,
             trim_scale(coalesce(sum(c.realized_pnl_usd::numeric)
               filter (where c.pnl_basis = 'attributed'), 0))::text as attributed_pnl_usd,
             case when bool_and(c.fee_usd is not null)
               then trim_scale(sum(c.fee_usd::numeric))::text end as fee_usd,
             case when bool_and(c.close_price is not null)
               then trim_scale(round(sum(c.qty::numeric * c.close_price::numeric)
                    / nullif(sum(c.qty::numeric), 0), 12))::text
             end as close_price,
             case when bool_and(c.realized_pnl_ccy is not null) and count(distinct c.pnl_ccy) = 1
               then trim_scale(sum(c.realized_pnl_ccy::numeric))::text end as pnl_ccy_amt,
             case when count(distinct c.pnl_ccy) = 1 then min(c.pnl_ccy) end as pnl_ccy,
             -- Abs-weighted rate, same reason as the close-order rows (#784)
             case when bool_and(c.pnl_usd_rate is not null) then trim_scale(round(coalesce(
               sum(abs(c.realized_pnl_ccy::numeric) * c.pnl_usd_rate::numeric)
                 / nullif(sum(abs(c.realized_pnl_ccy::numeric)), 0),
               max(c.pnl_usd_rate::numeric)), 12))::text end as pnl_usd_rate
        from hoko.position_lot_closes c
        join lp on lp.id = c.lot_id
       group by lp.pid
    )
    select pl.pid::text as pid, pl.account_id, pl.exchange, pl.market_type,
           pl.symbol, pl.side, pl.margin_mode, pl.simulated, pl.closed,
           pl.lot_ids, pl.qty, pl.entry_price, pl.opened_at, pl.closed_at,
           pl.source, pl.template_id, pl.open_order_id,
           pc.attributed, pc.pnl_usd, pc.attributed_pnl_usd, pc.fee_usd,
           pc.close_price, pc.pnl_ccy_amt, pc.pnl_ccy, pc.pnl_usd_rate
      from pl
      left join pc on pc.pid = pl.pid`;
}

/**
 * postgres.js may return a timestamptz from execute as either a Date or a
 * string
 */
function ms(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

/** Closed positions always have closed_at; 0 only keeps the sort total */
const closedMs = (p: PositionAgg) =>
  p.closed_at === null ? 0 : ms(p.closed_at);

const span = (p: PositionAgg): PositionSpan => ({
  id: p.pid,
  accountId: p.account_id,
  symbol: p.symbol,
  side: p.side,
  marginMode: p.margin_mode,
  openedAt: ms(p.opened_at),
  closedAt: p.closed_at === null ? undefined : ms(p.closed_at),
  seeded: p.source === 'genesis',
});

/**
 * Funding for `targets` (the closed perps this response prices).
 *
 * Pairing with exchange records runs over **all** closed perps every time
 * (`candidates`), so a record is claimed by the same position whichever
 * page is asked for (see pairExchangeRecords). The records table is bounded
 * by the exchanges' retention, so loading it whole is cheap. Bills are not:
 * they're summed **in SQL**, only over the windows of targets that didn't
 * pair and may use the ledger at all — never loaded row by row.
 */
async function loadFunding(
  userId: string,
  candidates: PositionSpan[],
  targets: PositionSpan[],
  all: PositionSpan[],
): Promise<Map<string, PositionFunding>> {
  const out = new Map<string, PositionFunding>();
  if (targets.length === 0) return out;
  const accounts = [...new Set(candidates.map((t) => t.accountId))];
  const [records, coverageRows] = await Promise.all([
    db.execute(sql`
      select exchange_account_id::text as acc, record_key, symbol, side,
             margin_mode, opened_at, funding::text as funding, currency
        from hoko.exchange_position_history
       where user_id = ${userId}::uuid
         and exchange_account_id = any(${sql.param(accounts)}::uuid[])
         and closed`),
    db.execute(sql`
      select id::text as acc, funding_covered_from as f, funding_covered_to as t
        from hoko.exchange_accounts
       where id = any(${sql.param(accounts)}::uuid[])
         and funding_covered_from is not null
         and funding_covered_to is not null`),
  ]);
  const paired = pairExchangeRecords(
    candidates,
    (
      records as unknown as {
        acc: string;
        record_key: string;
        symbol: string;
        side: 'long' | 'short';
        margin_mode: 'cross' | 'isolated';
        opened_at: Date | string;
        funding: string;
        currency: string;
      }[]
    ).map(
      (r): ExchangeFundingRecord => ({
        key: `${r.acc}|${r.record_key}`,
        accountId: r.acc,
        symbol: r.symbol,
        side: r.side,
        marginMode: r.margin_mode,
        openedAt: ms(r.opened_at),
        funding: r.funding,
        currency: r.currency,
      }),
    ),
  );
  const coverage = new Map(
    (
      coverageRows as unknown as {
        acc: string;
        f: Date | string;
        t: Date | string;
      }[]
    ).map((r) => [r.acc, { from: ms(r.f), to: ms(r.t) }]),
  );
  const overlap = overlapIndex(all);
  const ledgerTargets: PositionSpan[] = [];
  for (const t of targets) {
    const p = paired.get(t.id);
    if (p) out.set(t.id, p);
    else if (ledgerEligible(t, overlap, coverage.get(t.accountId))) {
      ledgerTargets.push(t);
    } else out.set(t.id, { source: 'unknown' });
  }
  if (ledgerTargets.length > 0) {
    const iso = (n: number) => new Date(n).toISOString();
    // Half-open (open, close]: a settlement stamped the instant a position
    // opens was charged to whatever was held before it.
    // No index on (account, symbol, settled_at) on purpose: the join is
    // served by funding_payments_user_settled_idx (user_id, settled_at)
    // with account / symbol filtered on the heap, and it runs only for the
    // targets that didn't pair with an exchange record and may use the
    // ledger at all — on the largest local account (773 positions) the whole
    // request measured ~33ms. Add the index when that stops being true, not
    // before: the ledger grows 3 rows per symbol per day
    const sums = (await db.execute(sql`
      select w.pid,
             coalesce(sum(f.amount::numeric) filter (where f.currency like 'USD%'), 0)::text as usd,
             count(f.id) filter (where f.currency not like 'USD%')::int as unusable,
             count(f.id) filter (where f.amount::numeric = 0)::int as zero
        from unnest(${sql.param(ledgerTargets.map((t) => t.id))}::text[],
                    ${sql.param(ledgerTargets.map((t) => t.accountId))}::text[],
                    ${sql.param(ledgerTargets.map((t) => t.symbol))}::text[],
                    ${sql.param(ledgerTargets.map((t) => iso(t.openedAt)))}::text[],
                    ${sql.param(ledgerTargets.map((t) => iso(t.closedAt ?? t.openedAt)))}::text[])
             as w(pid, acc, sym, t0, t1)
        left join hoko.funding_payments f
          on f.user_id = ${userId}::uuid
         and f.exchange_account_id = w.acc::uuid and f.symbol = w.sym
         and f.settled_at > w.t0::timestamptz
         and f.settled_at <= w.t1::timestamptz
       group by w.pid`)) as unknown as {
      pid: string;
      usd: string;
      unusable: number;
      zero: number;
    }[];
    const byPid = new Map<string, LedgerSum>(
      sums.map((r) => [
        r.pid,
        { usd: Number(r.usd), unusable: r.unusable, zero: r.zero },
      ]),
    );
    for (const t of ledgerTargets) {
      out.set(t.id, ledgerFunding(byPid.get(t.id)));
    }
  }
  return out;
}

/** Net realized PnL including known funding; undefined when unknown */
function netPnlUsd(
  p: PositionAgg,
  funding: PositionFunding | undefined,
): number | undefined {
  if (!p.attributed || p.pnl_usd === null) return undefined;
  return Number(p.pnl_usd) + (funding?.usd ?? 0);
}

// ---------- Close-order detail (one row per close action, #781) ----------

interface CloseGroupRow {
  gid: string;
  first_lot: string;
  id: string;
  exchange: PositionCloseRow['exchange'];
  market_type: MarketType;
  symbol: string;
  side: 'long' | 'short';
  simulated: boolean;
  parts: number;
  qty: string;
  entry_price: string | null;
  close_price: string | null;
  opened_at: Date | string;
  closed_at: Date | string;
  pnl_usd: string | null;
  fee_usd: string | null;
  pnl_ccy_amt: string | null;
  pnl_ccy: string | null;
  pnl_usd_rate: string | null;
  attributed: boolean;
  source: PositionCloseRow['source'];
  template_id: string | null;
  close_kind: PositionCloseRow['closeKind'];
  open_order_id: string | null;
  close_order_id: string | null;
}

/**
 * The close actions of the given lots, grouped by `close_group_key` (five
 * tiers of evidence; close-group-key.ts). Same per-group arithmetic as
 * before #1285, now nested under positions.
 */
async function loadCloseGroups(
  userId: string,
  lotIds: string[],
): Promise<CloseGroupRow[]> {
  if (lotIds.length === 0) return [];
  return (await db.execute(sql`
    with c as (
      select c.close_group_key as gkey, c.id, c.lot_id, c.exchange, c.market_type,
             c.symbol, c.side, c.simulated, c.close_kind, c.close_order_id,
             c.qty::numeric as qty, c.close_price::numeric as close_price,
             c.realized_pnl_usd::numeric as pnl_usd, c.fee_usd::numeric as fee_usd,
             c.realized_pnl_ccy::numeric as pnl_ccy_amt, c.pnl_ccy,
             c.pnl_usd_rate::numeric as pnl_usd_rate, c.pnl_basis, c.closed_at,
             l.entry_price::numeric as entry_price, l.opened_at, l.source,
             l.template_id, l.order_id as open_order_id
        from hoko.position_lot_closes c
        join hoko.position_lots l on l.id = c.lot_id
       where c.user_id = ${userId}::uuid
         and c.lot_id = any(${sql.param(lotIds)}::uuid[])
    )
    select md5(gkey) as gid,
           (array_agg(lot_id::text order by opened_at, lot_id))[1] as first_lot,
           (array_agg(id order by closed_at, id))[1]::text as id,
           min(exchange::text) as exchange,
           min(market_type::text) as market_type,
           min(symbol) as symbol,
           min(side) as side,
           bool_or(simulated) as simulated,
           count(*)::int as parts,
           trim_scale(sum(qty))::text as qty,
           case when bool_and(entry_price is not null)
             then trim_scale(round(sum(qty * entry_price) / nullif(sum(qty), 0), 12))::text
           end as entry_price,
           case when bool_and(close_price is not null)
             then trim_scale(round(sum(qty * close_price) / nullif(sum(qty), 0), 12))::text
           end as close_price,
           min(opened_at) as opened_at,
           max(closed_at) as closed_at,
           bool_and(pnl_basis = 'attributed') as attributed,
           case when bool_and(pnl_usd is not null)
             then trim_scale(sum(pnl_usd))::text end as pnl_usd,
           case when bool_and(fee_usd is not null)
             then trim_scale(sum(fee_usd))::text end as fee_usd,
           case when bool_and(pnl_ccy_amt is not null) and count(distinct pnl_ccy) = 1
             then trim_scale(sum(pnl_ccy_amt))::text end as pnl_ccy_amt,
           case when count(distinct pnl_ccy) = 1 then min(pnl_ccy) end as pnl_ccy,
           -- Group conversion rate = mean weighted by the **absolute value** of
           -- the raw amounts (#784): when one order closes two batches, one up
           -- and one down, a signed-weight denominator approaches 0 and blows
           -- the "index price" up into a meaningless number
           case when bool_and(pnl_usd_rate is not null) then trim_scale(round(coalesce(
             sum(abs(pnl_ccy_amt) * pnl_usd_rate) / nullif(sum(abs(pnl_ccy_amt)), 0),
             max(pnl_usd_rate)), 12))::text end as pnl_usd_rate,
           case when bool_or(source = 'genesis') then 'genesis'
                when bool_or(source = 'external') then 'external'
                else 'hoko' end as source,
           case when bool_and(template_id is not null)
                 and count(distinct template_id) = 1
             then min(template_id::text) end as template_id,
           min(close_kind) as close_kind,
           -- The opening order is given only when every batch in the group was
           -- opened by the same order (picking one of several would mislead)
           case when bool_and(open_order_id is not null)
                 and count(distinct open_order_id) = 1
             then min(open_order_id::text) end as open_order_id,
           min(close_order_id::text) as close_order_id
      from c
     group by gkey
     order by max(closed_at), md5(gkey)`)) as unknown as CloseGroupRow[];
}

function toCloseRow(g: CloseGroupRow): PositionCloseRow {
  const openedAt = ms(g.opened_at);
  const closedAt = ms(g.closed_at);
  return {
    id: g.id,
    exchange: g.exchange,
    marketType: g.market_type,
    symbol: g.symbol,
    side: g.side,
    simulated: g.simulated,
    qty: g.qty,
    parts: Number(g.parts),
    ...(g.entry_price !== null ? { entryPrice: g.entry_price } : {}),
    ...(g.close_price !== null ? { closePrice: g.close_price } : {}),
    openedAt,
    closedAt,
    // Clamping to 0 only guards against negatives (clock skew / a genesis
    // batch's openedAt taken from the seeding time)
    holdingMs: Math.max(0, closedAt - openedAt),
    ...(g.attributed && g.pnl_usd !== null
      ? { realizedPnlUsd: g.pnl_usd }
      : {}),
    ...(g.fee_usd !== null ? { feeUsd: g.fee_usd } : {}),
    ...(g.pnl_ccy_amt !== null && g.pnl_ccy !== null && g.pnl_usd_rate !== null
      ? {
          realizedPnlCcy: g.pnl_ccy_amt,
          pnlCcy: g.pnl_ccy,
          pnlUsdRate: g.pnl_usd_rate,
        }
      : {}),
    pnlBasis: g.attributed ? 'attributed' : 'unknown',
    source: g.source,
    ...(g.template_id !== null ? { templateId: g.template_id } : {}),
    closeKind: g.close_kind,
    ...(g.open_order_id !== null ? { openOrderId: g.open_order_id } : {}),
    ...(g.close_order_id !== null ? { closeOrderId: g.close_order_id } : {}),
  };
}

/** 8 places: funding and fees are finer than cents, and USD sums stay exact */
const usd = (n: number) => formatDecimal(n, 8);

function toRow(
  p: PositionAgg,
  funding: PositionFunding | undefined,
  closes: PositionCloseRow[],
  notes: TradeNoteView[],
): PositionHistoryRow {
  const openedAt = ms(p.opened_at);
  const closedAt = ms(p.closed_at ?? p.opened_at);
  const perp = p.market_type === 'perp';
  const fundingUsd = perp ? funding?.usd : undefined;
  const fundingIncluded = !perp || fundingUsd !== undefined;
  const attributed = p.attributed === true && p.pnl_usd !== null;
  const net = netPnlUsd(p, perp ? funding : undefined);
  return {
    id: p.pid,
    exchange: p.exchange,
    marketType: p.market_type,
    symbol: p.symbol,
    side: p.side,
    marginMode: p.margin_mode,
    simulated: p.simulated,
    qty: p.qty,
    ...(p.entry_price !== null ? { entryPrice: p.entry_price } : {}),
    ...(p.close_price !== null ? { closePrice: p.close_price } : {}),
    openedAt,
    closedAt,
    // Reconciliation force-closes stamp the reconciliation time, so holding
    // may run long; clamping only guards against negatives
    holdingMs: Math.max(0, closedAt - openedAt),
    pnlBasis: attributed ? 'attributed' : 'unknown',
    ...(attributed && net !== undefined
      ? {
          // Unchanged string when there's nothing to add: no float round trip
          realizedPnlUsd:
            fundingUsd === undefined ? (p.pnl_usd as string) : usd(net),
          ...(p.fee_usd !== null
            ? {
                // fee_usd is the fee magnitude already deducted from pnl_usd
                // (position-lots: net = gross − fee); the parts are signed
                pnlParts: {
                  closingPnl: usd(Number(p.pnl_usd) + Number(p.fee_usd)),
                  fee: usd(-Number(p.fee_usd)),
                  ...(fundingUsd !== undefined
                    ? { funding: usd(fundingUsd) }
                    : {}),
                },
              }
            : {}),
        }
      : {}),
    fundingIncluded,
    ...(perp ? { fundingSource: funding?.source ?? 'unknown' } : {}),
    ...(p.pnl_ccy_amt !== null && p.pnl_ccy !== null && p.pnl_usd_rate !== null
      ? {
          realizedPnlCcy: p.pnl_ccy_amt,
          pnlCcy: p.pnl_ccy,
          pnlUsdRate: p.pnl_usd_rate,
        }
      : {}),
    source: p.source,
    ...(p.template_id !== null ? { templateId: p.template_id } : {}),
    ...(p.open_order_id !== null ? { openOrderId: p.open_order_id } : {}),
    closes,
    notes,
  };
}

/**
 * Stat cards over **closed live positions** (demo PnL is test coins, same as
 * the portfolio summary).
 *
 * Samples changed in #1285 from close orders to positions: wins / losses /
 * win rate / averages count one position once however many times it was
 * closed, and a position's result includes its funding when known. The
 * cumulative total keeps the attributed closes of unattributable positions
 * (real money, even if the position's whole result isn't) plus all known
 * funding; unknown funding is counted, not guessed.
 */
function computeStats(
  closed: PositionAgg[],
  funding: ReadonlyMap<string, PositionFunding>,
): PositionHistoryStats {
  let attributed = 0;
  let unattributed = 0;
  let wins = 0;
  let losses = 0;
  let winSum = 0;
  let lossSum = 0;
  let total = 0;
  let fundingUnknown = 0;
  for (const p of closed) {
    if (p.simulated) continue;
    const f = p.market_type === 'perp' ? funding.get(p.pid) : undefined;
    if (p.market_type === 'perp' && f?.usd === undefined) fundingUnknown += 1;
    total += Number(p.attributed_pnl_usd ?? 0) + (f?.usd ?? 0);
    const net = netPnlUsd(p, f);
    if (net === undefined) {
      unattributed += 1;
      continue;
    }
    attributed += 1;
    if (net > 0) {
      wins += 1;
      winSum += net;
    } else if (net < 0) {
      losses += 1;
      lossSum += -net;
    }
  }
  const avgWin = wins > 0 ? winSum / wins : undefined;
  const avgLoss = losses > 0 ? lossSum / losses : undefined;
  return {
    attributed,
    unattributed,
    wins,
    losses,
    // Omitted rather than 0% when there are no samples
    ...(attributed > 0 ? { winRatePct: (wins / attributed) * 100 } : {}),
    // 8 places, same as the rows (`usd` above): the page truncates to cents
    // and shows the full amount on hover / tap. amountString, not
    // decimalString: a sub-cent total is a value, not an error (it used to
    // throw at dp=2 and 500 the whole history, 2026-12-06)
    realizedPnlUsd: amountString(total, 8),
    ...(avgWin !== undefined ? { avgWinUsd: amountString(avgWin, 8) } : {}),
    ...(avgLoss !== undefined ? { avgLossUsd: amountString(avgLoss, 8) } : {}),
    ...(avgWin !== undefined && avgLoss !== undefined && avgLoss > 0
      ? { payoffRatio: avgWin / avgLoss }
      : {}),
    fundingUnknown,
  };
}

export interface PositionHistoryOpts extends TimeRange {
  limit?: number;
  cursor?: string;
  marketType?: MarketType;
  symbol?: string;
  exchange?: ExchangeId;
}

const byCloseDesc = (a: PositionAgg, b: PositionAgg) =>
  closedMs(b) - closedMs(a) || (a.pid < b.pid ? 1 : a.pid > b.pid ? -1 : 0);

/**
 * ## Paging
 * Keyset on (last close time, first-lot id), descending; the cursor is
 * applied to the freshly grouped positions each request. The ledger only
 * appends, but a late fill can still move a position:
 * - a late **close** fill can only belong to a position the ledger already
 *   counted as closed when the reconciler had force-closed it (#1275) — its
 *   last close time may move later, past a cursor already handed out: the
 *   row then shows on page 1 of a refresh, but not on the next page of the
 *   current scroll. Seen once; a refresh heals it;
 * - a late **open** fill can merge two positions into one: the merged row
 *   keeps the later close time, so at worst a row shows twice across pages
 *   (once per position it absorbed), never vanishes.
 */
export async function listPositionHistory(
  userId: string,
  opts: PositionHistoryOpts = {},
): Promise<PositionHistoryResult> {
  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const filter: PositionFilter = {
    ...(opts.marketType ? { marketType: opts.marketType } : {}),
    ...(opts.symbol ? { symbol: opts.symbol } : {}),
    ...(opts.exchange ? { exchange: opts.exchange } : {}),
  };
  const positions = (await db.execute(
    positionsSql(userId, filter),
  )) as unknown as PositionAgg[];
  const closed = positions.filter((p) => p.closed).sort(byCloseDesc);
  // The range picks rows and stats by last close time. Funding pairing below
  // still sees every closed perp: a bill is matched against all positions on
  // the contract, and pairing only the in-range ones would hand an
  // out-of-range position's funding to its in-range neighbour
  const listed = closed.filter((p) => inTimeRange(closedMs(p), opts));

  const after = cursor?.ts
    ? listed.filter((p) => {
        const t = closedMs(p);
        const c = (cursor.ts as Date).getTime();
        return t < c || (t === c && p.pid < cursor.id);
      })
    : listed;
  const page = after.slice(0, limit);
  const hasMore = after.length > limit;

  // Stats only on the first page (they span the whole range, not the page;
  // the frontend reads the first page's). Funding pairing always sees every
  // closed perp; bills are summed only for what this response prices
  const withStats = !cursor;
  const closedPerps = closed.filter((p) => p.market_type === 'perp');
  const fundingTargets = (withStats ? listed : page)
    .filter((p) => p.market_type === 'perp')
    .map(span);
  // Trade reasons (#1981) for the page's positions only, in one batch
  const [funding, closeGroups, notes] = await Promise.all([
    loadFunding(
      userId,
      closedPerps.map(span),
      fundingTargets,
      positions.map(span),
    ),
    loadCloseGroups(
      userId,
      page.flatMap((p) => p.lot_ids),
    ),
    // Notes are an annotation on the review, not part of it: a failed read
    // leaves the rows without notes instead of failing the whole page (same
    // rule as the trading panels' lists)
    notesForPositions(
      userId,
      page.map((p) => ({ key: p.pid, lotIds: p.lot_ids })),
    ).catch((e: unknown): Map<string, TradeNoteView[]> => {
      console.error(
        `[trade-notes] review notes failed user=${userId}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`,
      );
      return new Map();
    }),
  ]);

  // A close order closes lots of one position (lots of one side and margin
  // mode, held together); assign each group by its first lot
  const pidByLot = new Map<string, string>();
  for (const p of page) for (const l of p.lot_ids) pidByLot.set(l, p.pid);
  const closesByPid = new Map<string, PositionCloseRow[]>();
  for (const g of closeGroups) {
    const pid = pidByLot.get(g.first_lot);
    if (!pid) continue;
    const list = closesByPid.get(pid) ?? [];
    list.push(toCloseRow(g));
    closesByPid.set(pid, list);
  }

  const last = page.at(-1);
  return {
    rows: page.map((p) =>
      toRow(
        p,
        funding.get(p.pid),
        closesByPid.get(p.pid) ?? [],
        notes.get(p.pid) ?? [],
      ),
    ),
    ...(withStats ? { stats: computeStats(listed, funding) } : {}),
    ...(hasMore && last
      ? {
          nextCursor: encodeCursor(new Date(closedMs(last)), last.pid),
        }
      : {}),
  };
}
