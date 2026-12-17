/**
 * Smoke test: Deribit order reject-reason normalization (**places real orders
 * on Test that really get rejected**).
 *
 * It verifies both ends of the change "reject-reason normalization only
 * closes out the order-placement exit":
 *  - placement hits a business rejection → deterministic reject
 *    (InvalidOrderError), no longer landing as ack_unknown;
 *  - the same class of unmapped code via the **query** exit → still
 *    ExchangeUnavailableError.
 *
 * Every probe is designed to be **unfillable** (size far beyond what the
 * account can afford / price far from the book), so a full run should cause
 * no position change; `finally` still prints positions before and after plus
 * a fallback for leftover orders.
 *
 * Safety preconditions (abort if any is unmet): account simulated===true,
 * baseUrl must be test.deribit.com.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-deribit-reject.ts --account <id>
 */
import {
  type ExchangeCredentials,
  ExchangeUnavailableError,
  getAdapter,
  InvalidOrderError,
} from '@hoko/exchange-adapters';
import { DERIBIT_ACK_UNKNOWN_CODES } from '../../../packages/exchange-adapters/src/adapters/deribit/map';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const TEST_HOST = 'https://test.deribit.com';

const accountArg = process.argv[process.argv.indexOf('--account') + 1];
if (!accountArg || accountArg.startsWith('--')) {
  throw new Error('必须用 --account <id> 指认账户行（凭据取自 DB，不是 .env）');
}

const rows = await db.query.exchangeAccounts.findMany();
const row = rows.find((r) => r.id === accountArg);
if (!row) throw new Error(`账户行不存在: ${accountArg}`);
if (row.exchange !== 'deribit')
  throw new Error(`不是 Deribit 账户: ${row.exchange}`);
if (row.simulated !== true)
  throw new Error(`✗ 不是模拟盘（simulated=${row.simulated}），中止`);

const adapter = getAdapter('deribit');
const client = adapter.createPrivateClient(
  decryptCredentials<ExchangeCredentials>(row),
) as any;
if (client.baseUrl !== TEST_HOST)
  throw new Error(`✗ baseUrl=${client.baseUrl} 不是 Test 环境，中止`);
console.log(
  `✓ 前置断言通过：account=${row.id} simulated=true baseUrl=${client.baseUrl}`,
);

/** Pick the nearest-expiry BTC option contract and its order book */
const insts = (
  await (
    await fetch(
      `${TEST_HOST}/api/v2/public/get_instruments?currency=BTC&kind=option&expired=false`,
    )
  ).json()
).result as { instrument_name: string; expiration_timestamp: number }[];
insts.sort((a, b) => a.expiration_timestamp - b.expiration_timestamp);
const instName = insts[0].instrument_name;
// Deribit instrument names don't zero-pad the date part; the unified symbol
// does: BTC-8SEP26-… → BTC-08SEP26-…
const [base, date, strike, cp] = instName.split('-');
const symbol = `${base}-${date.length === 6 ? `0${date}` : date}-${strike}-${cp}`;
const book = (
  await (
    await fetch(
      `${TEST_HOST}/api/v2/public/get_order_book?instrument_name=${instName}&depth=1`,
    )
  ).json()
).result as { best_ask_price: number; best_bid_price: number };
console.log(
  `合约 ${instName} → symbol ${symbol}  bid=${book.best_bid_price} ask=${book.best_ask_price}`,
);

const ref = {
  exchange: 'deribit' as const,
  marketType: 'option' as const,
  symbol,
};
const posBefore = await client.getPositions('option');
console.log(
  `跑前仓位: ${JSON.stringify(posBefore.map((p: any) => [p.ref.symbol, p.side, p.quantity]))}`,
);

/** Far beyond what the account could ever afford: ensures no probe fills */
const UNAFFORDABLE = '1000000';
let cid = 0;
const label = () => `smokereject${Date.now().toString(36)}${cid++}`;

/**
 * Each probe declares its **expected classification**, compared one by one
 * after the run:
 *  rejectMapped  placement rejected, hits the reject table → InvalidOrderError
 *                + the given reason
 *  rejectUnknown placement rejected, code unmapped → InvalidOrderError(UNKNOWN)
 *                (the main subject of this change)
 *  accept        valid order should still be accepted → success, then
 *                canceled (proves the close-out doesn't hurt normal orders)
 *  queryUnknown  same class of unmapped code via the query exit → still
 *                ExchangeUnavailableError (outcome unknown)
 */
type Expect = 'rejectMapped' | 'rejectUnknown' | 'accept' | 'queryUnknown';
type Probe = {
  name: string;
  expect: Expect;
  reason?: string;
  run: () => Promise<unknown>;
};

