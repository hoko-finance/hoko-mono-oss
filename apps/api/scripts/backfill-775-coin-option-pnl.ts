/**
 * One-off backfill: converts historical coin-margined option closes to USD at
 * the index price of the time (Issue #775).
 *
 * ## Background
 * #774 converts **new** coin-margined option closes / settlements to USD at the
 * index price at close. In existing data:
 * - close fills have no `fills.index_price` (the column only arrived with #774)
 *   → the write-off rows are still "unattributable";
 * - settlement records have no `option_settlements.index_price` → settlement
 *   write-off rows are likewise unknown.
 *
 * ## What it does (per account, holding the ledger lock, one transaction)
 * 1. Fills in the index price on settlement records — from data already in the
 *    DB, no API calls (see backfillSettlementIndexPrices: OKX uses
 *    settlement_price, Deribit the raw record's raw.index_price);
 * 2. Fills in the index price on coin-margined option **close** fills still
 *    unknown — via **public endpoints**, decrypting no credentials: Deribit
 *    fetches the index_price of the same public trade by trade_id (exact); OKX
 *    takes the close of the index candle for the fill's minute (minute-level
 *    approximation; see OkxPublicMarketClient.getFillIndexPrice);
 * 3. Recompute: fill write-offs via reattributeRepairedCloses, settlement
 *    write-offs via reattributeSettlementCloses — the same pure functions as
 *    the live projection; the script does not keep its own copy.
 *
 * ## Safety
 * - dry-run by default: really runs once inside a transaction and rolls back
 *   (public endpoints are still called; the printed numbers are exactly what
 *   `--apply` would change);
 * - the ledger lock is the same one as the live projection; accounts whose lock
 *   cannot be taken are skipped and listed. Step 2 calls the API per fill and
 *   may take a while, so the lock TTL is relaxed to 10 minutes (the TTL only
 *   matters if the process crashes; on the normal path finally releases it
 *   immediately);
 * - target-DB guard in ./lib/db-target-guard.ts: production DB refused by
 *   default, writes need `--confirm-host`.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-775-coin-option-pnl.ts
 *   bun --env-file=../../.env run scripts/backfill-775-coin-option-pnl.ts --apply --confirm-host=localhost
 *   bun --env-file=../../.env.claude run scripts/backfill-775-coin-option-pnl.ts [--apply --confirm-host=…]
 */
import { schema } from '@hoko/db';
import {
  backfillFillIndexPrices,
  backfillSettlementIndexPrices,
} from '../src/lib/coin-option-backfill';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import { getPublicClient } from '../src/lib/market';
import {
  lotLockKey,
  reattributeRepairedCloses,
  reattributeSettlementCloses,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';

const APPLY = process.argv.includes('--apply');
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

const { exchangeAccounts } = schema;
const LOCK_TTL_MS = 10 * 60_000;

/** Sentinel that dry-run throws to roll back the transaction */
class Rollback extends Error {}

const accounts = await db
  .select({
    id: exchangeAccounts.id,
    exchange: exchangeAccounts.exchange,
    simulated: exchangeAccounts.simulated,
    perpPositionMode: exchangeAccounts.perpPositionMode,
  })
  .from(exchangeAccounts);

const sum = {
  settlementIdx: 0,
  fillCandidates: 0,
  fillFilled: 0,
  fillNotFound: 0,
  fillFailed: 0,
  fillCloses: 0,
  settlementCloses: 0,
};
const busy: string[] = [];

for (const account of accounts) {
  const outcome = await withLock(
    lotLockKey(account.id),
    LOCK_TTL_MS,
    async () => {
      let r = {
        settlementIdx: 0,
        fill: { candidates: 0, filled: 0, notFound: 0, failed: 0 },
        fillCloses: 0,
        settlementCloses: 0,
      };
      try {
        await db.transaction(async (tx) => {
          const settlementIdx = await backfillSettlementIndexPrices(
            account,
            tx,
          );
          const fill = await backfillFillIndexPrices(
            account,
            // Deribit Test and live trade_ids are disjoint: pick the client
            // by the account's environment
            getPublicClient(account.exchange, { simulated: account.simulated }),
            tx,
            { pauseMs: 150 },
          );
          const fillCloses = await reattributeRepairedCloses(account, {
            conn: tx,
            limit: 1_000_000,
          });
          const settlementCloses = await reattributeSettlementCloses(
            account,
            tx,
          );
          r = { settlementIdx, fill, fillCloses, settlementCloses };
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return r;
    },
  );
  if (!outcome.acquired) {
    busy.push(account.id);
    continue;
  }
  const r = outcome.value;
  if (
    r.settlementIdx ||
    r.fill.candidates ||
    r.fillCloses ||
    r.settlementCloses
  ) {
    console.log(
      `account=${account.id} (${account.exchange}${account.simulated ? ' 模拟盘' : ''}) ` +
        `交割补指数价 ${r.settlementIdx}；平仓成交补指数价 ${r.fill.filled}/${r.fill.candidates}` +
        `（查不到 ${r.fill.notFound}、失败 ${r.fill.failed}）；` +
        `重算成交核销 ${r.fillCloses}、交割核销 ${r.settlementCloses}`,
    );
  }
  sum.settlementIdx += r.settlementIdx;
  sum.fillCandidates += r.fill.candidates;
  sum.fillFilled += r.fill.filled;
  sum.fillNotFound += r.fill.notFound;
  sum.fillFailed += r.fill.failed;
  sum.fillCloses += r.fillCloses;
  sum.settlementCloses += r.settlementCloses;
}

console.log(
  `合计：交割补指数价 ${sum.settlementIdx}；平仓成交补指数价 ${sum.fillFilled}/${sum.fillCandidates}` +
    `（查不到 ${sum.fillNotFound}、失败 ${sum.fillFailed}）；` +
    `重算成交核销 ${sum.fillCloses}、交割核销 ${sum.settlementCloses}` +
    (APPLY ? '' : '（dry-run，未写入）'),
);
if (busy.length) {
  console.log(`台账锁被占、已跳过的账户（稍后重跑）：${busy.join(', ')}`);
}
process.exit(0);
