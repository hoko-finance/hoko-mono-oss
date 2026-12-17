/**
 * Reset and status of a paper account (#1899), apart from the routes so the
 * real-DB tests drive the same code the endpoints run.
 */

import { getAdapter } from '@hoko/exchange-adapters';
import {
  PAPER_COIN_CURRENCIES,
  type PaperCoinCurrency,
} from '@hoko/paper-exchange';
import {
  ensureWallet,
  PAPER_SOURCES,
  type PaperBus,
  type PaperEvent,
  type PaperSource,
  paperCoinBalancesOn,
  paperCredentials,
  paperOptionCurrencyOf,
  publishPaperEvents,
  readBalances,
  readOpenPositions,
  resetWallet,
} from '@hoko/paper-venue';
import { formatDecimal } from '@hoko/schemas';
import type { db as apiDb } from '../lib/db';
import { syncOptionActivity } from '../lib/option-activity';
import { isOptionTradeExchange } from '../lib/option-order';
import { syncPerpActivity } from '../lib/perp-activity';
import { PERP_TRADE_EXCHANGES } from '../lib/perp-order';
import { POSITIONS_CHANGED_CHANNEL } from '../lib/perp-positions-stream';
import { redis } from '../lib/redis';
import { activePaperAccounts } from './accounts';

type Db = typeof apiDb;

export interface PaperWalletStatus {
  epoch: number;
  initialBalance: string;
  balance: string;
  equity: string;
  available: string;
  resetAt: string | null;
  /**
   * Coin balances (epic #1997): ledger cash per coin, equity (cash + the
   * open options settled in that coin at their marks) and what the epoch
   * opened with. They fund options only and never convert to / from USDT,
   * so they are reported apart from the USDT figures above
   */
  coins: {
    currency: PaperCoinCurrency;
    balance: string;
    equity: string;
    initial: string;
  }[];
}

/**
 * Market value of the open option positions per settlement coin: Σ qty ×
 * mark, in the coin (paper options are buyer-only and coin-margined: the
 * premium paid is qty × price in the coin, so the position's worth is the
 * same product at the mark). Read through the installed paper clients'
 * option positions, the rows the positions panel shows, so the wallet's
 * coin equity and the panel agree on marks and on the entry-price fallback
 * when a mark is missing.
 */
async function openOptionValueByCoin(
  userId: string,
): Promise<Record<PaperCoinCurrency, number>> {
  const out = Object.fromEntries(
    PAPER_COIN_CURRENCIES.map((c) => [c, 0]),
  ) as Record<PaperCoinCurrency, number>;
  const sources = PAPER_SOURCES.filter(paperCoinBalancesOn);
  const lists = await Promise.all(
    sources.map((source) =>
      getAdapter(source)
        .createPrivateClient(paperCredentials(source, userId))
        .getPositions('option'),
    ),
  );
  for (const p of lists.flat()) {
    const coin = paperOptionCurrencyOf(p.ref.symbol);
    const value = Number(p.quantity) * Number(p.markPrice);
    if (coin && Number.isFinite(value)) out[coin] += value;
  }
  return out;
}

/**
 * Balance / equity / available as the paper client reports them (marks of
 * the open positions fetched live, entry price when a mark is missing —
 * venue.ts `markOf`). Through the installed adapter, not a hand-built
 * client: the same object the order path talks to. The okx client stands
 * for the wallet: both sources share it, and the account state spans both.
 */
export async function paperWalletStatus(
  db: Db,
  userId: string,
): Promise<PaperWalletStatus> {
  const wallet = await ensureWallet(db, userId);
  const client = getAdapter('okx').createPrivateClient(
    paperCredentials('okx', userId),
  );
  const [margin, cash, optionValue] = await Promise.all([
    client.getAccountMargin?.(),
    readBalances(db, wallet.id, wallet.epoch),
    openOptionValueByCoin(userId),
  ]);
  const zero = formatDecimal(0);
  return {
    epoch: wallet.epoch,
    initialBalance: formatDecimal(wallet.initialBalance),
    balance: margin?.walletBalance ?? zero,
    equity: margin?.equityUsd ?? zero,
    available: margin?.available ?? zero,
    resetAt: wallet.resetAt?.toISOString() ?? null,
    coins: PAPER_COIN_CURRENCIES.map((currency) => ({
      currency,
      balance: formatDecimal(cash[currency]),
      equity: formatDecimal(cash[currency] + optionValue[currency]),
      initial: formatDecimal(wallet.initialCoins[currency]),
    })),
  };
}

export interface PaperResetOutcome {
  fromEpoch: number;
  toEpoch: number;
  canceledOrders: number;
  closedPositions: number;
  /** Per account: the follow-up sync's error code, null = synced */
  sync: { accountId: string; exchange: PaperSource; error: string | null }[];
}