const probes: Probe[] = [
  {
    name: '下单｜数量大到买不起 → 已映射拒因',
    expect: 'rejectMapped',
    reason: 'INSUFFICIENT_BALANCE',
    run: () =>
      client.placeOrder({
        ref,
        clientOrderId: label(),
        side: 'buy',
        type: 'limit',
        price: String(book.best_ask_price),
        quantity: UNAFFORDABLE,
      }),
  },
  {
    name: '下单｜市价单带 post_only → 未映射码，走新收口',
    expect: 'rejectUnknown',
    run: () =>
      client.placeOrder({
        ref,
        clientOrderId: label(),
        side: 'buy',
        type: 'market',
        timeInForce: 'postOnly',
        quantity: UNAFFORDABLE,
      }),
  },
  {
    name: '下单｜无持仓下 reduce_only 买入 → 未映射码，走新收口',
    expect: 'rejectUnknown',
    run: () =>
      client.placeOrder({
        ref,
        clientOrderId: label(),
        side: 'buy',
        type: 'limit',
        price: '0.0001',
        quantity: '0.1',
        reduceOnly: true,
      }),
  },
  {
    name: '查单｜非法 order_id → 同类未映射码在查询口仍是「结果未知」',
    expect: 'queryUnknown',
    run: () => client.getOrder(ref, { orderId: 'not-an-order-id' }),
  },
  {
    name: '下单｜远低于盘口的合法限价买单 → 仍正常受理（收口没误伤）',
    expect: 'accept',
    run: () =>
      client.placeOrder({
        ref,
        clientOrderId: label(),
        side: 'buy',
        type: 'limit',
        price: '0.0001',
        quantity: '0.1',
      }),
  },
  {
    // Instrument name doesn't exist at all → public/get_instrument can't find
    // it, instMeta stops it early
    name: '下单｜不存在的合约名 → instMeta 拦下（INSTRUMENT_NOT_FOUND，#221）',
    expect: 'rejectMapped',
    reason: 'INSTRUMENT_NOT_FOUND',
    run: () =>
      client.placeOrder({
        ref: { ...ref, symbol: 'BTC-01JAN99-100000-C' },
        clientOrderId: label(),
        side: 'buy',
        type: 'limit',
        price: '0.0001',
        quantity: '0.1',
      }),
  },
  {
    // An expired instrument on Deribit is state=archivized, and
    // **public/get_instrument still finds it** (measured). Originally this
    // asserted "the rejection lands at the placement exit and is closed out
    // as an unmapped code" (-32602; such orders used to be regulars of
    // ack_unknown); after the 2026-09-09 docking audit M-D5, instMeta stops it
    // **before placement** via `is_active=false / state!='open'` and maps it
    // to INSTRUMENT_SUSPENDED (code=instrument_not_active), and the assertion
    // changed accordingly to a mapped reject reason. The 2026-09-26 release
    // smoke test went red on this once, precisely because the assertion was
    // stuck on the old conclusion.
    name: '下单｜已到期（archivized）合约 → instMeta 前置拦下，映射成 INSTRUMENT_SUSPENDED',
    expect: 'rejectMapped',
    reason: 'INSTRUMENT_SUSPENDED',
    run: () =>
      client.placeOrder({
        ref: { ...ref, symbol: 'BTC-01JAN25-100000-C' },
        clientOrderId: label(),
        side: 'buy',
        type: 'limit',
        price: '0.0001',
        quantity: '0.1',
      }),
  },
];

let failures = 0;
const seen: string[] = [];
try {
  for (const probe of probes) {
    let err: unknown;
    let ok: unknown;
    try {
      ok = await probe.run();
    } catch (e) {
      err = e;
    }
    if (probe.expect === 'accept') {
      const good = !err;
      if (!good) failures += 1;
      console.log(
        `${good ? '✓' : '✗'} ${probe.name}\n    ${good ? `受理 orderId=${(ok as any).orderId}` : `反被拒：${(err as Error).message}`}`,
      );
      continue;
    }
    if (!err) {
      failures += 1;
      console.log(
        `✗ ${probe.name}\n    没被拒，反而成功了：${JSON.stringify(ok)}`,
      );
      continue;
    }
    const e = err as any;
    const code: string = e.raw?.code ?? '(无 code)';
    const reason = e instanceof InvalidOrderError ? e.reason : '-';
    seen.push(code);
    // "Outcome uncertain" codes must never be closed out as rejects at any
    // exit
    if (DERIBIT_ACK_UNKNOWN_CODES.has(code) && e instanceof InvalidOrderError) {
      failures += 1;
      console.log(
        `✗ ${probe.name}\n    ${code} 在「结果不确定」表里，却被收口成拒单`,
      );
      continue;
    }
    let good: boolean;
    if (probe.expect === 'rejectMapped') {
      good = e instanceof InvalidOrderError && reason === probe.reason;
    } else if (probe.expect === 'rejectUnknown') {
      good =
        e instanceof InvalidOrderError &&
        reason === 'UNKNOWN' &&
        !(e instanceof ExchangeUnavailableError) &&
        code !== '(无 code)';
    } else {
      good =
        e instanceof ExchangeUnavailableError &&
        !(e instanceof InvalidOrderError);
    }
    if (!good) failures += 1;
    console.log(
      `${good ? '✓' : '✗'} ${probe.name}\n    ${e.constructor.name} reason=${reason} code=${code} msg=${e.raw?.message ?? e.message}`,
    );
  }
} finally {
  const open = await client.getOpenOrders('option').catch(() => []);
  const mine = open.filter((o: any) =>
    o.clientOrderId?.startsWith('smokereject'),
  );
  for (const o of mine) {
    console.log(`清理残单 ${o.orderId} ${o.clientOrderId}`);
    await client.cancelOrder(o.ref, { orderId: o.orderId }).catch(() => {});
  }
  const posAfter = await client.getPositions('option').catch(() => []);
  console.log(
    `跑后仓位: ${JSON.stringify(posAfter.map((p: any) => [p.ref.symbol, p.side, p.quantity]))}`,
  );
  console.log(`残单数 ${mine.length}｜撞到的码: ${seen.join(', ')}`);
  await client.close?.().catch(() => {});
}
console.log(
  failures === 0 ? '\n✓ 全部探针符合预期' : `\n✗ ${failures} 个探针不符合预期`,
);
process.exit(failures === 0 ? 0 : 1);
