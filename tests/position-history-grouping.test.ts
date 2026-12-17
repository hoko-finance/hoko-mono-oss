/**
 * **Real-database integration regression** for the review: one row = one
 * fully closed position (#1285), close orders nested inside (#781). The
 * whole group skips when the DB is unreachable; red outright under
 * `REQUIRE_TEST_INFRA=1`.
 *
 * ## Why a real database is required
 * Position boundaries (lots chained while their holding intervals overlap),
 * weighted prices and the close-order grouping all live in SQL
 * (`listPositionHistory`); testing them as pure functions would only test a
 * replica. Funding pairing rules are unit-tested in
 * apps/api/src/lib/position-funding.test.ts; here only that the inputs reach
 * them (exchange_position_history / funding_payments).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'position-history-grouping',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '复盘按平仓动作归组的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000f780';
const ACC = '00000000-0000-4000-8000-00000000f781';
/**
 * The coin-margined rate weighting test uses its own user: leaves the row
 * count and pagination assertions above untouched
 */
const USER2 = '00000000-0000-4000-8000-00000000f784';
const ACC2 = '00000000-0000-4000-8000-00000000f785';
/**
 * The candidate group scan window expansion test uses its own user: leaves
 * the row count and pagination assertions above untouched
 */
const USER3 = '00000000-0000-4000-8000-00000000f786';
const ACC3 = '00000000-0000-4000-8000-00000000f787';
/**
 * A sub-cent winning position on its own user: the stats once 500'd the whole
 * history on it (decimalString underflow at dp=2, 2026-12-06)
 */
const USER4 = '00000000-0000-4000-8000-00000000f788';
const ACC4 = '00000000-0000-4000-8000-00000000f789';

type History = typeof import('../apps/api/src/lib/position-history');
let history: History;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-9780-${seq.toString(16).padStart(12, '0')}`;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, USER2, USER3, USER4]) {
    await db.execute(
      sql`delete from hoko.exchange_position_history where user_id = ${user}`,
    );
    await db.execute(
      sql`delete from hoko.funding_payments where user_id = ${user}`,
    );
    await db.execute(
      sql`delete from hoko.position_lot_closes where user_id = ${user}`,
    );
    await db.execute(
      sql`delete from hoko.position_lots where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.fills where user_id = ${user}`);
    await db.execute(sql`delete from hoko.orders where user_id = ${user}`);
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

const T0 = Date.UTC(2026, 8, 1);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

async function order(
  symbol: string,
  who = { user: USER, acc: ACC },
): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin)
    values (${id}, ${who.user}, ${who.acc}, 'okx', 'perp', ${symbol},
            ${`hk780-${id.slice(-6)}`}, 'sell', 'market', '100', '100',
            'filled'::hoko.order_status, 'user')`);
  return id;
}

async function lot(args: {
  symbol: string;
  qty: string;
  entry: string | null;
  openedMin: number;
  source?: 'hoko' | 'external' | 'genesis';
  side?: 'long' | 'short';
  marginMode?: 'cross' | 'isolated';
  remaining?: string;
  simulated?: boolean;
  who?: { user: string; acc: string };
}): Promise<string> {
  const id = uid();
  const who = args.who ?? { user: USER, acc: ACC };
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       opened_at, simulated)
    values (${id}, ${who.user}, ${who.acc}, 'okx', 'perp', ${args.symbol},
            ${args.side ?? 'long'}, ${args.marginMode ?? 'cross'},
            ${args.source ?? 'hoko'}, ${args.qty}, ${args.remaining ?? '0'},
            ${args.entry}, '0', ${at(args.openedMin)}::timestamptz,
            ${args.simulated ?? false})`);
  return id;
}

async function fill(args: {
  symbol: string;
  orderId: string | null;
  exchangeOrderId: string;
  qty: string;
  min: number;
  who?: { user: string; acc: string };
}): Promise<string> {
  const id = uid();
  const who = args.who ?? { user: USER, acc: ACC };
  await conn().execute(sql`
    insert into hoko.fills
      (id, order_id, user_id, exchange_account_id, exchange, market_type,
       symbol, side, exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, ts)
    values (${id}, ${args.orderId}, ${who.user}, ${who.acc}, 'okx', 'perp',
            ${args.symbol}, 'sell', ${`f780-${id.slice(-6)}`},
            ${args.exchangeOrderId}, '120', ${args.qty}, '0', 'USDT', 'taker',
            ${args.orderId ? 'hoko' : 'external'}, ${at(args.min)}::timestamptz)`);
  return id;
}

async function close(args: {
  symbol: string;
  lotId: string;
  fillId: string | null;
  orderId: string | null;
  qty: string;
  price: string | null;
  pnl: string | null;
  fee?: string;
  side?: 'long' | 'short';
  min: number;
  who?: { user: string; acc: string };
}): Promise<void> {
  const who = args.who ?? { user: USER, acc: ACC };
  const side = args.side ?? 'long';
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_fill_id, close_order_id, close_kind, qty, close_price, fee,
       realized_pnl_usd, fee_usd, pnl_basis, closed_at, close_group_key)
    values (${args.lotId}, ${who.user}, ${who.acc}, 'okx', 'perp', ${args.symbol},
            ${side}, ${args.fillId}, ${args.orderId},
            ${args.fillId ? 'fill' : 'reconcile'}, ${args.qty}, ${args.price},
            '0', ${args.pnl}, ${args.pnl === null ? null : (args.fee ?? '0')},
            ${args.pnl === null ? 'unknown' : 'attributed'},
            ${at(args.min)}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: args.orderId,
              exchangeAccountId: who.acc,
              settlementId: null,
              closeFillId: args.fillId,
              symbol: args.symbol,
              side,
              closedAtMs: T0 + args.min * 60_000,
            })})`);
}

