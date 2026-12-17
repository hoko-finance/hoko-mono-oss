/**
 * Probe: what an option expiry actually looks like in
 * `private/get_settlement_history_by_currency`.
 * **Read-only** — queries only; no placing, cancelling or amending orders.
 *
 * ## Origin
 * `getOptionSettlements` in `rest-private.ts` pulls settlement records with
 * `type=delivery`, and `mapDeribitSettlement` in `map.ts` filters again with
 * `raw.type !== 'delivery'`. The basis is the official docs: the `type` enum
 * lists `settlement` / `delivery` / `bankruptcy`, and "options only have
 * expiry delivery, no daily settlement".
 *
 * But this path was never checked against a real key (flagged ⚠️ in
 * `gotchas.md`), and if it does not hold it **silently returns empty**: not a
 * single option expiry PnL makes it into the ledger, the review page is blank
 * for Deribit accounts, and nothing errors.
 *
 * ## What this probe settles
 * 1. For real option expiry records in the account, what is the `type` value?
 *    Does `type=delivery` fetch them?
 * 2. Is `profit_loss` per-account? The current docs say "Platform-wide
 *    aggregate… **not** a per-account value", contradicting "this endpoint
 *    returns events affecting your account".
 * 3. If not per-account, what is the matching entry in
 *    `private/get_transaction_log`?
 *
 * ## Criterion design
 * Question 2 relies on a hard check independent of account size: compare
 * `session_profit_loss` with **this account's equity**. If the former exceeds
 * the whole account's net value, it cannot be this account's PnL.
 *
 * Usage: bun run apps/api/scripts/probe-deribit-settlement.ts
 */
const TEST_HOST = 'https://test.deribit.com';

const apiKey = process.env.DERIBIT_API_KEY ?? process.env.DERIBIT_CLIENT_ID;
const apiSecret =
  process.env.DERIBIT_API_SECRET ?? process.env.DERIBIT_CLIENT_SECRET;
if (!apiKey || !apiSecret) {
  throw new Error('need DERIBIT_API_KEY + DERIBIT_API_SECRET');
}

let token = '';

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}
type Res<T> = { ok: true; value: T } | { ok: false; error: RpcError };

async function call<T>(
  method: string,
  params: Record<string, string> = {},
  auth = false,
): Promise<Res<T>> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(
    `${TEST_HOST}/api/v2/${method}${qs ? `?${qs}` : ''}`,
    {
      headers: auth ? { Authorization: `Bearer ${token}` } : {},
    },
  );
  const body = (await res.json().catch(() => null)) as {
    result?: T;
    error?: RpcError;
  } | null;
  if (body?.error) return { ok: false, error: body.error };
  return { ok: true, value: body?.result as T };
}
const describe = (e: RpcError) =>
  `${e.code} ${e.message} ${JSON.stringify(e.data ?? '')}`;

interface SettlementRow {
  type: string;
  timestamp: number;
  instrument_name: string;
  position: number;
  mark_price?: number;
  index_price?: number;
  profit_loss?: number;
  session_profit_loss?: number;
}

const auth = await call<{ access_token: string }>('public/auth', {
  grant_type: 'client_credentials',
  client_id: apiKey,
  client_secret: apiSecret,
});
if (!auth.ok) throw new Error(`auth failed: ${describe(auth.error)}`);
token = auth.value.access_token;

const CURRENCIES = ['BTC', 'ETH', 'USDC'] as const;

console.log('=== 1) type 参数接受哪些取值 ===');
for (const t of [
  'settlement',
  'delivery',
  'bankruptcy',
  'exercise',
  'expiry',
]) {
  const r = await call<{ settlements: SettlementRow[] }>(
    'private/get_settlement_history_by_currency',
    { currency: 'BTC', type: t, count: '10' },
    true,
  );
  console.log(
    `  type=${t.padEnd(11)} ${
      r.ok
        ? `受理，返回 ${r.value.settlements?.length ?? 0} 条`
        : `拒绝 ${describe(r.error)}`
    }`,
  );
}

console.log('\n=== 2) 不加 type 过滤，账户里真实的记录是什么类型 ===');
const found: SettlementRow[] = [];
for (const ccy of CURRENCIES) {
  const r = await call<{ settlements: SettlementRow[] }>(
    'private/get_settlement_history_by_currency',
    { currency: ccy, count: '50' },
    true,
  );
  if (!r.ok) {
    console.log(`  ${ccy}: 错误 ${describe(r.error)}`);
    continue;
  }
  const rows = r.value.settlements ?? [];
  found.push(...rows);
  const dist: Record<string, number> = {};
  for (const x of rows) dist[x.type] = (dist[x.type] ?? 0) + 1;
  console.log(`  ${ccy}: ${rows.length} 条，type 分布 ${JSON.stringify(dist)}`);
  for (const x of rows.slice(0, 5)) {
    console.log(
      `    ${x.instrument_name} type=${x.type} position=${x.position} ` +
        `profit_loss=${x.profit_loss} session_profit_loss=${x.session_profit_loss}`,
    );
  }
}

console.log(
  '\n=== 3) profit_loss / session_profit_loss 是不是 per-account ===',
);
const acc = await call<{
  summaries: { currency: string; equity: number }[];
}>('private/get_account_summaries', { extended: 'true' }, true);
if (acc.ok) {
  for (const row of found) {
    const ccy = row.instrument_name.split('-')[0]?.split('_')[0] ?? '';
    const equity =
      acc.value.summaries.find((s) => s.currency === ccy)?.equity ?? Number.NaN;
    const sess = row.session_profit_loss ?? Number.NaN;
    console.log(`  ${row.instrument_name} (${ccy})`);
    console.log(
      `    本账户 equity=${equity} ｜ session_profit_loss=${sess} ｜ profit_loss=${row.profit_loss}`,
    );
    if (Number.isFinite(equity) && Number.isFinite(sess) && sess > equity) {
      console.log(
        `    → session_profit_loss (${sess}) 大于整个账户的净值 (${equity})，` +
          '不可能是本账户的盈亏 ⇒ 该字段是全平台聚合值，与文档一致',
      );
    }
  }
}

console.log('\n=== 4) 同一笔到期在 transaction_log 里的真实入账 ===');
for (const ccy of CURRENCIES) {
  const r = await call<{
    logs: {
      type: string;
      instrument_name?: string;
      timestamp: number;
      change?: number;
      cashflow?: number;
      position?: number;
    }[];
  }>(
    'private/get_transaction_log',
    {
      currency: ccy,
      start_timestamp: '0',
      end_timestamp: String(Date.now()),
      count: '200',
    },
    true,
  );
  if (!r.ok) continue;
  const logs = r.value.logs ?? [];
  const dist: Record<string, number> = {};
  for (const x of logs) dist[x.type] = (dist[x.type] ?? 0) + 1;
  console.log(`  ${ccy}: ${logs.length} 条，type 分布 ${JSON.stringify(dist)}`);
  for (const l of logs.filter((x) =>
    ['expiry', 'delivery', 'settlement'].includes(x.type),
  )) {
    console.log(
      `    ${l.instrument_name} type=${l.type} change=${l.change} ` +
        `cashflow=${l.cashflow} position=${l.position} ts=${l.timestamp}`,
    );
  }
}

console.log('\n完成（本脚本只读，未改动任何账户状态）。');
