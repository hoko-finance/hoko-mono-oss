/**
 * Smoke test: option **price tick band** checks, run on OKX demo trading /
 * Deribit Test.
 *
 * This is the on-exchange criterion for #180 / PR #189 "converge four twin
 * implementations into @hoko/schemas". Unit tests lock in that the four agree
 * with each other, but "agree" could also mean all four are wrong together —
 * only the exchange can judge "is this price valid".
 *
 * ## Criteria
 * 1. **Real band table**: the instrument table really carries tiers; on OKX
 *    also fetch the raw range table and assert the lowest band starts at 0
 *    (the "clamp lower bound" PR #189 added to tickBandsToSteps should be a
 *    no-op on real data — this is an on-exchange recheck of that sentence in
 *    the official docs), with zero `[okx:tickBands]` warnings throughout
 *    normalization.
 * 2. **Both sides agree**: same contract, sampled on both sides of the
 *    threshold, api's optionPriceTick and the adapter side (okx priceTickSz /
 *    deribit deribitTickFor) are equal point by point.
 * 3. **Four exchange probes** pin down the band **line** itself: one on / one
 *    off the coarse grid above the threshold, one on / one off the fine grid
 *    below it. Verifying only the coarse half isn't enough — that could also
 *    come from "the contract is coarse everywhere", leaving where the line is
 *    entirely unverified.
 *
 * ## The two exchanges react differently to "off-grid prices" (measured
 * 2026-09-17)
 * - **OKX demo trading doesn't reject; it rounds down itself**: send 0.0456,
 *   read back 0.0455; send 0.00175, read back 0.0017. So if we compute by the
 *   fine band locally, the "将自动调整为 X" (Will be adjusted to X) the user
 *   sees is one tick off the real landing price — exactly what #178 fixed,
 *   and the exchange won't raise an error for you.
 * - **Deribit Test rejects outright**: `-32602 Invalid params — must conform
 *   to tick size`.
 * So the criterion is phrased to hold for both: **an off-grid price is never
 * kept as is**.
 *
 * ## Fallback when the account can't place orders (validation-order
 * criterion)
 * Both Deribit Test account rows are currently `locked_by_admin`. But
 * measurement shows parameter validation happens **before** the account
 * status check (off-grid gets a tick rejection, on-grid gets 10019), so "the
 * on-grid price's rejection reason isn't tick-related" by itself proves it
 * passed tick validation. When the script detects an account-type rejection
 * it automatically falls back to this criterion and **declares so
 * explicitly**, never disguising it as "placed".
 *
 * ## Safety boundaries (same as the other smoke tests)
 * - Must explicitly name `--account=<uuid>`; runs only on `simulated=true`
 *   rows, asserted before running. **Credentials come from the
 *   exchange_accounts row, not .env**;
 * - Places only **buy** orders, priced strictly below the best bid (designed
 *   never to fill), touching no positions;
 * - Quantity is the minimum order size; cancels only orders this run placed
 *   (one by one by ordId, never a "cancel all of the account's in-flight
 *   orders" cleanup — been burned by that);
 * - `finally` cancels every order this run placed as a fallback; prints no
 *   key material.
 *
 * Usage:
 *   cd apps/api && bun --env-file=../../.env run scripts/smoke-option-tick-bands.ts \
 *     --exchange=okx|deribit --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { deribitTickFor } from '../../../packages/exchange-adapters/src/adapters/deribit/map';
import {
  priceTickSz,
  resolveOkxOptionTdMode,
} from '../../../packages/exchange-adapters/src/adapters/okx/rest-private';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionPriceTick } from '../src/lib/option-order';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = (arg('exchange') ?? 'okx') as 'okx' | 'deribit';
const ACCOUNT_ID = arg('account');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

if (!ACCOUNT_ID) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, ACCOUNT_ID),
});
if (account?.exchange !== EXCHANGE || account.simulated !== true) {
  console.error(`该账户行不是 ${EXCHANGE} 模拟盘（拒绝在实盘上运行）`);
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(account);
const adapter = getAdapter(EXCHANGE);
const client = adapter.createPrivateClient(credentials, { simulated: true });

/**
 * Collect this run's [okx:tickBands] warnings: criterion 1 asserts the real
 * table should produce none
 */
