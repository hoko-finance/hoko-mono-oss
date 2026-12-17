/**
 * Probe (#223, Logic Audit L14): when the same label rests on two different
 * instruments, does a reverse lookup by label pick the wrong order. Places
 * real orders on Test, designed to be unfillable.
 *
 * ## What to settle
 * F1 fact: under the same (currency, label), does
 *    `private/get_order_state_by_label` **return multiple rows across
 *    instruments**, or return `13032 non_unique_order_label`? — this decides
 *    whether `?? rows[0]` can be hit. The docs say it's meant for "a group of
 *    orders sharing a label", but it was never measured.
 * A1/A2: adapter.getOrder by label for X / Y each returns its own
 *    instrument's order (independent of row order).
 * A3: querying by the same label on a third instrument Z **with no resting
 *    order** → should be OrderGoneError; before the fix (`?? rows[0]`) it
 *    returned X's or Y's order.
 * A4: amend by label on Z (no orderId, so it must read back) → should be
 *    OrderGoneError without sending `private/edit`; before the fix it amended
 *    the price using X/Y's order_id. Criterion: did X's or Y's price change.
 * C1 (#667): cancel by label on Z → should be OrderGoneError, with X and Y
 *    both still resting; before the fix it used `cancel_by_label`, canceling
 *    both X and Y by (currency, label) while reporting success.
 * C2 (#667): cancel by label on X → cancels only X; Y stays open.
 *
 * Running the same script on pre-fix main is the control group (A3/A4 red
 * before #223, C1/C2 red before #667).
 *
 * ## Safety preconditions (abort if any is unmet)
 *  - The account row must be deribit + simulated, and the client baseUrl must
 *    be `test.deribit.com`;
 *  - Buy orders only, size = `min_trade_amount`, price = the instrument's
 *    lowest legal price +1 tick, asserted strictly below best ask;
 *    `post_only` + `reject_post_only`, so anything that would take liquidity
 *    is rejected rather than repriced;
 *  - A4's new price is below the resting price (even less likely to fill);
 *  - `finally` cancels all orders placed this round by order_id, then queries
 *    back by label to confirm nothing remains.
 *
 * Usage: bun --env-file=../../.env run scripts/probe-deribit-label-collision-223.ts \
 *         --account=<deribit demo exchange_accounts.id> [--whoami]
 *   --whoami only prints the Deribit account behind this row's credentials
 *   (read-only), for picking an account.
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import type { InstrumentRef } from '@hoko/schemas';
import { eq } from 'drizzle-orm';
import {
  type DeribitInstMeta,
  deribitOptionNameToSymbol,
  deribitTickFor,
} from '../../../packages/exchange-adapters/src/adapters/deribit/map';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const TEST_HOST = 'https://test.deribit.com';
const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'deribit' || account.simulated !== true) {
  console.error('该账户行不是 deribit 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const client = getAdapter('deribit').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
// The probe touches private fields (baseUrl / auth); noExplicitAny under
// scripts is already relaxed in overrides
const internals = client as any;
if (internals.baseUrl !== TEST_HOST) {
  console.error(`✗ baseUrl=${internals.baseUrl} 不是 Test 环境，中止`);
  process.exit(1);
}
const { token } = await internals.auth();

type Envelope = {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};
/**
 * Bare fetch: we need the full envelope (error codes like 13032 must not be
 * normalized away by the business client)
 */
async function raw(
  method: string,
  params: Record<string, string>,
): Promise<Envelope> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${TEST_HOST}/api/v2/${method}?${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return (await res.json()) as Envelope;
}
async function ok<T>(method: string, params: Record<string, string>) {
  const r = await raw(method, params);
  if (r.error) {
    throw new Error(`${method} → ${JSON.stringify(r.error)}`);
  }
  return r.result as T;
}

const summary = await ok<Record<string, unknown>>(
  'private/get_account_summary',
  { currency: 'BTC', extended: 'true' },
);
console.log(
  `=== account=${account.id} → Deribit id=${summary.id} user=${summary.username} type=${summary.type} ===`,
);
if (process.argv.includes('--whoami')) process.exit(0);

// ---------- Pick instruments: three BTC inverse calls, same expiry, 7+ days
// out ----------