/**
 * The existing perp sync, forced, per paper account; never throws (the
 * error code is reported per account instead). Also run by ensure, in the
 * background, right after it creates rows.
 */
export async function syncPaperAccounts(
  db: Db,
  userId: string,
): Promise<PaperResetOutcome['sync']> {
  const out: PaperResetOutcome['sync'] = [];
  const failed = (e: unknown) => ({
    error: e instanceof Error ? e.message : String(e),
  });
  for (const account of await activePaperAccounts(db, userId)) {
    const exchange = account.exchange as PaperSource;
    // Deribit's paper account trades options only (epic #1997)
    const outcome = (PERP_TRADE_EXCHANGES as readonly string[]).includes(
      exchange,
    )
      ? await syncPerpActivity(userId, exchange, {
          force: true,
          accountId: account.id,
        }).catch(failed)
      : {};
    // Options too (epic #1997): the same reasons as above apply to an option
    // bought since the last scheduled option sync
    const options = isOptionTradeExchange(exchange)
      ? await syncOptionActivity(userId, exchange, {
          force: true,
          accountId: account.id,
        }).catch(failed)
      : {};
    out.push({
      accountId: account.id,
      exchange,
      error: outcome.error ?? options.error ?? null,
    });
  }
  return out;
}

/**
 * A forced sync first (#1902): a position opened since the last scheduled
 * sync has no local lot yet, and once the reset has voided it the sync after
 * it sees neither a position nor a fill to build one from — the position
 * then never appears in the review at all. Syncing before the reset gives it
 * its lot, which the sync after the reset closes as 「重置平仓」
 * (`pnl_basis = unknown`, apps/web lib/paper-reset-close.ts). A failed
 * pre-sync doesn't stop the reset: the user asked to start over, and a
 * missing review row is the lesser harm.
 *
 * Then `resetWallet` (one locked transaction: cancel, close without PnL, next
 * epoch, initial balance), then make everyone downstream see it:
 *
 * 1. frames on the paper bus — whoever writes publishes (bus.ts), and the
 *    engine's account streams treat them like any venue push;
 * 2. the **existing** perp sync, forced, per paper account: orders turn
 *    canceled, positions leave the snapshot, lots close — the same path a
 *    venue-side change takes, so no paper-only snapshot writer exists;
 * 3. the usual `perp-positions:changed` event, which makes the positions
 *    stream push to the user's sockets (after the snapshot is written —
 *    the order perp-positions-stream.ts requires).
 *
 * Steps 1–3 run after the commit and never fail the reset: a missed frame
 * or sync only delays the panels to the next scheduled round.
 */
export async function resetPaperAccount(
  db: Db,
  userId: string,
  bus: PaperBus,
): Promise<PaperResetOutcome> {
  await syncPaperAccounts(db, userId);
  const before = await ensureWallet(db, userId);
  // Read before the reset: it returns counts only, and the position frames
  // need each closed position's symbol
  const open = [
    ...(await readOpenPositions(db, before.id)),
    ...(await readOpenPositions(db, before.id, { marketType: 'option' })),
  ];
  const reset = await resetWallet(db, userId);
  console.log(
    `[audit] paper reset user=${userId} epoch=${before.epoch}→${reset.wallet.epoch} canceled=${reset.canceledOrders} closed=${reset.closedPositions}`,
  );

  const now = Date.now();
  for (const source of PAPER_SOURCES) {
    const events: PaperEvent[] = open
      .filter((p) => p.source === source)
      .map((p) => ({
        type: 'position',
        symbol: p.symbol,
        marketType: p.marketType,
        qty: 0,
        ts: now,
      }));
    // Balance frames fan out to both sources' channels by themselves
    // (publishPaperEvents), so one is enough
    if (source === 'okx') events.push({ type: 'balance' });
    await publishPaperEvents(bus, userId, source, events).catch(() => {});
  }

  const sync = await syncPaperAccounts(db, userId);
  for (const { accountId, exchange } of sync) {
    // Not awaited: with Redis down ioredis holds the command in its offline
    // queue for ~10s before rejecting, and the reset is already done
    void redis
      .publish(
        POSITIONS_CHANGED_CHANNEL,
        JSON.stringify({
          userId,
          accountId,
          exchange,
          kind: 'resync',
          ts: now,
        }),
      )
      .catch(() => {});
  }

  return {
    fromEpoch: before.epoch,
    toEpoch: reset.wallet.epoch,
    canceledOrders: reset.canceledOrders,
    closedPositions: reset.closedPositions,
    sync,
  };
}
