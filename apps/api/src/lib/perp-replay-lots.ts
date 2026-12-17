import { schema } from '@hoko/db';
import type {
  ExchangeId,
  PerpReplayLot,
  PerpReplayLotsResult,
} from '@hoko/schemas';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  min,
  or,
} from 'drizzle-orm';
import { db } from './db';
import { isPerpTradeExchange } from './perp-order';
import { boundAccountId } from './perp-tpsl-amendments-query';

const { positionLots, positionLotCloses, fills, exchangeAccounts } = schema;

/**
 * The lot ledger as of any moment, for bar replay (#1252): which lots of one
 * account + contract were open somewhere in a time range, with every close
 * of each. The chart replays them to "position and average cost at this bar".
 *
 * Read-only, local tables only. Resolved to **one** account row first
 * (boundAccountId, same as the TP/SL amendment audit): the ledger is per
 * account row, and a rebind's old rows or another account on the same
 * exchange would make up a position the user never held on this one.
 *
 * Why the ledger and not fills: fills alone don't say which opens a close
 * consumed (FIFO per side and margin mode, see position-lots.ts), nor where
 * cost is unknown (`genesis`) — recomputing it here would be a second,
 * drifting projection.
 */

/**
 * More lots than this in the range → `truncated`, and the chart draws no
 * average: a partial set of lots gives a confidently wrong one. A contract's
 * lots over the ~90 days replay can reach are normally a few dozen to a few
 * hundred
 */
export const REPLAY_LOTS_MAX = 2000;

export async function listPerpReplayLots(
  userId: string,
  q: {
    exchange: ExchangeId;
    accountId?: string | undefined;
    symbol: string;
    sinceTs: number;
    untilTs?: number | undefined;
  },
): Promise<PerpReplayLotsResult> {
  if (!isPerpTradeExchange(q.exchange)) {
    return { lots: [], error: 'exchange_not_supported' };
  }
  const bound = await boundAccountId(userId, q.exchange, q.accountId);
  if ('error' in bound) return { lots: [], error: bound.error };
  const accountId = bound.accountId;
  const since = new Date(q.sinceTs);
  const until = new Date(q.untilTs ?? Date.now());

  const lots = await db
    .select({
      id: positionLots.id,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
      source: positionLots.source,
      openQty: positionLots.openQty,
      entryPrice: positionLots.entryPrice,
      openedAt: positionLots.openedAt,
    })
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, accountId),
        // Second gate, as in the amendment audit
        eq(positionLots.userId, userId),
        eq(positionLots.marketType, 'perp'),
        eq(positionLots.symbol, q.symbol),
        lte(positionLots.openedAt, until),
        // Still open, or closed no earlier than the range start
        or(isNull(positionLots.closedAt), gte(positionLots.closedAt, since)),
      ),
    )
    // Newest first so the cap drops the oldest; the caller only needs to
    // know it was hit
    .orderBy(desc(positionLots.openedAt), desc(positionLots.id))
    .limit(REPLAY_LOTS_MAX + 1);
  const truncated = lots.length > REPLAY_LOTS_MAX;
  const kept = truncated ? lots.slice(0, REPLAY_LOTS_MAX) : lots;

  const closes = kept.length
    ? await db
        .select({
          lotId: positionLotCloses.lotId,
          qty: positionLotCloses.qty,
          closedAt: positionLotCloses.closedAt,
        })
        .from(positionLotCloses)
        .where(
          and(
            inArray(
              positionLotCloses.lotId,
              kept.map((l) => l.id),
            ),
            eq(positionLotCloses.userId, userId),
          ),
        )
        .orderBy(asc(positionLotCloses.closedAt))
    : [];
  const closesOf = new Map<string, PerpReplayLot['closes']>();
  for (const c of closes) {
    let list = closesOf.get(c.lotId);
    if (!list) {
      list = [];
      closesOf.set(c.lotId, list);
    }
    list.push({ qty: c.qty, closedTs: c.closedAt.getTime() });
  }

  const ledgerStartTs = await ledgerStart(accountId);
  return {
    lots: kept.reverse().map((l) => ({
      id: l.id,
      side: l.side,
      marginMode: l.marginMode,
      source: l.source,
      openQty: l.openQty,
      entryPrice: l.entryPrice,
      openedTs: l.openedAt.getTime(),
      closes: closesOf.get(l.id) ?? [],
    })),
    ...(ledgerStartTs !== undefined ? { ledgerStartTs } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * From when the ledger knows this account's positions: the earliest fill it
 * has to project (it consumes every local fill of the account from the very
 * first, see consumeBatch in position-lots.ts), or the earliest lot if that
 * is older (a genesis seeded before any fill arrived). Before it, positions
 * that already existed only show up later as cost-unknown `genesis` lots, so
 * "no lots" there would read as "flat" — the chart says "no ledger data"
 * instead. Undefined = the ledger hasn't started.
 *
 * Account-wide rather than per contract: a contract with no fills of its own
 * was simply not traded, which the ledger does know.
 */
async function ledgerStart(accountId: string): Promise<number | undefined> {
  // Three independent reads: concurrently, not one round trip after another
  const [[acc], [f], [l]] = await Promise.all([
    db
      .select({ cursor: exchangeAccounts.lotsCursorTs })
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.id, accountId)),
    db
      .select({ ts: min(fills.ts) })
      .from(fills)
      .where(eq(fills.exchangeAccountId, accountId)),
    db
      .select({ ts: min(positionLots.openedAt) })
      .from(positionLots)
      .where(eq(positionLots.exchangeAccountId, accountId)),
  ]);
  // Projection never ran (same basis as hasLedger in position-lots.ts): the
  // fills may be there, but nothing has been attributed yet
  if (!acc?.cursor && !l?.ts) return undefined;
  // `min()` comes back through the driver untyped: a string on some paths
  const ts = [f?.ts, l?.ts]
    .filter((d) => d != null)
    .map((d) => new Date(d as Date | string).getTime())
    .filter(Number.isFinite);
  return ts.length ? Math.min(...ts) : undefined;
}