/** One close fill closing a whole lot through its own order */
async function closeAll(args: {
  symbol: string;
  lotId: string;
  qty: string;
  pnl: string;
  min: number;
  fee?: string;
  side?: 'long' | 'short';
  who: { user: string; acc: string };
}): Promise<void> {
  const o = await order(args.symbol, args.who);
  const f = await fill({
    symbol: args.symbol,
    orderId: o,
    exchangeOrderId: `EX-${o.slice(-6)}`,
    qty: args.qty,
    min: args.min,
    who: args.who,
  });
  await close({
    symbol: args.symbol,
    lotId: args.lotId,
    fillId: f,
    orderId: o,
    qty: args.qty,
    price: '2',
    pnl: args.pnl,
    ...(args.fee ? { fee: args.fee } : {}),
    ...(args.side ? { side: args.side } : {}),
    min: args.min,
    who: args.who,
  });
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:history-grouping-780',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')`);
  history = await import('../apps/api/src/lib/position-history');

  // ① One platform market order closes 100 SOL: three fills across two lots
  // → four close rows, one close
  const sol = 'SOL-USDT-PERP';
  const l1 = await lot({ symbol: sol, qty: '60', entry: '100', openedMin: 0 });
  const l2 = await lot({ symbol: sol, qty: '40', entry: '110', openedMin: 5 });
  const oA = await order(sol);
  const f1 = await fill({
    symbol: sol,
    orderId: oA,
    exchangeOrderId: 'EX-A',
    qty: '50',
    min: 60,
  });
  const f2 = await fill({
    symbol: sol,
    orderId: oA,
    exchangeOrderId: 'EX-A',
    qty: '30',
    min: 60,
  });
  const f3 = await fill({
    symbol: sol,
    orderId: oA,
    exchangeOrderId: 'EX-A',
    qty: '20',
    min: 61,
  });
  for (const [lotId, fillId, qty, pnl, min] of [
    [l1, f1, '50', '1000', 60],
    [l1, f2, '10', '200', 60],
    [l2, f2, '20', '200', 60],
    [l2, f3, '20', '200', 61],
  ] as const) {
    await close({
      symbol: sol,
      lotId,
      fillId,
      orderId: oA,
      qty,
      price: '120',
      pnl,
      min,
    });
  }

  // ② Closed in the exchange's app: two fills with no local order, but the
  // same exchange order id
  const eth = 'ETH-USDT-PERP';
  const l3 = await lot({ symbol: eth, qty: '2', entry: '100', openedMin: 10 });
  for (const [qty, min] of [
    ['1', 120],
    ['1', 121],
  ] as const) {
    const f = await fill({
      symbol: eth,
      orderId: null,
      exchangeOrderId: 'EX-B',
      qty,
      min,
    });
    await close({
      symbol: eth,
      lotId: l3,
      fillId: f,
      orderId: null,
      qty,
      price: '120',
      pnl: '20',
      min,
    });
  }

  // ③ Another platform order, at a loss
  const btc = 'BTC-USDT-PERP';
  const l4 = await lot({ symbol: btc, qty: '1', entry: '130', openedMin: 20 });
  const oC = await order(btc);
  const f4 = await fill({
    symbol: btc,
    orderId: oC,
    exchangeOrderId: 'EX-C',
    qty: '1',
    min: 180,
  });
  await close({
    symbol: btc,
    lotId: l4,
    fillId: f4,
    orderId: oC,
    qty: '1',
    price: '120',
    pnl: '-10',
    min: 180,
  });

  // ④ Reconciliation close: two lots closed at the same moment (one is
  // genesis, cost unknown)
  const doge = 'DOGE-USDT-PERP';
  const l5 = await lot({ symbol: doge, qty: '5', entry: '1', openedMin: 30 });
  const l6 = await lot({
    symbol: doge,
    qty: '5',
    entry: null,
    openedMin: 30,
    source: 'genesis',
  });
  for (const lotId of [l5, l6]) {
    await close({
      symbol: doge,
      lotId,
      fillId: null,
      orderId: null,
      qty: '5',
      price: null,
      pnl: null,
      min: 240,
    });
  }

  // ⑤ (#784, another user) one coin-margined option order closes two lots,
  //    one winning and one losing: +0.05 BTC @ 100000 and −0.049 BTC @
  //    101000. Signed weighting has a denominator of 0.001, inflating the rate
  //    to 51000; absolute-value weighting lands between the two rows
  await conn().execute(
    testUsersInsert({
      id: USER2,
      privyDid: 'test:history-grouping-784',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC2}, ${USER2}, 'okx', 'active', 'x', 'x', 'test')`);
  const opt = 'BTC-USD-261225-100000-C';
  const oD = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin)
    values (${oD}, ${USER2}, ${ACC2}, 'okx', 'option', ${opt},
            ${`hk784-${oD.slice(-6)}`}, 'sell', 'market', '2', '2',
            'filled'::hoko.order_status, 'user')`);
  for (const [entry, pnlCcy, rate, pnlUsd] of [
    ['0.01', '0.05', '100000', '5000'],
    ['0.06', '-0.049', '101000', '-4949'],
  ] as const) {
    const lotId = uid();
    await conn().execute(sql`
      insert into hoko.position_lots
        (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
         margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
         opened_at)
      values (${lotId}, ${USER2}, ${ACC2}, 'okx', 'option', ${opt}, 'long',
              'cross', 'hoko', '1', '0', ${entry}, '0', ${at(0)}::timestamptz)`);
    const fillId = uid();
    await conn().execute(sql`
      insert into hoko.fills
        (id, order_id, user_id, exchange_account_id, exchange, market_type,
         symbol, side, exchange_fill_id, exchange_order_id, price, quantity, fee,
         fee_currency, liquidity, source, ts)
      values (${fillId}, ${oD}, ${USER2}, ${ACC2}, 'okx', 'option', ${opt},
              'sell', ${`f784-${fillId.slice(-6)}`}, 'EX-D', '0.03', '1', '0',
              'BTC', 'taker', 'hoko', ${at(30)}::timestamptz)`);
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, close_order_id, close_kind, qty, close_price, fee,
         realized_pnl_usd, fee_usd, realized_pnl_ccy, pnl_ccy, pnl_usd_rate,
         pnl_basis, closed_at, close_group_key)
      values (${lotId}, ${USER2}, ${ACC2}, 'okx', 'option', ${opt}, 'long',
              ${fillId}, ${oD}, 'fill', '1', '0.03', '0', ${pnlUsd}, '0',
              ${pnlCcy}, 'BTC', ${rate}, 'attributed', ${at(30)}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: oD,
                exchangeAccountId: ACC2,
                settlementId: null,
                closeFillId: fillId,
                symbol: opt,
                side: 'long',
                closedAtMs: T0 + 30 * 60_000,
              })})`);
  }

  // ⑥ (#1285, another user) position boundaries and funding
  const who = { user: USER3, acc: ACC3 };
  await conn().execute(
    testUsersInsert({
      id: USER3,
      privyDid: 'test:history-by-position-1285',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC3}, ${USER3}, 'okx', 'active', 'x', 'x', 'test')`);

  // a) ADA: one lot closed in three steps by three orders → one position;
  //    the exchange's record pairs (opened 300ms later) and carries funding
  const ada = await lot({
    symbol: 'ADA-USDT-PERP',
    qty: '30',
    entry: '1',
    openedMin: 0,
    who,
  });
  for (const m of [10, 20, 30]) {
    await closeAll({
      symbol: 'ADA-USDT-PERP',
      lotId: ada,
      qty: '10',
      pnl: '1',
      fee: '0.1',
      min: m,
      who,
    });
  }
  await conn().execute(sql`
    insert into hoko.exchange_position_history
      (user_id, exchange_account_id, exchange, simulated, symbol, record_key,
       side, margin_mode, closed, opened_at, exchange_updated_at, pnl, fee,
       funding, currency)
    values (${USER3}, ${ACC3}, 'okx', false, 'ADA-USDT-PERP', 'ada:1', 'long',
            'cross', true, ${new Date(T0 + 300).toISOString()}::timestamptz,
            ${at(30)}::timestamptz, '3.3', '-0.3', '-0.5', 'USDT')`);

  // b) LINK one-way reversal: the long's last close and the short's open are
  //    the same instant → two positions
  const linkL = await lot({
    symbol: 'LINK-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  await closeAll({
    symbol: 'LINK-USDT-PERP',
    lotId: linkL,
    qty: '1',
    pnl: '2',
    min: 50,
    who,
  });
  const linkS = await lot({
    symbol: 'LINK-USDT-PERP',
    qty: '2',
    entry: '3',
    openedMin: 50,
    side: 'short',
    who,
  });
  await closeAll({
    symbol: 'LINK-USDT-PERP',
    lotId: linkS,
    qty: '2',
    pnl: '-1',
    min: 60,
    side: 'short',
    who,
  });

  // c) AVAX cross and isolated long held at once → two positions
  const avaxC = await lot({
    symbol: 'AVAX-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  const avaxI = await lot({
    symbol: 'AVAX-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 5,
    marginMode: 'isolated',
    who,
  });
  await closeAll({
    symbol: 'AVAX-USDT-PERP',
    lotId: avaxC,
    qty: '1',
    pnl: '1',
    min: 40,
    who,
  });
  await closeAll({
    symbol: 'AVAX-USDT-PERP',
    lotId: avaxI,
    qty: '1',
    pnl: '1',
    min: 45,
    who,
  });

  // d) NEAR: overlapping lots (0→15, 5→12) are one position; a lot opened
  //    after flat (20→30) is the next one
  const near1 = await lot({
    symbol: 'NEAR-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  const near2 = await lot({
    symbol: 'NEAR-USDT-PERP',
    qty: '1',
    entry: '3',
    openedMin: 5,
    who,
  });
  await closeAll({
    symbol: 'NEAR-USDT-PERP',
    lotId: near2,
    qty: '1',
    pnl: '-1',
    min: 12,
    who,
  });
  await closeAll({
    symbol: 'NEAR-USDT-PERP',
    lotId: near1,
    qty: '1',
    pnl: '1',
    min: 15,
    who,
  });
  const near3 = await lot({
    symbol: 'NEAR-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 20,
    who,
  });
  await closeAll({
    symbol: 'NEAR-USDT-PERP',
    lotId: near3,
    qty: '1',
    pnl: '1',
    min: 30,
    who,
  });

  // e) OP: partly closed, still open → not listed
  const op = await lot({
    symbol: 'OP-USDT-PERP',
    qty: '2',
    entry: '1',
    openedMin: 0,
    remaining: '1',
    who,
  });
  await closeAll({
    symbol: 'OP-USDT-PERP',
    lotId: op,
    qty: '1',
    pnl: '5',
    min: 35,
    who,
  });

  // f) BTC hedge: long 0→600 with a short 120→300 overlapping, bills in the
  //    window → the ledger can't tell them apart: both unknown.
  //    SUI: nothing overlaps → ledger sum
  const btcL = await lot({
    symbol: 'BTC-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    marginMode: 'isolated',
    who,
  });
  const btcS = await lot({
    symbol: 'BTC-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 120,
    side: 'short',
    marginMode: 'isolated',
    who,
  });
  await closeAll({
    symbol: 'BTC-USDT-PERP',
    lotId: btcS,
    qty: '1',
    pnl: '1',
    min: 300,
    side: 'short',
    who,
  });
  await closeAll({
    symbol: 'BTC-USDT-PERP',
    lotId: btcL,
    qty: '1',
    pnl: '1',
    min: 600,
    who,
  });
  const sui = await lot({
    symbol: 'SUI-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  await closeAll({
    symbol: 'SUI-USDT-PERP',
    lotId: sui,
    qty: '1',
    pnl: '1',
    min: 600,
    who,
  });
  for (const [symbol, min, amount, rid] of [
    ['BTC-USDT-PERP', 240, '-0.00739033', 'b1'],
    ['BTC-USDT-PERP', 240, '0.00248083', 'b2'],
    ['SUI-USDT-PERP', 480, '-0.25', 's1'],
    ['SUI-USDT-PERP', -60, '-9', 's0'], // before the open
    ['ZERO-USDT-PERP', 240, '0', 'z1'], // pre-#1281 Bitget isolated row
  ] as const) {
    await conn().execute(sql`
      insert into hoko.funding_payments
        (user_id, exchange_account_id, exchange, simulated, symbol, amount,
         currency, exchange_record_id, settled_at)
      values (${USER3}, ${ACC3}, 'okx', false, ${symbol}, ${amount}, 'USDT',
              ${rid}, ${at(min)}::timestamptz)`);
  }
  // The funding sync has read this account's ledger whole over
  // [-120 min, 700 min]: SUI's window is inside, LAG's close is not
  await conn().execute(sql`
    update hoko.exchange_accounts
       set funding_covered_from = ${at(-120)}::timestamptz,
           funding_covered_to = ${at(700)}::timestamptz
     where id = ${ACC3}`);

  // g) LAG: closed at 800, after the ledger's coverage ends → unknown, even
  //    with no bill in the window (the 08:00 settlement may not be read yet)
  const lag = await lot({
    symbol: 'LAG-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 650,
    who,
  });
  await closeAll({
    symbol: 'LAG-USDT-PERP',
    lotId: lag,
    qty: '1',
    pnl: '1',
    min: 800,
    who,
  });

  // h) ZERO: a 0-amount bill in the window → unknown, not 0
  const zero = await lot({
    symbol: 'ZERO-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  await closeAll({
    symbol: 'ZERO-USDT-PERP',
    lotId: zero,
    qty: '1',
    pnl: '1',
    min: 600,
    who,
  });

  // i) GEN: holds a genesis (bind-seeded) lot → its open time is the seed;
  //    no ledger sum even inside coverage
  const gen = await lot({
    symbol: 'GEN-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    source: 'genesis',
    who,
  });
  await closeAll({
    symbol: 'GEN-USDT-PERP',
    lotId: gen,
    qty: '1',
    pnl: '1',
    min: 600,
    who,
  });

  // j) ZEC: A closes at 100, B reopens 5s later; only A's exchange record
  //    exists. Page size 1 puts B alone on page 1 — it must not take A's
  const zecA = await lot({
    symbol: 'ZEC-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 90,
    who,
  });
  await closeAll({
    symbol: 'ZEC-USDT-PERP',
    lotId: zecA,
    qty: '1',
    pnl: '1',
    min: 100,
    who,
  });
  const zecB = await lot({
    symbol: 'ZEC-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 100 + 5 / 60,
    who,
  });
  await closeAll({
    symbol: 'ZEC-USDT-PERP',
    lotId: zecB,
    qty: '1',
    pnl: '1',
    min: 900,
    who,
  });
  await conn().execute(sql`
    insert into hoko.exchange_position_history
      (user_id, exchange_account_id, exchange, simulated, symbol, record_key,
       side, margin_mode, closed, opened_at, exchange_updated_at, pnl, fee,
       funding, currency)
    values (${USER3}, ${ACC3}, 'okx', false, 'ZEC-USDT-PERP', 'zec:A', 'long',
            'cross', true, ${new Date(T0 + 90 * 60_000 + 200).toISOString()}::timestamptz,
            ${at(100)}::timestamptz, '1', '0', '-0.7', 'USDT')`);

  // k) TIE: a lot opened in the very millisecond the previous one closed
  //    (same side) joins it — two positions can't share an instant
  const tie1 = await lot({
    symbol: 'TIE-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who,
  });
  await closeAll({
    symbol: 'TIE-USDT-PERP',
    lotId: tie1,
    qty: '1',
    pnl: '1',
    min: 70,
    who,
  });
  const tie2 = await lot({
    symbol: 'TIE-USDT-PERP',
    qty: '2',
    entry: '1',
    openedMin: 70,
    who,
  });
  await closeAll({
    symbol: 'TIE-USDT-PERP',
    lotId: tie2,
    qty: '2',
    pnl: '1',
    min: 80,
    who,
  });

  // l) SIM: a demo-trading position — listed, never in the stats
  const sim = await lot({
    symbol: 'SIM-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    simulated: true,
    who,
  });
  await closeAll({
    symbol: 'SIM-USDT-PERP',
    lotId: sim,
    qty: '1',
    pnl: '1000',
    min: 950,
    who,
  });

  const tiny = { user: USER4, acc: ACC4 };
  await conn().execute(
    testUsersInsert({
      id: USER4,
      privyDid: 'test:history-sub-cent-stats',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC4}, ${USER4}, 'okx', 'active', 'x', 'x', 'test')`);
  const tinyLot = await lot({
    symbol: 'TINY-USDT-PERP',
    qty: '1',
    entry: '1',
    openedMin: 0,
    who: tiny,
  });
  await closeAll({
    symbol: 'TINY-USDT-PERP',
    lotId: tinyLot,
    qty: '1',
    pnl: '0.00315086',
    min: 10,
    who: tiny,
  });
});

