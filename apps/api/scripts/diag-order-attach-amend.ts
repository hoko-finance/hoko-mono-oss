/**
 * Diagnostic (plan "Perp Order Tpsl Attach Plan" P1): can TP/SL on a
 * **resting order** be attached and amended?
 *
 * Three questions, answered once per exchange:
 * 1. **Add** — can a resting order placed without protection get TP/SL added
 *    afterwards? (OKX `amend-order` attachAlgoOrds / Bitget `modify-order`
 *    preset fields)
 * 2. **Amend** — on a resting order placed with protection, can the
 *    protection price be changed, and does the orderId change afterwards (a
 *    new id breaks the local ledger's attribution by orderId)?
 * 3. **Single leg** — when only one leg is sent in the amend, is the other leg
 *    still there?
 *
 * Every verdict comes from **read-back**, never the acceptance ack: on options
 * OKX was measured to silently drop attachAlgoOrds, with an ack identical to a
 * real attach (see memory okx-option-attach-not-parsed).
 *
 * Placement goes through **the adapter's placeOrder** (posSide / contract
 * conversion / tick rounding all live there; a hand-rolled copy in the script
 * would inevitably drift from the product path); only the "amend" step uses
 * raw requests — that is exactly what the adapter does not have yet, and
 * exactly what is being probed.
 *
 * Safety bounds (copied from the existing diag constraints): runs only on
 * `simulated=true` accounts; always rests limit buys at **70% of last**, which
 * neither fill nor trigger; cleans up afterwards with finally as fallback;
 * prints no key material. **Opens no real position**.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/diag-order-attach-amend.ts \
 *     --okx=<accountId> --bitget=<accountId>
 * To run only one exchange, pass only one. Account rows must be named
 * explicitly — the key in .env is not the account on the product path, and
 * without naming it would land on another row (see memory
 * smoke-account-must-be-named).
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import type { ExchangeId, InstrumentRef } from '@hoko/schemas';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';

const { exchangeAccounts } = schema;
const argOf = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);

const SYMBOL = 'BTC-USDT-PERP';
const QTY = '0.001';

const findings: string[] = [];
const note = (s: string) => {
  findings.push(s);
  console.log(`  → ${s}`);
};

async function credentialsOf(accountId: string, exchange: ExchangeId) {
  const account = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, accountId),
  });
  if (!account) throw new Error(`账户行不存在：${accountId}`);
  if (account.exchange !== exchange) {
    throw new Error(
      `账户 ${accountId} 是 ${account.exchange}，不是 ${exchange}`,
    );
  }
  // Not a single step on a live account: this script really places orders
  if (!account.simulated) {
    throw new Error(`账户 ${accountId} 不是模拟盘，拒绝运行`);
  }
  return decryptCredentials<ExchangeCredentials>(account);
}

/**
 * Last price (from demo-trading market data, same source as the order
 * environment)
 */
async function lastPrice(exchange: ExchangeId, ref: InstrumentRef) {
  const pub = getPublicClient(exchange, { simulated: true });
  const t = await pub.getTicker(ref);
  return Number(t.last);
}

/**
 * Rows returned by the exchange may be an array, or wrapped in { list: [] } /
 * { data: [] }
 */
function rowsOf(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  const o = (raw ?? {}) as Record<string, unknown>;
  for (const k of ['list', 'data', 'rows', 'orders']) {
    if (Array.isArray(o[k])) return o[k] as Array<Record<string, unknown>>;
  }
  return o && Object.keys(o).length ? [o] : [];
}

const round = (v: number, dp: number) => v.toFixed(dp);

// ============================== OKX ==============================