type Instrument = {
  instrument_name: string;
  base_currency: string;
  settlement_currency?: string;
  is_active: boolean;
  expiration_timestamp: number;
  option_type: string;
  strike: number;
  tick_size: number;
  tick_size_steps?: { above_price: number; tick_size: number }[];
  min_trade_amount: number;
};
const insts = (
  await ok<Instrument[]>('public/get_instruments', {
    currency: 'BTC',
    kind: 'option',
    expired: 'false',
  })
).filter(
  (i) =>
    i.is_active &&
    i.settlement_currency === 'BTC' &&
    i.option_type === 'call' &&
    i.expiration_timestamp > Date.now() + 7 * 86_400_000,
);
const expiry = Math.min(...insts.map((i) => i.expiration_timestamp));
// Take the three highest strikes of the same expiry: deepest OTM, so best ask
// is least likely to come down to our resting price
const [instX, instY, instZ] = insts
  .filter((i) => i.expiration_timestamp === expiry)
  .sort((a, b) => b.strike - a.strike);
if (!instX || !instY || !instZ) throw new Error('凑不齐三张同到期合约');

const fmt = (n: number) => n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
const metaOf = (i: Instrument): DeribitInstMeta => ({
  tickSize: i.tick_size,
  tickSizeSteps: i.tick_size_steps ?? [],
  minTradeAmount: i.min_trade_amount,
});
/** The instrument's lowest legal price +1 tick; asserts it's below best ask */
async function restingPrice(i: Instrument) {
  const t = await ok<{ best_ask_price: number | null; min_price: number }>(
    'public/ticker',
    { instrument_name: i.instrument_name },
  );
  const meta = metaOf(i);
  const lo = Math.max(t.min_price, i.tick_size);
  const tick = deribitTickFor(meta, lo);
  const base = Math.ceil(Number((lo / tick).toFixed(9))) * tick;
  // Raise by only 1 tick: on Test even deep OTM can have a 0.0004 best ask
  // (measured); A4's amend goes down 1 tick, landing right back on the lowest
  // price
  const price = base + tick;
  // With no asks Deribit returns best_ask_price=0 rather than null (measured
  // on Test); both count as "no best ask"
  if (t.best_ask_price && price >= t.best_ask_price) {
    throw new Error(
      `✗ ${i.instrument_name} 挂单价 ${price} >= 卖一 ${t.best_ask_price}，中止`,
    );
  }
  return { price, tick, ask: t.best_ask_price };
}

const label = `p223${Date.now().toString(36)}`;
const refOf = (i: Instrument): InstrumentRef => ({
  exchange: 'deribit',
  marketType: 'option',
  symbol: deribitOptionNameToSymbol(i.instrument_name),
});
console.log(
  `合约 X=${instX.instrument_name} Y=${instY.instrument_name} Z=${instZ.instrument_name}（Z 不挂单）label=${label}`,
);

type RawOrder = {
  order_id: string;
  instrument_name: string;
  label?: string;
  order_state: string;
  price: number;
  amount: number;
};
const placed: { name: string; orderId: string; price: number }[] = [];
const verdicts: [string, boolean, string][] = [];
const check = (id: string, pass: boolean, detail: string) => {
  verdicts.push([id, pass, detail]);
  console.log(`${pass ? '✓' : '✗'} ${id} ${detail}`);
};