afterAll(async () => {
  await cleanup();
});

describe.skipIf(!DB_UP)('review groups by position (#1285)', () => {
  test('lots of one position merge; close orders nest inside, price weighted by size', async () => {
    const res = await history.listPositionHistory(USER);
    expect(res.rows.map((r) => [r.symbol, r.qty, r.closes.length])).toEqual([
      ['DOGE-USDT-PERP', '10', 1],
      ['BTC-USDT-PERP', '1', 1],
      ['ETH-USDT-PERP', '2', 1],
      ['SOL-USDT-PERP', '100', 1],
    ]);
    const sol = res.rows.find((r) => r.symbol === 'SOL-USDT-PERP');
    // (60×100 + 40×110) / 100
    expect(sol?.entryPrice).toBe('104');
    expect(sol?.closePrice).toBe('120');
    expect(sol?.realizedPnlUsd).toBe('1600');
    expect(sol?.pnlBasis).toBe('attributed');
    expect(sol?.marginMode).toBe('cross');
    // From the earliest open (minute 0) to the last close (minute 61)
    expect(sol?.holdingMs).toBe(61 * 60_000);
    // The close order (#781) is still one row of four parts
    expect(sol?.closes[0]?.parts).toBe(4);
    expect(sol?.closes[0]?.closeOrderId).toBeDefined();
    // Seed lots have no open order: don't invent one
    expect(sol?.openOrderId).toBeUndefined();
    // No funding data for this user at all → unknown, PnL excludes it
    expect(sol?.fundingIncluded).toBe(false);
    expect(sol?.fundingSource).toBe('unknown');
    expect(sol?.pnlParts).toEqual({ closingPnl: '1600', fee: '0' });
  });

  test('a position with an unknown-cost lot: entry price and PnL omitted entirely, source genesis', async () => {
    const res = await history.listPositionHistory(USER);
    const doge = res.rows.find((r) => r.symbol === 'DOGE-USDT-PERP');
    expect(doge?.entryPrice).toBeUndefined();
    expect(doge?.realizedPnlUsd).toBeUndefined();
    expect(doge?.pnlParts).toBeUndefined();
    expect(doge?.pnlBasis).toBe('unknown');
    expect(doge?.source).toBe('genesis');
    expect(doge?.closes[0]?.closeKind).toBe('reconcile');
  });

  test('a sub-cent total keeps its 8 places instead of failing the whole history', async () => {
    const res = await history.listPositionHistory(USER4);
    expect(res.rows.map((r) => r.realizedPnlUsd)).toEqual(['0.00315086']);
    expect(res.stats?.realizedPnlUsd).toBe('0.00315086');
    expect(res.stats?.avgWinUsd).toBe('0.00315086');
    expect(res.stats?.wins).toBe(1);
  });

  test('stats use positions as samples', async () => {
    const s = (await history.listPositionHistory(USER)).stats;
    expect(s?.attributed).toBe(3);
    expect(s?.unattributed).toBe(1);
    expect(s?.wins).toBe(2);
    expect(s?.losses).toBe(1);
    expect(s?.realizedPnlUsd).toBe('1630');
    // Average win = (1600 + 40) / 2
    expect(s?.avgWinUsd).toBe('820');
    expect(s?.fundingUnknown).toBe(4);
  });

  test('coin-margined option position: abs-weighted rate (#784), no funding concept', async () => {
    const res = await history.listPositionHistory(USER2);
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0];
    expect(row?.qty).toBe('2');
    expect(row?.realizedPnlUsd).toBe('51');
    expect(row?.realizedPnlCcy).toBe('0.001');
    expect(row?.pnlCcy).toBe('BTC');
    const rate = Number(row?.pnlUsdRate);
    expect(rate).toBeGreaterThan(100000);
    expect(rate).toBeLessThan(101000);
    expect(row?.fundingIncluded).toBe(true);
    expect(row?.fundingSource).toBeUndefined();
    expect(res.stats?.fundingUnknown).toBe(0);
  });

  test('boundaries: three-step close is one row, reversal and cross/isolated split, re-open after flat splits, open not listed', async () => {
    const res = await history.listPositionHistory(USER3, { limit: 200 });
    const rows = res.rows.map(
      (r) => `${r.symbol}:${r.side}:${r.marginMode}:${r.qty}`,
    );
    expect(rows.filter((r) => r.startsWith('ADA'))).toEqual([
      'ADA-USDT-PERP:long:cross:30',
    ]);
    expect(rows.filter((r) => r.startsWith('LINK'))).toEqual([
      'LINK-USDT-PERP:short:cross:2',
      'LINK-USDT-PERP:long:cross:1',
    ]);
    expect(rows.filter((r) => r.startsWith('AVAX')).sort()).toEqual([
      'AVAX-USDT-PERP:long:cross:1',
      'AVAX-USDT-PERP:long:isolated:1',
    ]);
    expect(rows.filter((r) => r.startsWith('NEAR'))).toEqual([
      'NEAR-USDT-PERP:long:cross:1',
      'NEAR-USDT-PERP:long:cross:2',
    ]);
    expect(rows.some((r) => r.startsWith('OP'))).toBe(false);
    const ada = res.rows.find((r) => r.symbol === 'ADA-USDT-PERP');
    expect(ada?.closes).toHaveLength(3);
    expect(res.stats?.wins).toBe(
      res.rows.filter((r) => !r.simulated && Number(r.realizedPnlUsd) > 0)
        .length,
    );
  });

  test('funding: exchange record pairs and is added; hedge overlap → unknown; clean window → ledger', async () => {
    const res = await history.listPositionHistory(USER3, { limit: 200 });
    const ada = res.rows.find((r) => r.symbol === 'ADA-USDT-PERP');
    expect(ada?.fundingSource).toBe('exchange');
    expect(ada?.fundingIncluded).toBe(true);
    // closes: 3 × pnl 1 net of fee 0.1; funding −0.5
    expect(ada?.realizedPnlUsd).toBe('2.5');
    expect(ada?.pnlParts).toEqual({
      closingPnl: '3.3',
      fee: '-0.3',
      funding: '-0.5',
    });
    for (const r of res.rows.filter((x) => x.symbol === 'BTC-USDT-PERP')) {
      expect(r.fundingSource).toBe('unknown');
      expect(r.fundingIncluded).toBe(false);
    }
    const sui = res.rows.find((r) => r.symbol === 'SUI-USDT-PERP');
    expect(sui?.fundingSource).toBe('ledger');
    expect(sui?.realizedPnlUsd).toBe('0.75');
    expect(res.stats?.fundingUnknown).toBe(
      res.rows.filter((r) => !r.simulated && r.fundingSource === 'unknown')
        .length,
    );
  });

  test('funding: ledger past its coverage, a 0 bill, a genesis lot → unknown', async () => {
    const res = await history.listPositionHistory(USER3, { limit: 200 });
    for (const sym of ['LAG-USDT-PERP', 'ZERO-USDT-PERP', 'GEN-USDT-PERP']) {
      const r = res.rows.find((x) => x.symbol === sym);
      expect(r?.fundingSource, sym).toBe('unknown');
      expect(r?.fundingIncluded, sym).toBe(false);
    }
  });

  test('pairing does not depend on the page: B alone on page 1 leaves A its record', async () => {
    const seen = new Map<string, string | undefined>();
    let cursor: string | undefined;
    for (let i = 0; i < 40; i++) {
      const p = await history.listPositionHistory(USER3, {
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      for (const r of p.rows) {
        if (r.symbol === 'ZEC-USDT-PERP') {
          seen.set(String(r.openedAt), r.fundingSource);
        }
      }
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen.get(String(T0 + 90 * 60_000))).toBe('exchange');
    expect(seen.get(String(T0 + (100 + 5 / 60) * 60_000))).toBe('unknown');
  });

  test('a lot opened in the millisecond the previous closed joins its position', async () => {
    const res = await history.listPositionHistory(USER3, { limit: 200 });
    const tie = res.rows.filter((r) => r.symbol === 'TIE-USDT-PERP');
    expect(tie.map((r) => [r.qty, r.closes.length])).toEqual([['3', 2]]);
  });

  test('a demo-trading position is listed but kept out of the stats', async () => {
    const res = await history.listPositionHistory(USER3, { limit: 200 });
    const sim = res.rows.find((r) => r.symbol === 'SIM-USDT-PERP');
    expect(sim?.simulated).toBe(true);
    const live = res.rows.filter(
      (r) => !r.simulated && r.realizedPnlUsd !== undefined,
    );
    expect(res.stats?.attributed).toBe(live.length);
    // The +1000 demo win doesn't reach the cumulative total
    expect(Number(res.stats?.realizedPnlUsd)).toBeLessThan(100);
  });

  test('paging goes by position, never splitting or duplicating rows', async () => {
    const all = (
      await history.listPositionHistory(USER3, { limit: 200 })
    ).rows.map((r) => r.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const p = await history.listPositionHistory(USER3, {
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      if (i > 0) expect(p.stats).toBeUndefined();
      seen.push(...p.rows.map((r) => r.id));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(all);
  });

  test('date range: half-open on last close time, stats follow it, funding pairing does not', async () => {
    const full = await history.listPositionHistory(USER3, { limit: 200 });
    const times = [...new Set(full.rows.map((r) => r.closedAt))].sort(
      (a, b) => a - b,
    );
    // A cut with rows on both sides
    const cut = times[Math.floor(times.length / 2)] as number;
    const before = await history.listPositionHistory(USER3, {
      limit: 200,
      toTs: cut,
    });
    const after = await history.listPositionHistory(USER3, {
      limit: 200,
      fromTs: cut,
    });
    expect(before.rows.length).toBeGreaterThan(0);
    expect(after.rows.length).toBeGreaterThan(0);
    // The row closed exactly at the cut is in `from`, not in `to`
    expect(before.rows.every((r) => r.closedAt < cut)).toBe(true);
    expect(after.rows.every((r) => r.closedAt >= cut)).toBe(true);
    expect([...after.rows, ...before.rows].map((r) => r.id)).toEqual(
      full.rows.map((r) => r.id),
    );

    // Stats are the range's own samples, not all history
    for (const part of [before, after]) {
      const live = part.rows.filter(
        (r) => !r.simulated && r.realizedPnlUsd !== undefined,
      );
      expect(part.stats?.attributed).toBe(live.length);
    }
    expect(
      (before.stats?.attributed ?? 0) + (after.stats?.attributed ?? 0),
    ).toBe(full.stats?.attributed ?? -1);

    // A bill is still paired against every position on the contract: a
    // narrow range must not hand an out-of-range neighbour's record over
    const fundingOf = new Map(full.rows.map((r) => [r.id, r.fundingSource]));
    for (const r of [...before.rows, ...after.rows]) {
      expect(r.fundingSource, r.symbol).toBe(fundingOf.get(r.id));
    }

    // Paging inside a range walks the same slice
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 40; i++) {
      const p = await history.listPositionHistory(USER3, {
        limit: 2,
        fromTs: cut,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...p.rows.map((r) => r.id));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(after.rows.map((r) => r.id));
  });
});