const bandWarnings: string[] = [];
const origWarn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  const line = args.join(' ');
  if (line.includes('[okx:tickBands]')) bandWarnings.push(line);
  origWarn(...args);
};

/**
 * Multiply by n ticks in decimal then format, avoiding noise like 0.1+0.2
 */
function stepBy(price: number, tick: number, n: number): string {
  const dp = (String(tick).split('.')[1] ?? '').length;
  return (Math.round((price + n * tick) / tick) * tick).toFixed(dp);
}

/**
 * Orders placed this run. Each carries its own rawSymbol: needed to cancel,
 * and criterion 5 uses a different contract
 */
const placed: { id: string; label: string; raw: string }[] = [];
const cancelled: string[] = [];
/** OKX's real range table (fetched in criterion 1, reused in criterion 2) */
let realBands: { minPx: string; maxPx: string; tickSz: string }[] = [];
/**
 * Account mode: option tdMode is resolved by acctLv; hardcoding cash is
 * bound to hit 51000 on acctLv=2
 */
let acctLv: string | undefined;
/**
 * Borrows the adapter's signed GET rather than copying the auth logic. The
 * Deribit client has no such method, so it's fetched lazily at use (those
 * spots are only in the okx branch anyway)
 */
const okxGet = (path: string, query?: Record<string, string>) =>
  (
    client as unknown as {
      get: (p: string, q?: Record<string, string>) => Promise<unknown>;
    }
  ).get(path, query);