try {
  for (const inst of [instX, instY]) {
    const { price, ask } = await restingPrice(inst);
    const { order } = await ok<{ order: RawOrder }>('private/buy', {
      instrument_name: inst.instrument_name,
      amount: String(inst.min_trade_amount),
      type: 'limit',
      price: fmt(price),
      time_in_force: 'good_til_cancelled',
      post_only: 'true',
      reject_post_only: 'true',
      label,
    });
    placed.push({ name: inst.instrument_name, orderId: order.order_id, price });
    console.log(
      `  挂出 ${inst.instrument_name} order=${order.order_id} px=${fmt(price)} ask=${ask} state=${order.order_state}`,
    );
  }
  const [px, py] = placed as [(typeof placed)[0], (typeof placed)[0]];

  // ---------- F1: the real shape of by_label ----------
  const byLabel = await raw('private/get_order_state_by_label', {
    currency: 'BTC',
    label,
  });
  if (byLabel.error) {
    check(
      'F1',
      false,
      `by_label 回错误 ${JSON.stringify(byLabel.error)}（不是跨合约回多行）`,
    );
  } else {
    const rows = byLabel.result as RawOrder[];
    const names = rows.map((r) => r.instrument_name);
    check(
      'F1',
      rows.length === 2 && names.includes(px.name) && names.includes(py.name),
      `by_label 回 ${rows.length} 行：${rows.map((r) => `${r.instrument_name}/${r.order_id}`).join(', ')}` +
        `（行序 rows[0]=${names[0] ?? '-'}）`,
    );
  }

  // ---------- A1/A2: each returns its own instrument's order ----------
  for (const [id, inst, want] of [
    ['A1', instX, px],
    ['A2', instY, py],
  ] as const) {
    try {
      const o = await client.getOrder(refOf(inst), { clientOrderId: label });
      check(
        id,
        o.orderId === want.orderId,
        `getOrder(${inst.instrument_name}) → ${o.orderId}（应为 ${want.orderId}）`,
      );
    } catch (e) {
      check(id, false, `getOrder(${inst.instrument_name}) 抛 ${String(e)}`);
    }
  }

  // ---------- A3: third instrument, query by the same label ----------
  try {
    const o = await client.getOrder(refOf(instZ), { clientOrderId: label });
    check(
      'A3',
      false,
      `getOrder(${instZ.instrument_name}) 认错单：回了 ${o.orderId}（${o.ref.symbol}）`,
    );
  } catch (e) {
    check(
      'A3',
      e instanceof OrderGoneError,
      `getOrder(${instZ.instrument_name}) 抛 ${e instanceof Error ? e.constructor.name : String(e)}`,
    );
  }

  // ---------- A4: third instrument, amend by label ----------
  const { tick: zTick } = await restingPrice(instZ);
  const newPrice = Math.min(px.price, py.price) - zTick;
  let amendErr: unknown;
  try {
    await client.amendOrder({
      ref: refOf(instZ),
      clientOrderId: label,
      newPrice: fmt(newPrice),
    });
  } catch (e) {
    amendErr = e;
  }
  const after = await Promise.all(
    placed.map((p) =>
      ok<RawOrder>('private/get_order_state', { order_id: p.orderId }),
    ),
  );
  const touched = after.filter(
    (o, i) => Math.abs(o.price - (placed[i]?.price ?? 0)) > 1e-12,
  );
  check(
    'A4',
    amendErr instanceof OrderGoneError && touched.length === 0,
    `amendOrder(${instZ.instrument_name}) → ${amendErr instanceof Error ? amendErr.constructor.name : '成功返回'}；` +
      (touched.length
        ? `被改掉的别人的单：${touched.map((o) => `${o.instrument_name}/${o.order_id} px→${o.price}`).join(', ')}`
        : 'X/Y 价格均未变'),
  );

  // ---------- C1/C2: cancel by label (#667) ----------
  const states = async () =>
    Object.fromEntries(
      await Promise.all(
        placed.map(async (p) => {
          const o = await ok<RawOrder>('private/get_order_state', {
            order_id: p.orderId,
          });
          return [p.name, o.order_state] as const;
        }),
      ),
    );
  const errName = (e: unknown) =>
    e === undefined
      ? '成功返回'
      : e instanceof Error
        ? e.constructor.name
        : String(e);

  // C1: cancel Z, which has no resting order → OrderGone, X/Y still resting
  // (before the fix, cancel_by_label wiped them all)
  let c1Err: unknown;
  try {
    await client.cancelOrder(refOf(instZ), { clientOrderId: label });
  } catch (e) {
    c1Err = e;
  }
  const s1 = await states();
  check(
    'C1',
    c1Err instanceof OrderGoneError &&
      s1[px.name] === 'open' &&
      s1[py.name] === 'open',
    `cancelOrder(${instZ.instrument_name}) → ${errName(c1Err)}；X=${s1[px.name]} Y=${s1[py.name]}`,
  );

  // C2: cancel X → cancels only X, Y still resting
  let c2Err: unknown;
  try {
    await client.cancelOrder(refOf(instX), { clientOrderId: label });
  } catch (e) {
    c2Err = e;
  }
  const s2 = await states();
  check(
    'C2',
    c2Err === undefined &&
      s2[px.name] === 'cancelled' &&
      s2[py.name] === 'open',
    `cancelOrder(${instX.instrument_name}) → ${errName(c2Err)}；X=${s2[px.name]}（应 cancelled）Y=${s2[py.name]}（应 open）`,
  );
} finally {
  for (const p of placed) {
    const r = await raw('private/cancel', { order_id: p.orderId });
    console.log(
      `  撤 ${p.name} ${p.orderId}：${r.error ? JSON.stringify(r.error) : 'ok'}`,
    );
  }
  const left = await raw('private/get_order_state_by_label', {
    currency: 'BTC',
    label,
  });
  const open = ((left.result ?? []) as RawOrder[]).filter(
    (o) => o.order_state === 'open' || o.order_state === 'untriggered',
  );
  console.log(
    open.length === 0
      ? '  ✓ 本轮挂单已全部撤净'
      : `  ✗ 仍有在途：${open.map((o) => o.order_id).join(', ')}`,
  );
}

const failed = verdicts.filter(([, pass]) => !pass);
console.log(
  `\n结论：${verdicts.length - failed.length}/${verdicts.length} 通过${failed.length ? `；失败 ${failed.map(([id]) => id).join(', ')}` : ''}`,
);
process.exit(failed.length ? 1 : 0);
