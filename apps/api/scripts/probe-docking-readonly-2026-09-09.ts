/**
 * Remaining probes for audit 2026-09-09 (mostly read-only, each with its
 * criterion).
 *
 * Covers:
 * - **T-D4 / M-D7**: are Deribit `qty_tick_size` and `min_trade_amount`
 *   always equal;
 * - **M-D5**: what `public/get_instrument` really returns for an expired
 *   instrument (state/is_active);
 * - **M-D4**: can `trade_id` actually collide between the BTC and ETH buckets;
 * - **H1**: what `get_order_state` returns for an old order beyond the
 *   window, and whether the history endpoint can retrieve it;
 * - **M-O1**: actual values of `pnl` and `balChg` in OKX funding fee bills
 *   (especially subType=174).
 *
 * All read-only: no orders, no cancels, no amends.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-docking-readonly-2026-09-09.ts \
 *     --deribit=<uuid> --okx=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

type Row = Record<string, string>;
const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

async function clientFor(exchange: 'deribit' | 'okx', id: string) {
  const account = await db.query.exchangeAccounts.findFirst({
    where: eq(schema.exchangeAccounts.id, id),
  });
  if (!account || account.exchange !== exchange || account.simulated !== true) {
    throw new Error(`${id} 不是 ${exchange} 模拟盘账户行`);
  }
  return getAdapter(exchange).createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
    { simulated: true },
  );
}

// ---------------- Deribit ----------------
const deribitId = arg('deribit');
if (deribitId) {
  const c = await clientFor('deribit', deribitId);
  const raw = c as unknown as {
    call: <T>(m: string, p?: Record<string, string>) => Promise<T>;
    tradeCall: <T>(m: string, p?: Record<string, string>) => Promise<T>;
  };
  const pub = raw.call.bind(raw);
  const priv = raw.tradeCall.bind(raw);

  console.log('=== Deribit ===\n');

  // --- T-D4 / M-D7: full count of qty_tick_size vs min_trade_amount ---
  let same = 0;
  let diff = 0;
  const samples: string[] = [];
  let missing = 0;
  for (const currency of ['BTC', 'ETH']) {
    const insts = await pub<
      Array<{
        instrument_name: string;
        min_trade_amount: number;
        qty_tick_size?: number;
      }>
    >('public/get_instruments', { currency, kind: 'option' });
    for (const i of insts) {
      if (i.qty_tick_size === undefined) {
        missing++;
        continue;
      }
      if (i.qty_tick_size === i.min_trade_amount) same++;
      else {
        diff++;
        if (samples.length < 5) {
          samples.push(
            `${i.instrument_name} qty_tick_size=${i.qty_tick_size} min_trade_amount=${i.min_trade_amount}`,
          );
        }
      }
    }
  }
  console.log(
    `[T-D4/M-D7] 期权合约全量：两字段相等 ${same} 个 / 不等 ${diff} 个 / 无 qty_tick_size ${missing} 个`,
  );
  for (const s of samples) console.log(`             ${s}`);

  // --- M-D5: get_instrument for expired/delisted instruments ---
  const expired = await pub<Array<{ instrument_name: string }>>(
    'public/get_instruments',
    { currency: 'BTC', kind: 'option', expired: 'true' },
  ).catch(() => []);
  const one = expired[0]?.instrument_name;
  if (one) {
    const inst = await pub<{
      instrument_name: string;
      is_active?: boolean;
      state?: string;
    }>('public/get_instrument', { instrument_name: one }).catch(
      (e) => ({ instrument_name: one, state: `ERR ${e}` }) as never,
    );
    console.log(
      `[M-D5]     到期合约 ${one}：is_active=${inst.is_active} state=${inst.state ?? '(无该字段)'}`,
    );
  } else {
    console.log('[M-D5]     拿不到已到期合约列表，跳过');
  }

  // --- M-D4: can BTC / ETH trade_id collide ---
  const ids: Record<string, Set<string>> = {};
  for (const currency of ['BTC', 'ETH']) {
    const res = await priv<{ trades: Array<{ trade_id: string }> }>(
      'private/get_user_trades_by_currency_and_time',
      {
        currency,
        kind: 'option',
        start_timestamp: '0',
        end_timestamp: String(Date.now()),
        count: '1000',
        sorting: 'desc',
        historical: 'false',
      },
    ).catch(() => ({ trades: [] }));
    ids[currency] = new Set(res.trades.map((t) => t.trade_id));
  }
  const btc = ids.BTC ?? new Set();
  const eth = ids.ETH ?? new Set();
  const overlap = [...btc].filter((i) => eth.has(i));
  console.log(
    `[M-D4]     近端成交 BTC ${btc.size} 笔 / ETH ${eth.size} 笔，trade_id 交集 ${overlap.length} 个${
      overlap.length ? `（例：${overlap.slice(0, 3).join(', ')}）` : ''
    }`,
  );
  const shape = [...btc, ...eth].slice(0, 4);
  console.log(
    `             trade_id 形状样例：${shape.join(', ') || '(无成交)'}`,
  );

  // --- H1: how an old order behaves on get_order_state and the history
  // endpoint ---
  // Find an order **known to have closed long ago**: pick one from history,
  // then query order_state with its id
  const hist = await priv<
    Array<{
      order_id: string;
      instrument_name: string;
      order_state: string;
      last_update_timestamp: number;
    }>
  >('private/get_order_history_by_currency', {
    currency: 'BTC',
    kind: 'option',
    count: '20',
    include_old: 'true',
    include_unfilled: 'true',
    historical: 'true',
  }).catch(() => []);
  const old = hist.find(
    (o) => Date.now() - o.last_update_timestamp > 40 * 60_000,
  );
  if (old) {
    const age = Math.round((Date.now() - old.last_update_timestamp) / 60_000);
    let stateResult: string;
    try {
      const r = await priv<{ order_state: string }>('private/get_order_state', {
        order_id: old.order_id,
      });
      stateResult = `回到了 order_state=${r.order_state}`;
    } catch (e) {
      stateResult = `抛错 ${e instanceof Error ? e.message : e}`;
    }
    console.log(
      `[H1]       ${old.instrument_name} 单 ${old.order_id}（${age} 分钟前终态 ${old.order_state}）：`,
    );
    console.log(`             get_order_state → ${stateResult}`);
    const back = await priv<Array<{ order_id: string; order_state: string }>>(
      'private/get_order_history_by_instrument',
      {
        instrument_name: old.instrument_name,
        count: '100',
        include_old: 'true',
        include_unfilled: 'true',
        historical: 'true',
      },
    ).catch(() => []);
    const found = back.find((o) => o.order_id === old.order_id);
    console.log(
      `             get_order_history_by_instrument(historical) → ${
        found ? `捞回来了，order_state=${found.order_state} ✅` : '没捞到 ❌'
      }`,
    );
  } else {
    console.log('[H1]       历史里没有超过 40 分钟的老单，跳过');
  }
  await c.close().catch(() => {});
  console.log('');
}

// ---------------- OKX ----------------
const okxId = arg('okx');
if (okxId) {
  const c = await clientFor('okx', okxId);
  const raw = c as unknown as {
    get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  };
  const get = raw.get.bind(raw);
  console.log('=== OKX ===\n');

  // --- M-O1: pnl and balChg in funding fee bills ---
  const bills: Row[] = [];
  for (const path of [
    '/api/v5/account/bills',
    '/api/v5/account/bills-archive',
  ]) {
    const rows = (await get(path, { type: '8', limit: '100' }).catch(
      () => [],
    )) as Row[];
    bills.push(...rows);
    if (bills.length) break;
  }
  const funding = bills.filter(
    (b) => b.subType === '173' || b.subType === '174',
  );
  console.log(`[M-O1]     资金费账单 ${funding.length} 行（type=8）`);
  const byType: Record<
    string,
    { n: number; pnlEmpty: number; mismatch: number }
  > = {};
  for (const b of funding) {
    const k = b.subType;
    byType[k] ??= { n: 0, pnlEmpty: 0, mismatch: 0 };
    const e = byType[k] as { n: number; pnlEmpty: number; mismatch: number };
    e.n++;
    if (!b.pnl || b.pnl === '') e.pnlEmpty++;
    if (b.pnl && b.balChg && Number(b.pnl) !== Number(b.balChg)) e.mismatch++;
  }
  for (const [k, v] of Object.entries(byType)) {
    console.log(
      `             subType=${k}（${k === '173' ? '支出' : '收入'}）：${v.n} 行，pnl 为空 ${v.pnlEmpty} 行，pnl≠balChg ${v.mismatch} 行`,
    );
  }
  for (const b of funding.slice(0, 6)) {
    console.log(
      `             subType=${b.subType} instId=${b.instId} pnl="${b.pnl}" balChg="${b.balChg}" ccy=${b.ccy}`,
    );
  }
  await c.close().catch(() => {});
}

process.exit(0);