async function probeOkx(accountId: string) {
  console.log(`\n=== OKX（account=${accountId}）===`);
  const ref: InstrumentRef = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: SYMBOL,
  };
  const credentials = await credentialsOf(accountId, 'okx');
  const client = getAdapter('okx').createPrivateClient(credentials, {
    simulated: true,
  });
  /**
   * The adapter's signed GET/POST are private methods; the diagnostic borrows
   * them as-is rather than copying the auth logic
   */
  const raw = client as unknown as {
    get: (p: string, q?: Record<string, string>) => Promise<unknown>;
    postRaw: (
      p: string,
      body: unknown,
    ) => Promise<{
      status: number;
      body?: { code?: string; msg?: string; data?: unknown[] };
    }>;
  };
  const get = (p: string, q?: Record<string, string>) =>
    raw.get.bind(raw)(p, q);
  const post = async (p: string, body: unknown) => {
    const { body: envelope } = await raw.postRaw.bind(raw)(p, body);
    const row = (envelope?.data?.[0] ?? {}) as Record<string, string>;
    return {
      code: envelope?.code ?? '',
      msg: envelope?.msg ?? '',
      sCode: row.sCode ?? '',
      sMsg: row.sMsg ?? '',
      row,
    };
  };

  const instId = 'BTC-USDT-SWAP';
  const last = await lastPrice('okx', ref);
  const px = (mult: number) => round(last * mult, 1);
  console.log(`  现价 ${last}`);

  const placed: string[] = [];
  const place = async (
    label: string,
    attached?: {
      takeProfit?: { triggerPrice: string };
      stopLoss?: { triggerPrice: string };
    },
  ) => {
    try {
      const o = await client.placeOrder({
        ref,
        side: 'buy',
        type: 'limit',
        quantity: QTY,
        price: px(0.7),
        marginMode: 'cross',
        clientOrderId: `diag${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
        ...(attached
          ? {
              attached: {
                ...(attached.takeProfit
                  ? {
                      takeProfit: {
                        triggerPrice: attached.takeProfit.triggerPrice,
                        source: 'mark' as const,
                        execution: 'market' as const,
                      },
                    }
                  : {}),
                ...(attached.stopLoss
                  ? {
                      stopLoss: {
                        triggerPrice: attached.stopLoss.triggerPrice,
                        source: 'mark' as const,
                        execution: 'market' as const,
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      placed.push(o.orderId);
      console.log(`  ${label} ordId=${o.orderId} px=${px(0.7)} qty=${QTY}`);
      return o.orderId;
    } catch (err) {
      console.log(`  ❌ ${label} 下单失败：${(err as Error).message}`);
      return undefined;
    }
  };
  /**
   * Reads back the attached legs registered on this order right now (trusts
   * only the exchange's read-back)
   */
  const readAttached = async (ordId: string) => {
    const row = rowsOf(await get('/api/v5/trade/order', { instId, ordId }))[0];
    const legs = (row?.attachAlgoOrds ?? []) as Array<Record<string, string>>;
    return legs.map((l) => ({
      attachAlgoId: l.attachAlgoId,
      attachAlgoClOrdId: l.attachAlgoClOrdId,
      tp: l.tpTriggerPx,
      sl: l.slTriggerPx,
    }));
  };

  try {
    // —— Q1: add to a resting order placed without attach ——
    console.log('\n【Q1】没带 attach 的单，事后 amend-order 补挂');
    const o1 = await place('Q1 下单（不带 attach）');
    if (o1) {
      const r = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o1,
        attachAlgoOrds: [
          {
            attachAlgoClOrdId: `diagatt${Date.now().toString(36)}`,
            newTpTriggerPx: px(1.3),
            newTpOrdPx: '-1',
            newSlTriggerPx: px(0.5),
            newSlOrdPx: '-1',
          },
        ],
      });
      console.log(
        `  amend 回执 code=${r.code} sCode=${r.sCode} ${r.sMsg || r.msg}`,
      );
      const after = await readAttached(o1);
      console.log(`  回读 attachAlgoOrds=${JSON.stringify(after)}`);
      note(
        after.length
          ? `OKX Q1 新增：**可以**（回读到 ${after.length} 组腿）`
          : `OKX Q1 新增：**不行**（sCode=${r.sCode} ${r.sMsg || r.msg}；回读为空）`,
      );
    }

    // —— Q2 / Q3: place with attach, then amend; send only one leg ——
    console.log('\n【Q2】下单即带 attach，再 amend 改保护价');
    const o2 = await place('Q2 下单（带 attach）', {
      takeProfit: { triggerPrice: px(1.3) },
      stopLoss: { triggerPrice: px(0.5) },
    });
    if (o2) {
      const before = await readAttached(o2);
      console.log(`  下单后回读=${JSON.stringify(before)}`);
      note(
        before.length
          ? 'OKX 下单随带 attach：登记成功（回读到腿）'
          : 'OKX 下单随带 attach：**没登记**（回读为空）',
      );
      const attachClId = before[0]?.attachAlgoClOrdId;
      const attachId = before[0]?.attachAlgoId;
      const r = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o2,
        attachAlgoOrds: [
          {
            ...(attachId
              ? { attachAlgoId: attachId }
              : attachClId
                ? { attachAlgoClOrdId: attachClId }
                : {}),
            newTpTriggerPx: px(1.35),
            newTpOrdPx: '-1',
          },
        ],
      });
      console.log(
        `  amend（只送止盈）回执 code=${r.code} sCode=${r.sCode} ${r.sMsg || r.msg}`,
      );
      const after = await readAttached(o2);
      console.log(`  回读=${JSON.stringify(after)}`);
      const tpChanged = after.some((l) => Number(l.tp) === Number(px(1.35)));
      const slKept = after.some((l) => Number(l.sl) > 0);
      note(
        `OKX Q2 改已有：${tpChanged ? '**可以**（止盈已变）' : `**不行**（sCode=${r.sCode} ${r.sMsg || r.msg}）`}`,
      );
      note(
        `OKX Q3 单腿：只送止盈之后，止损${slKept ? '**还在**' : '**没了**（等于整组替换）'}`,
      );
      note('OKX：amend 不换 ordId（同一 ordId 回读得到）');
    }

    /**
     * Q8: does **the product's existing amend path** (order price only) lose
     * the attached protection?
     *
     * The OKX docs say "attached TP/SL only activates after the parent order
     * fills; if the parent is cancelled before filling it is discarded too" —
     * so the "amend price" path must be confirmed to be a **native amend**,
     * not cancel-and-replace, or one price amend by the user silently loses
     * the protection. We use amend-order, so in theory it is still the same
     * order (ordId unchanged), but only read-back can prove it.
     */
    console.log('\n【Q8】只改委托价（产品现有改单路径），随单保护还在不在');
    const o8 = await place('Q8 下单（带 attach）', {
      takeProfit: { triggerPrice: px(1.3) },
      stopLoss: { triggerPrice: px(0.5) },
    });
    if (o8) {
      const before8 = await readAttached(o8);
      console.log(`  改价前=${JSON.stringify(before8)}`);
      const r8 = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o8,
        newPx: px(0.68),
      });
      console.log(`  只改价 回执 sCode=${r8.sCode} ${r8.sMsg || r8.msg}`);
      const after8 = await readAttached(o8);
      console.log(`  改价后=${JSON.stringify(after8)}`);
      note(
        after8.length === before8.length &&
          after8[0]?.tp === before8[0]?.tp &&
          after8[0]?.sl === before8[0]?.sl
          ? 'OKX Q8 只改委托价：随单保护**原样保留**（原生改单不丢腿）'
          : `OKX Q8 只改委托价：随单保护**变了**（前 ${JSON.stringify(before8)} → 后 ${JSON.stringify(after8)}）`,
      );

      // Q9: size only. Staged TP has the constraint "the sum of TP sizes must
      // equal the order size" (51083); whether a single attached leg follows
      // the size is only known by measuring.
      console.log('\n【Q9】只改委托数量，随单保护还在不在');
      const r9 = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o8,
        newSz: '0.02',
      });
      console.log(`  只改量 回执 sCode=${r9.sCode} ${r9.sMsg || r9.msg}`);
      const after9 = await readAttached(o8);
      console.log(`  改量后=${JSON.stringify(after9)}`);
      note(
        r9.sCode === '0'
          ? after9.length
            ? 'OKX Q9 只改数量：受理，随单保护仍在'
            : 'OKX Q9 只改数量：受理，但随单保护**没了**'
          : `OKX Q9 只改数量：被拒 sCode=${r9.sCode} ${r9.sMsg}`,
      );
    }

    /**
     * Q10: **can the attached protection be removed while the order is
     * resting**?
     *
     * The docs (amend-order attachAlgoOrds) say "a TP trigger price or order
     * price of 0 = delete the TP", likewise for SL. Earlier,
     * diag-okx-cancel-attached-algo.ts concluded "attached legs cannot be
     * cancelled" — but that round used `cancel-algos` (51412) and
     * `amend-algos` with an **empty string**, neither of which is the form the
     * docs describe, and those were **post-fill** legs. This fills in the
     * resting half.
     */
    console.log('\n【Q10】在途阶段用 0 删除随单保护');
    const o10 = await place('Q10 下单（带 attach）', {
      takeProfit: { triggerPrice: px(1.3) },
      stopLoss: { triggerPrice: px(0.5) },
    });
    if (o10) {
      const before10 = await readAttached(o10);
      console.log(`  删之前=${JSON.stringify(before10)}`);
      const attachId10 = before10[0]?.attachAlgoId;
      const rTp = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o10,
        attachAlgoOrds: [
          {
            ...(attachId10 ? { attachAlgoId: attachId10 } : {}),
            newTpTriggerPx: '0',
            newTpOrdPx: '0',
          },
        ],
      });
      console.log(`  删止盈 回执 sCode=${rTp.sCode} ${rTp.sMsg || rTp.msg}`);
      const afterTp = await readAttached(o10);
      console.log(`  回读=${JSON.stringify(afterTp)}`);
      const tpGone = !afterTp.some((l) => Number(l.tp) > 0);
      const slKept10 = afterTp.some((l) => Number(l.sl) > 0);
      note(
        tpGone
          ? `OKX Q10 在途删止盈（newTpTriggerPx=0）：**可以**，止损${slKept10 ? '还在' : '也没了'}`
          : `OKX Q10 在途删止盈（newTpTriggerPx=0）：**不行**（sCode=${rTp.sCode} ${rTp.sMsg || rTp.msg}）`,
      );

      const rSl = await post('/api/v5/trade/amend-order', {
        instId,
        ordId: o10,
        attachAlgoOrds: [
          {
            ...(attachId10 ? { attachAlgoId: attachId10 } : {}),
            newSlTriggerPx: '0',
            newSlOrdPx: '0',
          },
        ],
      });
      console.log(`  再删止损 回执 sCode=${rSl.sCode} ${rSl.sMsg || rSl.msg}`);
      const afterSl = await readAttached(o10);
      console.log(`  回读=${JSON.stringify(afterSl)}`);
      note(
        afterSl.length === 0 ||
          !afterSl.some((l) => Number(l.tp) > 0 || Number(l.sl) > 0)
          ? 'OKX Q10 两条腿都删干净：**可以**（回读为空/无价）'
          : `OKX Q10 删止损：**不行**（sCode=${rSl.sCode} ${rSl.sMsg || rSl.msg}；回读 ${JSON.stringify(afterSl)}）`,
      );
    }
  } finally {
    for (const ordId of placed) {
      const r = await post('/api/v5/trade/cancel-order', { instId, ordId });
      console.log(`  清理 ordId=${ordId} sCode=${r.sCode} ${r.sMsg}`);
    }
  }
}

// ============================= Bitget =============================

async function probeBitget(accountId: string) {
  console.log(`\n=== Bitget（account=${accountId}）===`);
  const ref: InstrumentRef = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: SYMBOL,
  };
  const credentials = await credentialsOf(accountId, 'bitget');
  const client = getAdapter('bitget').createPrivateClient(credentials, {
    simulated: true,
  });
  const raw = client as unknown as {
    get: (p: string, q?: Record<string, string>) => Promise<unknown>;
    post: (p: string, body: unknown) => Promise<unknown>;
  };
  const get = (p: string, q?: Record<string, string>) =>
    raw.get.bind(raw)(p, q);
  /**
   * Does not throw on failure; returns code/msg as-is — exactly what is being
   * observed
   */
  const post = async (p: string, body: unknown) => {
    try {
      const data = await raw.post.bind(raw)(p, body);
      return { ok: true as const, data: rowsOf(data)[0] ?? {} };
    } catch (err) {
      const e = err as {
        raw?: Record<string, unknown>;
        message?: string;
        name?: string;
      };
      return {
        ok: false as const,
        code: String(e.raw?.code ?? ''),
        msg: String(e.raw?.msg ?? e.message ?? String(err)),
        /**
         * The exchange's whole envelope, which must be visible as-is when
         * troubleshooting
         */
        envelope: JSON.stringify(
          e.raw ?? { error: e.name, message: e.message },
        ),
      };
    }
  };

  const category = 'USDT-FUTURES';
  const symbol = 'BTCUSDT';
  const last = await lastPrice('bitget', ref);
  const px = (mult: number) => round(last * mult, 1);
  console.log(`  现价 ${last}`);

  const placed: string[] = [];
  const place = async (
    label: string,
    attached?: {
      takeProfit?: { triggerPrice: string };
      stopLoss?: { triggerPrice: string };
    },
  ) => {
    try {
      const o = await client.placeOrder({
        ref,
        side: 'buy',
        type: 'limit',
        quantity: QTY,
        price: px(0.7),
        marginMode: 'cross',
        clientOrderId: `diag${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
        ...(attached
          ? {
              attached: {
                ...(attached.takeProfit
                  ? {
                      takeProfit: {
                        triggerPrice: attached.takeProfit.triggerPrice,
                        source: 'mark' as const,
                        execution: 'market' as const,
                      },
                    }
                  : {}),
                ...(attached.stopLoss
                  ? {
                      stopLoss: {
                        triggerPrice: attached.stopLoss.triggerPrice,
                        source: 'mark' as const,
                        execution: 'market' as const,
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      placed.push(o.orderId);
      console.log(
        `  ${label} orderId=${o.orderId} price=${px(0.7)} qty=${QTY}`,
      );
      return o.orderId;
    } catch (err) {
      console.log(`  ❌ ${label} 下单失败：${(err as Error).message}`);
      return undefined;
    }
  };
  const readOrder = async (orderId: string) => {
    const o =
      rowsOf(
        await get('/api/v3/trade/order-info', { category, symbol, orderId }),
      )[0] ?? {};
    return {
      orderId: String(o.orderId ?? ''),
      takeProfit: String(o.takeProfit ?? o.presetStopSurplusPrice ?? ''),
      stopLoss: String(o.stopLoss ?? o.presetStopLossPrice ?? ''),
      keys: Object.keys(o).join(','),
    };
  };

  try {
    // —— Q1: add to a resting order placed without preset ——
    console.log('\n【Q1】没带预设的单，事后 modify-order 补挂');
    const o1 = await place('Q1 下单（不带预设）');
    if (o1) {
      console.log(`  下单后回读=${JSON.stringify(await readOrder(o1))}`);
      /**
       * Every shot **carries a real price change**. First-round measurement:
       * sending only preset fields with price and size unchanged, Bitget
       * returns 25571 "改单前后无变化" (no change before/after amend) — meaning
       * it judges "was anything changed" by price and size only, and preset
       * fields never enter that check. So "the shot without a price change was
       * rejected" cannot be read as "adding is not supported"; the price must
       * move first, then check whether the preset fields landed.
       */
      const attempts: Array<[string, Record<string, string>]> = [
        [
          '下单同名字段 takeProfit/stopLoss + 改价',
          {
            price: px(0.71),
            takeProfit: px(1.3),
            tpTriggerBy: 'mark',
            tpOrderType: 'market',
            stopLoss: px(0.5),
            slTriggerBy: 'mark',
            slOrderType: 'market',
          },
        ],
        [
          'v2 预设字段 newPresetStop* + 改价',
          {
            price: px(0.72),
            newPresetStopSurplusPrice: px(1.3),
            newPresetStopLossPrice: px(0.5),
          },
        ],
        [
          'presetStopSurplusPrice/presetStopLossPrice + 改价',
          {
            price: px(0.73),
            presetStopSurplusPrice: px(1.3),
            presetStopLossPrice: px(0.5),
          },
        ],
      ];
      let added = false;
      for (const [name, fields] of attempts) {
        const r = await post('/api/v3/trade/modify-order', {
          category,
          symbol,
          orderId: o1,
          ...fields,
        });
        console.log(
          `  modify（${name}）→ ${r.ok ? 'ok' : `code=${r.code} ${r.msg}`}`,
        );
        const after = await readOrder(o1);
        console.log(`  回读=${JSON.stringify(after)}`);
        if (after.orderId && after.orderId !== o1) {
          note(`Bitget modify **换了 orderId**：${o1} → ${after.orderId}`);
          placed.push(after.orderId);
        }
        if (Number(after.takeProfit) > 0 || Number(after.stopLoss) > 0) {
          note(`Bitget Q1 新增：**可以**（字段名「${name}」）`);
          added = true;
          break;
        }
      }
      if (!added) note('Bitget Q1 新增：**不行**（两组字段名都没能挂上）');
    }

    // —— Q2 / Q3: place with preset, then amend; send only one leg ——
    console.log('\n【Q2】下单即带预设，再 modify 改保护价');
    const o2 = await place('Q2 下单（带预设）', {
      takeProfit: { triggerPrice: px(1.3) },
      stopLoss: { triggerPrice: px(0.5) },
    });
    if (o2) {
      const before = await readOrder(o2);
      console.log(`  下单后回读=${JSON.stringify(before)}`);
      note(
        Number(before.takeProfit) > 0
          ? 'Bitget 下单随带预设：登记成功（order-info 回显）'
          : `Bitget 下单随带预设：**回显不到**（字段：${before.keys}）`,
      );
      // Also carries a price change; see the attempts comment in Q1 (25571
      // looks only at price and size)
      const r = await post('/api/v3/trade/modify-order', {
        category,
        symbol,
        orderId: o2,
        price: px(0.71),
        takeProfit: px(1.35),
        tpTriggerBy: 'mark',
        tpOrderType: 'market',
      });
      console.log(
        `  modify（改价 + 只送止盈）→ ${r.ok ? 'ok' : `code=${r.code} ${r.msg}`}`,
      );
      const after = await readOrder(o2);
      console.log(`  回读=${JSON.stringify(after)}`);
      if (after.orderId && after.orderId !== o2) {
        note(`Bitget modify **换了 orderId**：${o2} → ${after.orderId}`);
        placed.push(after.orderId);
      }
      note(
        `Bitget Q2 改已有：${Number(after.takeProfit) === Number(px(1.35)) ? '**可以**（止盈已变）' : `**不行**（${r.ok ? '受理了但回读没变' : `code=${r.code} ${r.msg}`}）`}`,
      );
      note(
        `Bitget Q3 单腿：只送止盈之后，止损${Number(after.stopLoss) > 0 ? '**还在**' : '**没了**（送什么剩什么，等于整组替换）'}`,
      );

      /**
       * Q4: can only the protection price be changed **without touching the
       * order price**?
       *
       * This is the only open question on the whole path: both questions
       * above passed only by "also changing the price", whereas in the
       * product a user clicking "改止盈止损" (amend TP/SL) does not want their
       * order price touched. Send back the same price unchanged plus a new
       * protection price and see whether Bitget accepts — if not, changing
       * only the protection cannot be done via modify-order on Bitget.
       */
      console.log('\n【Q4】不动委托价，只改保护价（原样回送 price）');
      const r4 = await post('/api/v3/trade/modify-order', {
        category,
        symbol,
        orderId: o2,
        // Same as the price set in the previous step = price unchanged
        price: px(0.71),
        takeProfit: px(1.4),
        tpTriggerBy: 'mark',
        tpOrderType: 'market',
      });
      console.log(`  → ${r4.ok ? 'ok' : `code=${r4.code} ${r4.msg}`}`);
      const after4 = await readOrder(o2);
      console.log(`  回读=${JSON.stringify(after4)}`);
      note(
        Number(after4.takeProfit) === Number(px(1.4))
          ? 'Bitget Q4 不动委托价只改保护：**可以**'
          : `Bitget Q4 不动委托价只改保护：**不行**（${r4.ok ? '受理了但回读没变' : `code=${r4.code}`}）——只改保护必须连带改价/改量`,
      );
    }

    /**
     * Q6: several request forms for "protection only" (trying each per the v3
     * modify-order docs).
     *
     * The docs state explicitly that modify-order accepts the
     * takeProfit/stopLoss/tpTriggerBy/... group, and "omitted or empty = no
     * change, 0 = cancel TP/SL" — so "also change the price" should not be
     * the only path. The Q4 shot (same price sent back + new takeProfit) was
     * rejected with 25571, possibly because the request was incomplete (no
     * qty) rather than "not supported"; it only counts once each form has been
     * tried.
     */
    console.log('\n【Q6】只改保护的几种写法');
    const o6 = await place('Q6 下单（带预设）', {
      takeProfit: { triggerPrice: px(1.3) },
      stopLoss: { triggerPrice: px(0.5) },
    });
    if (o6) {
      const base6 = await readOrder(o6);
      console.log(
        `  下单后回读=${JSON.stringify({ tp: base6.takeProfit, sl: base6.stopLoss })}`,
      );
      const variants: Array<[string, Record<string, string>]> = [
        ['只送 takeProfit（价与量都不送）', { takeProfit: px(1.36) }],
        [
          '原样回送 price + qty，再送新 takeProfit',
          { price: px(0.7), qty: QTY, takeProfit: px(1.37) },
        ],
        [
          '原样回送 qty（不送 price）+ 新 takeProfit',
          { qty: QTY, takeProfit: px(1.38) },
        ],
        ['takeProfit=0（文档说 0 = 撤销止盈）', { takeProfit: '0' }],
      ];
      for (const [name, fields] of variants) {
        const payload = { category, symbol, orderId: o6, ...fields };
        console.log(`\n  ▸ ${name}`);
        console.log(
          `    请求 POST /api/v3/trade/modify-order ${JSON.stringify(payload)}`,
        );
        const r = await post('/api/v3/trade/modify-order', payload);
        const after = await readOrder(o6);
        console.log(
          `    响应 ${r.ok ? `ok ${JSON.stringify(r.data)}` : r.envelope}`,
        );
        console.log(
          `    回读 tp=${after.takeProfit} sl=${after.stopLoss}（改之前 tp=${base6.takeProfit} sl=${base6.stopLoss}）`,
        );
        const changed =
          after.takeProfit !== base6.takeProfit ||
          after.stopLoss !== base6.stopLoss;
        if (changed) {
          note(
            `Bitget 只改保护：**可以**（写法「${name}」，回读 tp=${after.takeProfit}）`,
          );
          break;
        }
      }
    }

    /**
     * Q7: besides tpsl, strategy orders include oco / trailing_stop — do they
     * also reject "no position yet"? (The docs describe all of these as
     * "protecting an existing position", but a description is not a
     * validation; it only counts after one shot each.)
     */
    console.log('\n【Q7】没有仓位时，oco / trailing_stop 策略单收不收');
    for (const [name, body] of [
      [
        'oco',
        {
          type: 'oco',
          posSide: 'long',
          qty: QTY,
          marginMode: 'crossed',
          takeProfit: px(1.3),
          tpTriggerBy: 'mark',
          tpOrderType: 'market',
          stopLoss: px(0.5),
          slTriggerBy: 'mark',
          slOrderType: 'market',
        },
      ],
      [
        'trailing_stop',
        {
          type: 'trailing_stop',
          posSide: 'long',
          qty: QTY,
          marginMode: 'crossed',
          triggerPrice: px(1.2),
          triggerBy: 'mark',
          callbackRatio: '1',
        },
      ],
    ] as Array<[string, Record<string, string>]>) {
      const r = await post('/api/v3/trade/place-strategy-order', {
        category,
        symbol,
        clientOid: `diag${Date.now().toString(36)}${name.slice(0, 4)}`,
        ...body,
      });
      console.log(
        `  ${name} → ${r.ok ? `ok orderId=${r.data.orderId}` : `code=${r.code} ${r.msg}`}`,
      );
      /**
       * These two shots got **parameter-class** reject reasons (40020
       * category / 40034 missing param), not 31008 "无持仓" (no position) — so
       * they can only be recorded as "undetermined". Calling a malformed
       * request "not supported" is exactly how the two Bitget plan-order
       * limits were once written wrong.
       */
      note(
        r.ok
          ? `Bitget Q7 空仓位挂 ${name}：**可以**`
          : `Bitget Q7 空仓位挂 ${name}：**未判定**（code=${r.code} ${r.msg}——参数类拒因，报文没凑对，不是「无持仓」）`,
      );
      if (r.ok && r.data.orderId) {
        await post('/api/v3/trade/cancel-strategy-order', {
          category,
          symbol,
          orderId: r.data.orderId,
        });
      }
    }

    /**
     * Q5: **leave this order alone** and place a standalone tpsl strategy
     * order directly for "the future position".
     *
     * This is the only Bitget route left once Q4 fails: if it can be placed
     * with no position, then "change only the protection, not the order
     * price" can be carried by this kind of order on Bitget; if rejected,
     * Bitget has only "also change the price" and "cancel and replace", both
     * of which must be made clear in the UI.
     */
    console.log('\n【Q5】没有仓位时，能不能直接挂一张 tpsl 策略单');
    const r5 = await post('/api/v3/trade/place-strategy-order', {
      category,
      symbol,
      type: 'tpsl',
      posSide: 'long',
      qty: QTY,
      marginMode: 'crossed',
      takeProfit: px(1.3),
      tpTriggerBy: 'mark',
      tpOrderType: 'market',
      stopLoss: px(0.5),
      slTriggerBy: 'mark',
      slOrderType: 'market',
      clientOid: `diag${Date.now().toString(36)}tpsl`,
    });
    console.log(
      `  → ${r5.ok ? `ok orderId=${r5.data.orderId}` : `code=${r5.code} ${r5.msg}`}`,
    );
    note(
      r5.ok
        ? 'Bitget Q5 空仓位挂 tpsl 策略单：**可以**（这是「不动委托价」的替代路子）'
        : `Bitget Q5 空仓位挂 tpsl 策略单：**不行**（code=${r5.code} ${r5.msg}）`,
    );
    if (r5.ok && r5.data.orderId) {
      const c = await post('/api/v3/trade/cancel-strategy-order', {
        category,
        symbol,
        orderId: r5.data.orderId,
      });
      console.log(
        `  清理 tpsl 策略单 ${c.ok ? 'ok' : `code=${c.code} ${c.msg}`}`,
      );
    }
  } finally {
    for (const orderId of placed) {
      const r = await post('/api/v3/trade/cancel-order', {
        category,
        symbol,
        orderId,
      });
      console.log(
        `  清理 orderId=${orderId} ${r.ok ? 'ok' : `code=${r.code} ${r.msg}`}`,
      );
    }
  }
}

// ============================== main ==============================

const okxAccount = argOf('okx');
const bitgetAccount = argOf('bitget');
if (!okxAccount && !bitgetAccount) {
  console.error('至少要指认一个账户行：--okx=<id> / --bitget=<id>');
  process.exit(1);
}
if (okxAccount) {
  await probeOkx(okxAccount).catch((e) => console.error('OKX 中断：', e));
}
if (bitgetAccount) {
  await probeBitget(bitgetAccount).catch((e) =>
    console.error('Bitget 中断：', e),
  );
}

console.log('\n=== 结论 ===');
for (const f of findings) console.log(`• ${f}`);
process.exit(0);