try {
  console.log(`\n=== ${EXCHANGE} 模拟盘：期权分档 tick 冒烟 ===`);
  console.log(`账户行 ${ACCOUNT_ID}（simulated=${account.simulated}）`);
  if (EXCHANGE === 'okx') {
    const cfg = (await okxGet('/api/v5/account/config')) as {
      acctLv?: string;
    }[];
    acctLv = cfg[0]?.acctLv;
    console.log(`acctLv=${acctLv}`);
  }

  // ---------- Criterion 1: real band table ----------
  console.log('\n[1] 真实分档表');
  // The public client goes through **the product path** (getPublicClient →
  // publicEnvConfig), not `adapter.createPublicClient({ simulated: true })` —
  // the latter's `simulated` isn't an AdapterConfig field, so it's as if
  // nothing were passed: OKX's `x-simulated-trading: 1` header isn't attached
  // and what's read back is the **live** instrument table. Live BTC-USD has
  // 646 contracts, demo only 536, so the contract picked below might not
  // exist on demo at all, and ordering returns 51001 (hit in measurement on
  // 2026-09-17: the fine-band probe picked BTC-USD-260917-75750-P, which demo
  // has no such contract for).
  const instruments = await getPublicClient(EXCHANGE, {
    simulated: true,
  }).getInstruments('option');
  const banded = instruments.filter((i) => (i.tickSizeSteps?.length ?? 0) > 0);
  check(
    '合约表带梯度（拿不到就整支无从验证，必须显式红）',
    banded.length > 0,
    `${banded.length}/${instruments.length} 个合约带 tickSizeSteps`,
  );
  // It's perfectly normal for the normalized first band's abovePrice **not**
  // to be '0' — tickBandsToSteps filters out the band "equal to the base
  // tick" (BTC-USD's [0, 0.005) is exactly 0.0001 = base tick). To verify
  // "the lowest band starts at 0" you must look at the **raw range table**;
  // looking at the normalized result would invert this criterion.
  if (EXCHANGE === 'okx') {
    const fam =
      banded[0]?.rawSymbol.split('-').slice(0, 2).join('-') ?? 'BTC-USD';
    const rows = (await okxGet('/api/v5/public/instrument-tick-bands', {
      instType: 'OPTION',
      instFamily: fam,
    })) as { tickBand?: { minPx: string; maxPx: string; tickSz: string }[] }[];
    realBands = rows[0]?.tickBand ?? [];
    const lowest = [...realBands].sort(
      (a, b) => Number(a.minPx) - Number(b.minPx),
    )[0];
    check(
      `${fam} 原始区间表最低档从 0 起（钳下界在真实数据上是 no-op）`,
      realBands.length > 0 && Number(lowest?.minPx) === 0,
      `最低档 minPx=${lowest?.minPx} tickSz=${lowest?.tickSz}`,
    );
  }
  check(
    '归一过程零告警（真实表满足全部等价前提）',
    bandWarnings.length === 0,
    bandWarnings[0] ?? '',
  );

  // ---------- Pick a contract whose "best bid falls in the coarse band"
  // ----------
  const pub = getPublicClient(EXCHANGE, { simulated: true });
  let picked:
    | {
        symbol: string;
        raw: string;
        bid: number;
        fine: number;
        coarse: number;
        minSz: number;
      }
    | undefined;
  for (const meta of banded.slice(0, 120)) {
    const steps = (meta.tickSizeSteps ?? []).map((s) => ({
      abovePrice: Number(s.abovePrice),
      tickSize: Number(s.tickSize),
    }));
    const fine = Number(meta.tickSize);
    const threshold = Math.min(
      ...steps.map((s) => s.abovePrice).filter((v) => v > 0),
    );
    if (!Number.isFinite(threshold)) continue;
    const coarse = optionPriceTick(
      { tickSize: fine, tickSizeSteps: steps },
      threshold,
    );
    // This family has only one band; can't verify "coarse vs fine"
    if (!(coarse > fine)) continue;
    let book: Awaited<ReturnType<typeof pub.getOrderBook>>;
    try {
      book = await pub.getOrderBook(meta.ref, 5);
    } catch {
      continue;
    }
    const bid = Number(book.bids?.[0]?.[0]);
    // The best bid must be **clearly** above the threshold: the order price
    // has to be below the bid while still staying in the coarse band
    if (!(bid > threshold * 3)) continue;
    picked = {
      symbol: meta.ref.symbol,
      raw: meta.rawSymbol,
      bid,
      fine,
      coarse,
      minSz: Number(meta.minTradeSize),
    };
    break;
  }
  if (!picked) {
    console.error(
      '\n找不到「买一落在粗档区间」的合约——今天的盘口验不了判据 3/4，中止',
    );
    process.exit(1);
  }
  console.log(
    `\n选中 ${picked.symbol}（${picked.raw}）买一=${picked.bid} 细档=${picked.fine} 粗档=${picked.coarse}`,
  );

  // ---------- Criterion 2: four places agree ----------
  console.log('\n[2] api 与 adapter 同解');
  const metaFull = banded.find((i) => i.ref.symbol === picked?.symbol);
  const steps = (metaFull?.tickSizeSteps ?? []).map((s) => ({
    abovePrice: Number(s.abovePrice),
    tickSize: Number(s.tickSize),
  }));
  const threshold = Math.min(
    ...steps.map((s) => s.abovePrice).filter((v) => v > 0),
  );
  const samples = [
    threshold / 2,
    threshold - picked.fine,
    threshold,
    threshold + picked.fine,
    picked.bid,
  ];
  for (const px of samples) {
    const api = optionPriceTick(
      { tickSize: picked.fine, tickSizeSteps: steps },
      px,
    );
    const side =
      EXCHANGE === 'okx'
        ? Number(
            priceTickSz(
              {
                multiplier: '1',
                lotSz: '1',
                minSz: '1',
                tickSz: String(picked.fine),
                // Feed the **real** range table: reconstructing from the
                // normalized steps would lose the filtered-out lowest band;
                // the reconstructed table wouldn't start at 0, the lower-bound
                // clamp would kick in, and the two sides would disagree — a
                // fabricated divergence; the product path reads exactly this
                // real table
                tickBands: realBands,
              },
              String(px),
            ),
          )
        : deribitTickFor(
            {
              tickSize: picked.fine,
              tickSizeSteps: steps.map((s) => ({
                above_price: s.abovePrice,
                tick_size: s.tickSize,
              })),
              minTradeAmount: picked.minSz,
            },
            px,
          );
    check(`px=${px} 两侧同解`, api === side, `api=${api} adapter=${side}`);
  }

  // ---------- Criteria 3/4/5: how the exchange itself treats the band line
  // ----------
  //
  // Measured (OKX demo trading 2026-09-17): off-grid prices are **not
  // rejected**; the exchange rounds down itself (sending 0.0451/0.0452/0.0453
  // all read back as 0.045). On the Deribit side, earlier measurement showed
  // outright rejection (`-32602 must conform to tick size`, see
  // probe-deribit-post-only). Both reactions prove the same thing, so the
  // criterion is phrased to **hold for both**: an off-grid price is never kept
  // as is. Conversely, if we compute by the fine band locally, the
  // "将自动调整为 X" (Will be adjusted to X) the user sees is one tick off the
  // real landing price — exactly what #178 fixed.
  const target = Math.max(picked.bid * 0.6, threshold * 2);
  const onGrid = stepBy(target, picked.coarse, 0);
  // Within the coarse band, off the coarse grid
  const offGrid = stepBy(Number(onGrid), picked.fine, 1);
  if (!(Number(onGrid) < picked.bid) || !(Number(offGrid) < picked.bid)) {
    console.error('挂单价没有严格低于买一（有成交风险），中止');
    process.exit(1);
  }

  type PlaceResult = {
    ok: boolean;
    id?: string;
    err?: string;
    readback?: string;
  };
  async function place(
    px: string,
    rawSymbol: string,
    tag: string,
  ): Promise<PlaceResult> {
    if (EXCHANGE === 'okx') {
      const raw = client as unknown as {
        postRaw: (
          p: string,
          b: unknown,
        ) => Promise<{
          body?: {
            code?: string;
            msg?: string;
            data?: { sCode?: string; sMsg?: string; ordId?: string }[];
          };
        }>;
      };
      const res = await raw.postRaw('/api/v5/trade/order', {
        instId: rawSymbol,
        // Same resolution as production (acctLv=1 always cash, 2 doesn't
        // accept cash → 51000); don't hardcode
        tdMode: resolveOkxOptionTdMode(acctLv, undefined) ?? 'cross',
        side: 'buy',
        ordType: 'limit',
        px,
        sz: '1',
        clOrdId: `hktick${tag}${Date.now().toString(36)}`,
      });
      const row = res.body?.data?.[0];
      const sCode = row?.sCode ?? res.body?.code;
      if (sCode !== '0' || !row?.ordId) {
        return {
          ok: false,
          err: `${sCode} ${row?.sMsg ?? res.body?.msg ?? ''}`.trim(),
        };
      }
      const q = (await okxGet('/api/v5/trade/order', {
        instId: rawSymbol,
        ordId: row.ordId,
      })) as { px?: string }[];
      return { ok: true, id: row.ordId, readback: q[0]?.px };
    }
    const raw = client as unknown as {
      call: <T>(m: string, p: Record<string, string>, t?: string) => Promise<T>;
      auth: () => Promise<{ token: string }>;
    };
    const { token } = await raw.auth();
    try {
      const r = await raw.call<{ order: { order_id: string; price: number } }>(
        'private/buy',
        {
          instrument_name: rawSymbol,
          amount: String(picked?.minSz ?? 0.1),
          type: 'limit',
          price: px,
          post_only: 'true',
        },
        token,
      );
      return {
        ok: true,
        id: r.order.order_id,
        readback: String(r.order.price),
      };
    } catch (e) {
      return { ok: false, err: (e as Error).message };
    }
  }

  /**
   * Whether the rejection is the "price off grid" kind: OKX 51006 / Deribit
   * -32602 must conform to tick size
   */
  const isTickReject = (err?: string) =>
    !!err && /51006|must conform to tick size|tick size/i.test(err);
  /**
   * Whether the rejection is account-status related (can't order; unrelated
   * to price)
   */
  const isBlocked = (err?: string) =>
    !!err && /locked_by_admin|10019|insufficient|not enough|balance/i.test(err);
  const same = (a: string | undefined, b: string) => Number(a) === Number(b);

  // ---------- Criterion 5's contract: best bid **below** the threshold
  // ----------
  // Without it, criteria 3/4 could also come from "the contract is coarse
  // everywhere", and whether the band **line** exists goes entirely
  // unverified.
  let cheap: { raw: string; bid: number } | undefined;
  const fam = (id: string) => id.split('-').slice(0, 2).join('-');
  for (const meta of banded.slice(0, 200)) {
    if (fam(meta.rawSymbol) !== fam(picked.raw)) continue;
    let book: Awaited<ReturnType<typeof pub.getOrderBook>>;
    try {
      book = await pub.getOrderBook(meta.ref, 5);
    } catch {
      continue;
    }
    const bid = Number(book.bids?.[0]?.[0]);
    if (!(bid > picked.fine * 20) || !(bid < threshold)) continue;
    cheap = { raw: meta.rawSymbol, bid };
    break;
  }

  type Probe = {
    label: string;
    px: string;
    raw: string;
    /**
     * true = this price is **not** on the grid of its band; the exchange must
     * react
     */
    offGrid: boolean;
  };
  const probes: Probe[] = [
    {
      label: `粗档网格上 ${onGrid}`,
      px: onGrid,
      raw: picked.raw,
      offGrid: false,
    },
    {
      label: `粗档网格外 ${offGrid}`,
      px: offGrid,
      raw: picked.raw,
      offGrid: true,
    },
  ];
  if (cheap) {
    const finePx = stepBy(cheap.bid * 0.6, picked.fine, 0);
    // Off the fine grid: half a fine tick, landing between 0.0001 grid points
    const fineOff = (Number(finePx) + picked.fine / 2).toFixed(
      (String(picked.fine).split('.')[1] ?? '').length + 1,
    );
    probes.push(
      {
        label: `细档网格上 ${finePx}（门槛之下）`,
        px: finePx,
        raw: cheap.raw,
        offGrid: false,
      },
      {
        label: `细档网格外 ${fineOff}（门槛之下）`,
        px: fineOff,
        raw: cheap.raw,
        offGrid: true,
      },
    );
  } else {
    console.log('\n  ·  今天没有买一落在门槛之下的合约，细档那两条探针跳过');
  }

  console.log('\n[3/4/5] 交易所探针');
  const results: { probe: Probe; res: PlaceResult }[] = [];
  for (const [i, probe] of probes.entries()) {
    // The tag goes into clOrdId and may only be alphanumeric (OKX returns
    // 51000 Parameter clOrdId error on Chinese characters)
    const res = await place(probe.px, probe.raw, `p${i}`);
    if (res.ok && res.id) {
      placed.push({ id: res.id, label: probe.label, raw: probe.raw });
    }
    results.push({ probe, res });
    console.log(
      `  送 ${probe.px} @ ${probe.raw} → ${res.ok ? `受理，回读 ${res.readback}` : `拒 ${res.err}`}`,
    );
  }

  // When the account can't place orders, fall back to the **validation order**
  // criterion: Deribit's parameter validation happens before the account lock
  // (measured: off-grid prices return -32602 tick, on-grid prices return
  // 10019 locked_by_admin), so "the rejection isn't tick-related" by itself
  // proves the price passed tick validation.
  const blocked = results.some(({ res }) => isBlocked(res.err));
  if (blocked) {
    console.log(
      '\n  ⚠️ 该账户下不了单（locked_by_admin 之类）。退到**校验序**判据：\n' +
        '     交易所先校验参数、后查账户状态（下面「网格外」那条拿到的是 tick 拒因，\n' +
        '     不是账户拒因，这一点本身就证明了次序）。故「网格上」只要求拒因**不是**\n' +
        '     tick 类 —— 它证明该价通过了 tick 校验，只是没能挂上。',
    );
  }

  for (const { probe, res } of results) {
    if (probe.offGrid) {
      // Off grid: rejected (Deribit) or rounded by the exchange (OKX) both
      // count; kept as is would mean "the band doesn't exist"
      const kept = res.ok && same(res.readback, probe.px);
      check(
        `${probe.label}：交易所有反应（拒 or 归整），不会原样保留`,
        !kept,
        res.ok ? `回读 ${res.readback}` : (res.err ?? ''),
      );
    } else {
      const okIdentity = res.ok && same(res.readback, probe.px);
      const okByOrder = !res.ok && isBlocked(res.err) && !isTickReject(res.err);
      check(
        `${probe.label}：通过 tick 校验${okByOrder ? '（校验序判据）' : '且回读恒等'}`,
        okIdentity || okByOrder,
        res.ok ? `送 ${probe.px} 回读 ${res.readback}` : (res.err ?? ''),
      );
    }
  }

  // Guard against a no-op: at least one result must really show the exchange
  // reacting to an off-grid price, otherwise the loop above could all come
  // from "the exchange doesn't care at all"
  const reacted = results.some(
    ({ probe, res }) =>
      probe.offGrid &&
      ((!res.ok && isTickReject(res.err)) ||
        (res.ok && !same(res.readback, probe.px))),
  );
  check(
    '交易所真的在管这条网格（否则以上全部空转）',
    reacted,
    reacted ? '' : '网格外的价被原样收下了',
  );
} finally {
  console.warn = origWarn;
  // Fallback cancel: every order placed this run must be cancelled; failures
  // must be **loud** (don't leave a resting order behind)
  for (const o of placed) {
    try {
      if (EXCHANGE === 'okx') {
        const res = await (
          client as unknown as {
            postRaw: (
              p: string,
              b: unknown,
            ) => Promise<{
              body?: { data?: { sCode?: string; sMsg?: string }[] };
            }>;
          }
        ).postRaw('/api/v5/trade/cancel-order', {
          instId: o.raw,
          ordId: o.id,
        });
        const sCode = res.body?.data?.[0]?.sCode;
        // 51400/51401 = already cancelled / doesn't exist, also counts as
        // cleanly closed out
        cancelled.push(
          `${o.label} → ${sCode === '0' || sCode === '51400' || sCode === '51401' ? '已撤' : `⚠️ ${sCode} ${res.body?.data?.[0]?.sMsg ?? ''}`}`,
        );
      } else {
        const raw = client as unknown as {
          call: <T>(
            m: string,
            p: Record<string, string>,
            t?: string,
          ) => Promise<T>;
          auth: () => Promise<{ token: string }>;
        };
        const { token } = await raw.auth();
        await raw.call('private/cancel', { order_id: o.id }, token);
        cancelled.push(`${o.label} → 已撤`);
      }
    } catch (e) {
      cancelled.push(`${o.label} → ⚠️ 撤单失败 ${(e as Error).message}`);
    }
  }
}

console.log(`\n=== ${EXCHANGE}：${pass} 通过 / ${failed} 失败 ===`);
if (cancelled.length) {
  console.log('收口（本轮挂出的单）:');
  for (const line of cancelled) console.log(`  ${line}`);
  if (cancelled.some((l) => l.includes('⚠️'))) {
    console.log('  ↑ 有撤不掉的单，请手动确认');
  }
}
process.exit(failed ? 1 : 0);
