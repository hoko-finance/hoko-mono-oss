import { schema } from '@hoko/db';
import type { PublicMarketClient } from '@hoko/exchange-adapters';
import { isUsdQuoted } from '@hoko/position-risk';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { db } from './db';
import { coinPremiumCurrency } from './position-lots';

const { fills, optionSettlements, positionLotCloses } = schema;

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Data-source side of the #775 backfill of existing rows: fill in the DB the
 * "index price at the time" needed to write off coin-margined option closes.
 * The recomputation itself isn't here — the backfill script then calls
 * position-lots' reattributeRepairedCloses / reattributeSettlementCloses,
 * whose criteria are the same pure functions as the live projection; no
 * second copy.
 *
 * Only fills the ones **actually needed**: the **close** fills of fill
 * write-off rows still unknown (the rate is taken at close time; open fills'
 * index price isn't used), and only for coin-margined options.
 */

export interface FillIndexBackfill {
  /** Number of close fills needing backfill */
  candidates: number;
  /** Filled in */
  filled: number;
  /**
   * Not found via public API (no such trade_id in Deribit's time window / no
   * OKX candle for that minute)
   */
  notFound: number;
  /** Call failed (rate limit / network); filled on the next rerun */
  failed: number;
}

/**
 * Fill in the index price at fill time for an account's coin-margined option
 * close fills missing `index_price`.
 *
 * @param client Public market client for the account's exchange /
 *   environment (Deribit Test and live trade_ids don't overlap, so it must be
 *   chosen by the account's environment); exchanges not implementing
 *   getFillIndexPrice are skipped
 */
export async function backfillFillIndexPrices(
  account: { id: string },
  client: Pick<PublicMarketClient, 'getFillIndexPrice'>,
  conn: DbTx,
  /**
   * Pause between two public API calls: backfill is background compensation
   * and shouldn't compete with live market data for rate-limit budget
   */
  opts: { pauseMs?: number } = {},
): Promise<FillIndexBackfill> {
  const out: FillIndexBackfill = {
    candidates: 0,
    filled: 0,
    notFound: 0,
    failed: 0,
  };
  const lookup = client.getFillIndexPrice?.bind(client);
  if (!lookup) return out;

  const rows = await conn
    .selectDistinct({
      id: fills.id,
      symbol: fills.symbol,
      exchangeFillId: fills.exchangeFillId,
      ts: fills.ts,
    })
    .from(fills)
    .innerJoin(positionLotCloses, eq(positionLotCloses.closeFillId, fills.id))
    .where(
      and(
        eq(fills.exchangeAccountId, account.id),
        eq(fills.marketType, 'option'),
        isNull(fills.indexPrice),
        eq(positionLotCloses.closeKind, 'fill'),
        eq(positionLotCloses.pnlBasis, 'unknown'),
      ),
    );

  for (const f of rows) {
    const usdQuoted = isUsdQuoted({ marketType: 'option', symbol: f.symbol });
    if (!coinPremiumCurrency('option', f.symbol, usdQuoted)) continue;
    out.candidates += 1;
    if (opts.pauseMs && out.candidates > 1) await Bun.sleep(opts.pauseMs);
    try {
      const px = await lookup({
        symbol: f.symbol,
        fillId: f.exchangeFillId,
        ts: f.ts.getTime(),
      });
      if (!px) {
        out.notFound += 1;
        continue;
      }
      await conn
        .update(fills)
        .set({ indexPrice: px })
        .where(and(eq(fills.id, f.id), isNull(fills.indexPrice)));
      out.filled += 1;
    } catch (e) {
      out.failed += 1;
      console.warn(
        `[backfill-775] index price lookup failed fill=${f.id} symbol=${f.symbol}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return out;
}

/**
 * Fill in the index price at settlement for an account's settlement entries
 * missing `index_price` — both exchanges can take it from **already stored**
 * data, no API calls needed:
 * - OKX: the bill's `px` is the settlement index (#774, checked against
 *   production data; it's not the strike), already stored in
 *   `settlement_price`;
 * - Deribit: `settlement_price` takes `price` (coin-denominated for options,
 *   0 for OTM expiry; unusable); the real settlement index is in the raw
 *   entry's `raw.index_price`.
 * @returns Number of rows filled
 */
export async function backfillSettlementIndexPrices(
  account: { id: string; exchange: string },
  conn: DbTx,
): Promise<number> {
  const value =
    account.exchange === 'okx'
      ? sql`${optionSettlements.settlementPrice}`
      : account.exchange === 'deribit'
        ? sql`nullif(${optionSettlements.raw} ->> 'index_price', '')::numeric`
        : undefined;
  if (!value) return 0;
  const updated = await conn
    .update(optionSettlements)
    .set({ indexPrice: sql`${value}` })
    .where(
      and(
        eq(optionSettlements.exchangeAccountId, account.id),
        isNull(optionSettlements.indexPrice),
        sql`${value} > 0`,
      ),
    )
    .returning({ id: optionSettlements.id });
  return updated.length;
}
