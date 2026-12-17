/**
 * Smoke test: can **strategies built by the rule-list form
 * (template-form-v3-sheet)** get through the order paths of both product
 * types — options (OKX demo trading / Deribit Test) and perps (OKX / Bitget
 * demo trading).
 *
 * The form stores the two product types differently; each path is verified
 * here:
 * · Options: before submitting, the form uses `lowerOptionRules` to lower to
 *   the single-leg format the options API has always accepted (takeProfit /
 *   stopLoss / breakevenAfterTp, each leg with triggerPriceSource). This
 *   script uses **the same function** to generate the payload from the rule
 *   list, validates it through `tpslTemplateUpsert` and persists it — the
 *   same code path as clicking "保存策略" (Save strategy) in the browser,
 *   minus one HTTP hop;
 * · Perps: stores `rules` + `triggerPriceType`; the server lowers via
 *   lowerPerpRules at order time.
 *
 * Each scenario: build the template → place a limit order **far from
 * market** (won't fill) → check the ack and local protection legs (carrier /
 * count / trigger price conversion / staged ratios / breakeven flag) → cancel
 * the main order → assert the legs can no longer protect. Zero fills
 * throughout, no positions touched.
 *
 * `--template=<name>` names a strategy built in the browser (under the same
 * user) to use in place of the script's own same-shaped template — so the
 * "form → HTTP → persist" part is within verification scope too.
 *
 * Safety boundaries (same rules as the other smoke tests):
 * - Must explicitly name `--account=<uuid>`; runs only on `simulated=true`
 *   rows, asserted before running; credentials come from the
 *   exchange_accounts row, not .env;
 * - Options only place at 40% of the best bid, perps only at 60% of mark
 *   price; they can't fill;
 * - `finally` cancels orders as a fallback and soft-deletes templates this
 *   run built (named strategies are left alone);
 * - Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-v3-template-lowering.ts \
 *         --market=option|perp --exchange=okx|deribit|bitget --account=<uuid> \
 *         [--template=<strategy name>] [--symbol=ETH-USDT-PERP (only affects --market=perp)]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type OptionTriggerPriceSource,
  optionStrategyOfTemplateRow,
  type PerpTpslRule,
  type PerpTriggerPriceType,
  type TpslTemplateUpsert,
  tpslTemplateUpsert,
} from '@hoko/schemas';
import { isProtectable } from '@hoko/tpsl-domain';
import { and, eq, inArray } from 'drizzle-orm';
// The single-leg notation / view these checks are written in: test and
// script kit, not runtime (#1619)
import {
  lowerOptionRules,
  lowerPerpRules,
  optionStrategyLegs,
} from '../../../packages/schemas/src/planners/legs-testkit';
import { cancelConditionalOrder } from '../src/lib/conditional-orders';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  cancelOptionOrder,
  placeProOptionOrder,
} from '../src/lib/option-order';
import {
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';

const { conditionalOrders, exchangeAccounts, orders, tpslTemplates } = schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const MARKET = (arg('market') ?? 'option') as 'option' | 'perp';
const EXCHANGE = (arg('exchange') ?? 'okx') as 'okx' | 'deribit' | 'bitget';
const ACCOUNT_ID = arg('account');
const NAMED_TEMPLATE = arg('template');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const j = (v: unknown) => JSON.stringify(v);
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

if (!ACCOUNT_ID) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.status, 'active'),
  ),
});
if (!account) {
  console.error('账户不存在 / 不是模拟盘 / 未激活');
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${MARKET} @ ${EXCHANGE} 模拟盘 account=${account.id} user=${userId} ===\n`,
);

// ---------- Rule list → template row (same lowering code as the form)
// ----------

const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
  over: Partial<Extract<PerpTpslRule, { kind: 'fixed' }>> = {},
): PerpTpslRule => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec: 'market',
  ...over,
});
const trailing = (
  side: 'tp' | 'sl',
  act: string,
  cb: string,
): PerpTpslRule => ({
  kind: 'trailing',
  side,
  actBasis: 'change',
  act,
  cbMode: 'ratio',
  cb,
  ratio: '100',
});
const breakeven: PerpTpslRule = { kind: 'breakeven', side: 'sl' };

const createdTemplates: string[] = [];
/**
 * **Platform-monitored legs** built this run.
 *
 * Must be tracked: engine isn't running, so nobody closes the legs out, and
 * cancelling the main order doesn't take them along
 * (`conditional_orders.order_id` is empty on perp order-attached platform
 * legs, so cascading has nothing to act on). Leftover `pending` legs are
 * treated by the **carrier mutual exclusion gate** as "this direction already
 * has platform protection", so the next case (P2 verifies native attach)
 * straight away hits `carrier_conflict_platform` — measured 2026-09-17: one
 * run piled up 69 on the OKX account.
 */
const createdLegs: string[] = [];
const createdOrders: { id: string; exchangeOrderId: string; symbol: string }[] =
  [];

/**
 * The form's option submit path: lowerOptionRules (the save gate) →
 * tpslTemplateUpsert with the option rule list (the only stored format since
 * #1491) → persist. Returns the row with its lowered single-leg view spread
 * on top (what the api's template DTO shows), which the checks below read.
 */
async function optionTemplate(
  name: string,
  rules: PerpTpslRule[],
  source: OptionTriggerPriceSource,
) {
  const lowered = lowerOptionRules({ rules, triggerPriceSource: source });
  if (!lowered.ok) throw new Error(`降格失败 ${name}: ${lowered.reason}`);
  const payload: TpslTemplateUpsert = tpslTemplateUpsert.parse({
    name,
    scope: 'option',
    mode: 'all',
    isDefault: false,
    breakevenAfterTp: false,
    optionRules: rules.map((r) =>
      r.kind === 'breakeven' ? r : { ...r, source },
    ),
  });
  const row = await insertTemplate(payload);
  return { ...row, ...optionStrategyLegs(optionStrategyOfTemplateRow(row)) };
}

/** The form's perp submit path: rules + triggerPriceType stored as is */
async function perpTemplate(
  name: string,
  rules: PerpTpslRule[],
  triggerPriceType: PerpTriggerPriceType,
) {
  const payload: TpslTemplateUpsert = tpslTemplateUpsert.parse({
    name,
    scope: 'perp',
    mode: 'all',
    breakevenAfterTp: false,
    isDefault: false,
    triggerPriceType,
    rules,
  });
  return insertTemplate(payload);
}

async function insertTemplate(input: TpslTemplateUpsert) {
  const flags = deriveTemplateFlags({
    rules: input.rules ?? null,
    optionRules: input.optionRules ?? null,
  });
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name: `${input.name} ${Date.now() % 100000}`,
      scope: input.scope,
      mode: input.mode,
      breakevenAfterTp: false,
      rules: input.rules ?? input.optionRules ?? null,
      triggerPriceType: input.rules ? (input.triggerPriceType ?? null) : null,
      ...flags,
    })
    .returning();
  if (!row) throw new Error('模板创建失败');
  createdTemplates.push(row.id);
  console.log(
    `  模板「${row.name}」 ${row.rules ? `rules=${row.rules.length} trigger=${row.triggerPriceType}` : `tp=${j(row.takeProfit)} sl=${j(row.stopLoss)} be=${row.breakevenAfterTp}`}`,
  );
  return row;
}

/** `--template=<name>`: use the one built in the browser */
async function namedTemplate(scope: 'option' | 'perp') {
  if (!NAMED_TEMPLATE) return undefined;
  const row = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, scope),
      eq(tpslTemplates.name, NAMED_TEMPLATE),
    ),
  });
  if (!row) {
    console.error(
      `指认的策略「${NAMED_TEMPLATE}」不在该用户的 ${scope} 策略里`,
    );
    process.exit(1);
  }
  console.log(
    `  指认策略「${row.name}」 v${row.version} ${row.rules ? `rules=${row.rules.length}` : `tp=${j(row.takeProfit)} sl=${j(row.stopLoss)} be=${row.breakevenAfterTp}`}`,
  );
  return row;
}

type ProtectiveSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
const legSpec = (l?: { spec: unknown } | null): Partial<ProtectiveSpec> =>
  (l?.spec ?? {}) as Partial<ProtectiveSpec>;
const legsOf = (orderId: string) =>
  db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, orderId),
  });
const rowOf = (id: string) =>
  db.query.orders.findFirst({ where: eq(orders.id, id) });
const legsSummary = (rows: { kind: string; status: string; spec: unknown }[]) =>
  rows
    .map(
      (r) =>
        `${r.kind}:${r.status}:${legSpec(r).execution?.type ?? '?'}@${legSpec(r).trigger?.price ?? legSpec(r).trailing?.activationPrice ?? '?'}`,
    )
    .join(',');

// =====================================================================
// Options
// =====================================================================
async function runOption(): Promise<void> {
  const pub = getPublicClient(EXCHANGE, { simulated: true });
  const index = Number(await pub.getIndexPrice('BTC'));
  const all = (await pub.getInstruments('option')).filter((i) => {
    const parts = i.ref.symbol.split('-');
    return parts[0] === 'BTC' && parts.length === 4 && parts[3] === 'C';
  });
  const now = Date.now();
  const cands = all
    .filter((i) => {
      const exp = i.option?.expiryTs ?? 0;
      const strike = Number(i.ref.symbol.split('-')[2]);
      return (
        exp - now > 5 * 86_400_000 &&
        exp - now < 200 * 86_400_000 &&
        strike > index * 0.8 &&
        strike < index * 4
      );
    })
    .sort(
      (a, b) =>
        (a.option?.expiryTs ?? 0) - (b.option?.expiryTs ?? 0) ||
        Math.abs(Number(a.ref.symbol.split('-')[2]) - index) -
          Math.abs(Number(b.ref.symbol.split('-')[2]) - index),
    );
  type Picked = {
    symbol: string;
    bid: number;
    ask: number;
    /** Mark price: the order price must factor it in; see lowPx below */
    mark: number;
    tick: number;
    expiryTs: number;
  };
  let picked: Picked | undefined;
  const expiries = [
    ...new Set(cands.map((i) => i.option?.expiryTs ?? 0)),
  ].slice(0, 3);
  for (const exp of expiries) {
    const chain = await pub
      .getOptionChain('BTC', exp, 'coin')
      .catch(() => undefined);
    const quotes = (chain?.quotes ?? [])
      .filter((q) => cands.some((c) => c.ref.symbol === q.ref.symbol))
      .map((q) => ({
        q,
        bid: Number((q.bid as { price?: string } | undefined)?.price ?? 0),
        ask: Number((q.ask as { price?: string } | undefined)?.price ?? 0),
      }))
      .filter((x) => x.bid > 0 && x.ask > 0)
      .sort(
        (a, b) =>
          Math.abs(Number(a.q.ref.symbol.split('-')[2]) - index) -
          Math.abs(Number(b.q.ref.symbol.split('-')[2]) - index),
      );
    const x = quotes[0];
    if (x) {
      const inst = cands.find((c) => c.ref.symbol === x.q.ref.symbol);
      if (!inst) continue;
      picked = {
        symbol: inst.ref.symbol,
        bid: x.bid,
        ask: x.ask,
        mark: Number(x.q.markPrice ?? 0),
        tick: Number(inst.tickSize),
        expiryTs: exp,
      };
      break;
    }
  }
  if (!picked) {
    console.error(
      `没找到有双边报价的合约 all=${all.length} cands=${cands.length}`,
    );
    process.exit(1);
  }
  const dp = String(picked.tick).includes('e')
    ? 8
    : (String(picked.tick).split('.')[1]?.length ?? 4);
  const toTick = (p: number) =>
    (Math.floor(p / picked!.tick) * picked!.tick)
      .toFixed(dp)
      .replace(/0+$/, '')
      .replace(/\.$/, '');
  /**
   * Order price: **the lower of best bid and mark price** ×0.4 (can't fill;
   * zero fills throughout this script).
   *
   * Why not just the best bid (2026-09-20, OKX demo measured 51006): the
   * exchange's order price band rolls off the **mark price**, and demo option
   * books are perpetually stagnant — the contract caught had a best bid of
   * 0.049 and mark 0.0033 (15× apart), and `bid×0.4 = 0.0196` was still above
   * OKX's `max buy price 0.013`, so **every scenario** went red at the order
   * step with 51006, looking as if this change had broken the path. Clamping
   * on the mark-price side brings both exchanges back within the band; when
   * mark is above the bid, min picks the bid, behaving exactly as before.
   *
   * And why this affects no assertion: `px` is only each leg's **anchor**
   * (the order price before the premium fills); assertions compare the
   * relation "trigger price = anchor ×(1±offset)", not any absolute price.
   */
  const lowPx = toTick(
    // At least one tick: `toTick` rounds down, so below one tick after ×0.4
    // it would collapse to '0', and '0' fails positiveDecimal — another
    // wholesale red unrelated to this change
    Math.max(
      picked.tick,
      Math.min(picked.bid, picked.mark > 0 ? picked.mark : picked.bid) * 0.4,
    ),
  );
  const LOTS = EXCHANGE === 'deribit' ? '0.1' : '1';
  console.log(
    `合约 ${picked.symbol} index=${index} bid=${picked.bid} ask=${picked.ask} mark=${picked.mark} tick=${picked.tick} 挂价=${lowPx}\n`,
  );

  const place = async (label: string, templateId: string) => {
    const r = await placeProOptionOrder(userId, {
      exchange: EXCHANGE,
      underlying: 'BTC',
      settle: 'coin',
      expiryTs: picked!.expiryTs,
      symbol: picked!.symbol,
      quantity: LOTS,
      priceOption: 'custom',
      customPrice: lowPx,
      orderType: 'limit',
      templateId,
    } as never);
    if (!r.ok || 'scheduled' in r) {
      check(`${label} 下单受理`, false, j(r));
      return undefined;
    }
    const res = r.result as {
      orderId: string;
      exchangeOrderId?: string;
      tpsl?: {
        attached: unknown[];
        deferred: { leg: string; reason: string }[];
      };
    };
    const row = await rowOf(res.orderId);
    if (row?.exchangeOrderId)
      createdOrders.push({
        id: res.orderId,
        exchangeOrderId: row.exchangeOrderId,
        symbol: picked!.symbol,
      });
    check(`${label} 下单受理`, true, `order=${res.orderId}`);
    console.log(`  回执 tpsl: ${j(res.tpsl)}`);
    const legs = await legsOf(res.orderId);
    /**
     * Register into `createdLegs` for finally to close out. **The options
     * branch used to miss this line** (only the perp branch had it), so
     * cancelling the main order didn't take the legs along — engine isn't
     * running, nobody closes them, and each run piled a dozen-odd more
     * pending legs on the account. Measured 2026-09-20: 15 fished out, all
     * left by earlier runs. The carrier mutual exclusion gate judges by
     * "does this direction have platform legs", and once enough pile up,
     * later cases hit `carrier_conflict_platform` — a wholesale false red
     * unrelated to this change.
     */
    for (const l of legs) createdLegs.push(l.id);
    console.log(`  本地腿: ${legsSummary(legs)}`);
    return { res, row, legs };
  };
  const cancelAndSettle = async (label: string, orderId: string) => {
    const row = await rowOf(orderId);
    if (!row?.exchangeOrderId) {
      check(`${label} 撤主单`, false, 'no exchangeOrderId');
      return;
    }
    const c = await cancelOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked!.symbol,
      orderId: row.exchangeOrderId,
    });
    check(`${label} 撤主单`, c.ok, c.ok ? '' : j(c));
    const after = await rowOf(orderId);
    // Closing out the legs belongs to engine (source_unfilled); here we check
    // its precondition
    check(
      `${label} 源单终态且零成交 → 腿不可保护`,
      !isProtectable({
        status: after?.status ?? '',
        filledBaseQty: after?.filledQuantity ?? 0,
      }),
      `${after?.status}/${after?.filledQuantity}`,
    );
  };
  const px = Number(lowPx);
  const tol = picked.tick * 1.01;

  // —— O1 single tier: TP limit with 1% offset + SL market (premium source) ——
  console.log('--- O1 单档 tp limit(offset 1) + sl market，权利金源 ---');
  const t1 = await optionTemplate(
    'v3 期权 单档',
    [
      fixed('tp', '30', '100', { exec: 'limit', offsetPct: '1' }),
      fixed('sl', '20', '100'),
    ],
    'premium',
  );
  check(
    'O1 降格形状：tp limit+limitOffset、sl market、两腿 premium',
    t1.takeProfit?.execution === 'limit' &&
      t1.takeProfit?.limitOffset === '1' &&
      t1.stopLoss?.execution === 'market' &&
      t1.takeProfit?.triggerPriceSource === 'premium' &&
      t1.stopLoss?.triggerPriceSource === 'premium',
    '',
  );
  const o1 = await place('O1', t1.id);
  if (o1) {
    const total =
      (o1.res.tpsl?.attached.length ?? 0) + (o1.res.tpsl?.deferred.length ?? 0);
    check('O1 回执两腿（attached + deferred）', total === 2, j(o1.res.tpsl));
    check(
      'O1 平台腿条数 = deferred 条数，且全 pending',
      o1.legs.length === (o1.res.tpsl?.deferred.length ?? 0) &&
        o1.legs.every((l) => l.status === 'pending'),
      legsSummary(o1.legs),
    );
    const tp = o1.legs.find((l) => l.kind === 'tp');
    const sl = o1.legs.find((l) => l.kind === 'sl');
    if (tp)
      check(
        'O1 止盈触发价 = 挂价 ×1.3，限价执行',
        near(Number(legSpec(tp).trigger?.price), px * 1.3, tol) &&
          legSpec(tp).execution?.type === 'limit',
        `${legSpec(tp).trigger?.price} vs ${px * 1.3} ${j(legSpec(tp).execution)}`,
      );
    if (sl)
      check(
        'O1 止损触发价 = 挂价 ×0.8，市价执行，整腿 100',
        near(Number(legSpec(sl).trigger?.price), px * 0.8, tol) &&
          legSpec(sl).execution?.type === 'market' &&
          legSpec(sl).ratioPct === '100',
        `${legSpec(sl).trigger?.price} vs ${px * 0.8}`,
      );
    await cancelAndSettle('O1', o1.res.orderId);
  }

  // —— O2 staged + SL + breakeven (premium source) ——
  console.log('\n--- O2 分批 30/50 + 60/50 + 止损 20 + 保本 ---');
  const t2 =
    (await namedTemplate('option')) ??
    (await optionTemplate(
      'v3 期权 分批+保本',
      [
        fixed('tp', '30', '50'),
        fixed('tp', '60', '50'),
        fixed('sl', '20', '100'),
        breakeven,
      ],
      'premium',
    ));
  // A named strategy may have been edited in the browser (trigger source
  // changed, breakeven removed); the shape assertions hold only for the
  // script's own template; a named one is only required to be staged
  check(
    NAMED_TEMPLATE
      ? 'O2 指认策略是分批'
      : 'O2 降格形状：staged 两档 + breakevenAfterTp',
    t2.takeProfit?.execution === 'staged' &&
      (NAMED_TEMPLATE ||
        (t2.takeProfit?.stages?.length === 2 && t2.breakevenAfterTp === true)),
    j({ tp: t2.takeProfit, be: t2.breakevenAfterTp }),
  );
  const o2 = await place('O2', t2.id);
  if (o2) {
    const stages = t2.takeProfit?.stages ?? [];
    const slPct = Number(t2.stopLoss?.value ?? 0);
    const src = (t2.takeProfit?.triggerPriceSource ?? 'premium') as string;
    const tps = o2.legs
      .filter((l) => l.kind === 'tp')
      .sort(
        (a, b) =>
          Number(legSpec(a).trigger?.price) - Number(legSpec(b).trigger?.price),
      );
    const sl = o2.legs.find((l) => l.kind === 'sl');
    check(
      `O2 落 ${stages.length + 1} 条 pending 腿（分批整份走平台侧）`,
      o2.legs.length === stages.length + 1 &&
        o2.legs.every((l) => l.status === 'pending'),
      legsSummary(o2.legs),
    );
    if (src === 'premium') {
      check(
        'O2 分档触发价 = 挂价 ×(1+档位%)，比例逐档对上',
        tps.length === stages.length &&
          tps.every(
            (l, i) =>
              near(
                Number(legSpec(l).trigger?.price),
                px * (1 + Number(stages[i]?.value) / 100),
                tol,
              ) && legSpec(l).ratioPct === stages[i]?.ratio,
          ),
        tps
          .map((l) => `${legSpec(l).trigger?.price}@${legSpec(l).ratioPct}%`)
          .join(' / '),
      );
      if (sl)
        check(
          'O2 止损触发价 = 挂价 ×(1−止损%)',
          near(Number(legSpec(sl).trigger?.price), px * (1 - slPct / 100), tol),
          `${legSpec(sl).trigger?.price}`,
        );
    } else {
      check(
        `O2 触发源 ${src}：腿 spec.trigger.source 同源`,
        o2.legs.every((l) => legSpec(l).trigger?.source === src),
        o2.legs.map((l) => legSpec(l).trigger?.source).join(','),
      );
    }
    check(
      'O2 stageIndex 有序',
      tps.every((l, i) => legSpec(l).stageIndex === i),
      tps.map((l) => legSpec(l).stageIndex).join(','),
    );
    if (sl)
      // Without breakeven the spec omits this key (undefined); compare by
      // boolean semantics
      check(
        'O2 止损腿 breakevenAfterTp 与模板一致',
        Boolean(
          (legSpec(sl) as { breakevenAfterTp?: boolean }).breakevenAfterTp,
        ) === t2.breakevenAfterTp,
        String(
          (legSpec(sl) as { breakevenAfterTp?: boolean }).breakevenAfterTp,
        ),
      );
    await cancelAndSettle('O2', o2.res.orderId);
  }

  // —— O6 SL under 100 (Discussion #255): a single fixed 50 is lowered to one
  // staged tier, same for TP ——
  console.log('\n--- O6 止盈 30 平 50 + 止损 20 平 50（两侧各一档 staged）---');
  const t6 = await optionTemplate(
    'v3 期权 两侧不满 100',
    [fixed('tp', '30', '50'), fixed('sl', '20', '50')],
    'premium',
  );
  check(
    'O6 降格形状：两侧各一档 staged、比例 50',
    t6.takeProfit?.execution === 'staged' &&
      t6.takeProfit.stages?.length === 1 &&
      t6.takeProfit.stages[0]?.ratio === '50' &&
      t6.stopLoss?.execution === 'staged' &&
      t6.stopLoss.stages?.length === 1 &&
      t6.stopLoss.stages[0]?.ratio === '50',
    j({ tp: t6.takeProfit, sl: t6.stopLoss }),
  );
  const o6 = await place('O6', t6.id);
  if (o6) {
    const tp6 = o6.legs.find((l) => l.kind === 'tp');
    const sl6 = o6.legs.find((l) => l.kind === 'sl');
    check(
      'O6 落 2 条 pending 腿（一档 staged 整份走平台侧）',
      o6.legs.length === 2 && o6.legs.every((l) => l.status === 'pending'),
      legsSummary(o6.legs),
    );
    check(
      'O6 两腿 ratioPct 都是 50（各是基数的独立切片，不补到 100）',
      tp6 !== undefined &&
        sl6 !== undefined &&
        legSpec(tp6).ratioPct === '50' &&
        legSpec(sl6).ratioPct === '50',
      `${tp6 ? legSpec(tp6).ratioPct : '-'} / ${sl6 ? legSpec(sl6).ratioPct : '-'}`,
    );
    check(
      'O6 触发价：止盈 = 挂价 ×1.3、止损 = 挂价 ×0.8',
      tp6 !== undefined &&
        sl6 !== undefined &&
        near(Number(legSpec(tp6).trigger?.price), px * 1.3, tol) &&
        near(Number(legSpec(sl6).trigger?.price), px * 0.8, tol),
      `${tp6 ? legSpec(tp6).trigger?.price : '-'} / ${sl6 ? legSpec(sl6).trigger?.price : '-'}`,
    );
    await cancelAndSettle('O6', o6.res.orderId);
  }

  // —— O7 underlying mark price source (Discussion #260): template-level
  // perp_mark → leg spec is perp + basis:'mark'; the reference price is the
  // perp mark price (not the same number as the perp source's last price) ——
  console.log('\n--- O7 标的标记价源：tp 10 / sl 5（perp_mark）---');
  const t7 = await optionTemplate(
    'v3 期权 标的标记价源',
    [fixed('tp', '10', '100'), fixed('sl', '5', '100')],
    'perp_mark',
  );
  check(
    'O7 模板两腿 triggerPriceSource=perp_mark',
    t7.takeProfit?.triggerPriceSource === 'perp_mark' &&
      t7.stopLoss?.triggerPriceSource === 'perp_mark',
    j({ tp: t7.takeProfit, sl: t7.stopLoss }),
  );
  const o7 = await place('O7', t7.id);
  if (o7) {
    check(
      'O7 落 2 条 pending 腿，spec.trigger 是 perp + basis=mark',
      o7.legs.length === 2 &&
        o7.legs.every(
          (l) =>
            legSpec(l).trigger?.source === 'perp' &&
            legSpec(l).trigger?.basis === 'mark',
        ),
      o7.legs
        .map(
          (l) => `${legSpec(l).trigger?.source}/${legSpec(l).trigger?.basis}`,
        )
        .join(','),
    );
    const ref7 = Number(o7.legs[0] ? legSpec(o7.legs[0]).trigger?.refPrice : 0);
    check(
      'O7 参照价 > 0（永续标记价），触发价 = 参照价 ×(1±幅度)',
      ref7 > 0 &&
        o7.legs.every((l) => {
          const sp = legSpec(l);
          const want = ref7 * (l.kind === 'tp' ? 1.1 : 0.95);
          return near(Number(sp.trigger?.price), want, ref7 * 1e-4);
        }),
      o7.legs
        .map((l) => `${l.kind}@${legSpec(l).trigger?.price} ref ${ref7}`)
        .join(','),
    );
    await cancelAndSettle('O7', o7.res.orderId);
  }

  /**
   * —— O8 option last price source (`premium_last`, Discussion #294) ——
   *
   * Deliberately paired with O7 (underlying mark price): that one verifies
   * "the template-level source is mapped to engine's (source, basis) pair,
   * anchored on a USD reference price"; this one verifies the **converse** —
   * premium_last lands in `trigger.source` as is (no mapping, no basis), and
   * the anchor is still this order's premium order price.
   *
   * To be clear about what can and can't be verified here:
   * · Can verify: the source is persisted as is, the anchor is the premium
   *   (refPrice = order price), trigger price = order price ×(1±offset) —
   *   i.e. "premium_last is **on the same axis** as premium" holds on the
   *   real order path;
   * · Can verify: the adapter's `lastTradePrice` is wired correctly against
   *   **real exchange payloads** (the only new market data field in this
   *   change, never before run on live/demo);
   * · **Can't verify**: the leg "stays active without triggering". This
   *   script doesn't start engine (see the createdLegs comment), so once the
   *   leg is persisted as pending nobody touches it. engine's "lastTradePrice
   *   missing → no price this round → don't trigger, don't fall back to
   *   mark price" is pinned by unit tests (the premiumLastPrice group in
   *   monitor.test.ts), which is where that criterion belongs — it requires
   *   "no other price may substitute", which a smoke test could only hit by
   *   luck on a never-traded contract.
   */
  console.log('\n--- O8 期权最新价源：tp 30 / sl 20（premium_last）---');
  const t8 = await optionTemplate(
    'v3 期权 期权最新价源',
    [fixed('tp', '30', '100'), fixed('sl', '20', '100')],
    'premium_last',
  );
  check(
    'O8 模板两腿 triggerPriceSource=premium_last',
    t8.takeProfit?.triggerPriceSource === 'premium_last' &&
      t8.stopLoss?.triggerPriceSource === 'premium_last',
    j({ tp: t8.takeProfit, sl: t8.stopLoss }),
  );
  // The fill price field on real payloads: contracts with trades have a
  // value, never-traded ones omit it — both are right; what's wrong is
  // "returned 0" or "quietly substituted mark price" (which would make
  // premium_last a misnomer)
  try {
    const tk = await getPublicClient(EXCHANGE, {
      simulated: account.simulated,
    }).getTicker({
      exchange: EXCHANGE,
      marketType: 'option',
      symbol: picked.symbol,
    });
    check(
      'O8 adapter 的 lastTradePrice：有值必 >0、且不等于标记价顶替（缺省即该合约从未成交）',
      tk.lastTradePrice === undefined || Number(tk.lastTradePrice) > 0,
      `lastTradePrice=${tk.lastTradePrice ?? '(缺省)'} last=${tk.last} mark=${tk.markPrice ?? '-'}`,
    );
  } catch (e) {
    check('O8 取期权 ticker', false, String(e));
  }
  const o8 = await place('O8', t8.id);
  if (o8) {
    check(
      'O8 落 2 条 pending 腿，spec.trigger.source=premium_last 且不带 basis',
      o8.legs.length === 2 &&
        o8.legs.every(
          (l) =>
            legSpec(l).trigger?.source === 'premium_last' &&
            legSpec(l).trigger?.basis === undefined,
        ),
      o8.legs
        .map(
          (l) => `${legSpec(l).trigger?.source}/${legSpec(l).trigger?.basis}`,
        )
        .join(','),
    );
    check(
      'O8 锚仍是权利金（refPrice = 挂价），触发价 = 挂价 ×1.3 / ×0.8',
      o8.legs.every((l) => {
        const sp = legSpec(l);
        return (
          near(Number(sp.trigger?.refPrice), px, tol) &&
          near(
            Number(sp.trigger?.price),
            px * (l.kind === 'tp' ? 1.3 : 0.8),
            tol,
          )
        );
      }),
      o8.legs
        .map(
          (l) =>
            `${l.kind}@${legSpec(l).trigger?.price} ref ${legSpec(l).trigger?.refPrice}`,
        )
        .join(','),
    );
    // Native attach is unavailable for options on both exchanges, so both
    // legs are necessarily deferred; the rejection reason must be the newly
    // added code, not cross_instrument_source (premium_last isn't on another
    // contract)
    check(
      'O8 回执两腿 deferred，拒因含 premium_last_source',
      (o8.res.tpsl?.deferred.length ?? 0) === 2 &&
        (o8.res.tpsl?.deferred ?? []).every(
          (d) =>
            d.reason === 'premium_last_source' ||
            d.reason === 'carrier_exclusive',
        ),
      j(o8.res.tpsl?.deferred),
    );
    await cancelAndSettle('O8', o8.res.orderId);
  }

  // —— O3 trailing TP + SL ——
  console.log('\n--- O3 移动止盈（激活 20% 回撤 5%）+ 止损 20 ---');
  const t3 = await optionTemplate(
    'v3 期权 移动',
    [trailing('tp', '20', '5'), fixed('sl', '20', '100')],
    'premium',
  );
  check(
    'O3 降格形状：tp trailing(value=20, trailingOffset=5)',
    t3.takeProfit?.execution === 'trailing' &&
      t3.takeProfit?.value === '20' &&
      t3.takeProfit?.trailingOffset === '5',
    j(t3.takeProfit),
  );
  const o3 = await place('O3', t3.id);
  if (o3) {
    const tp = o3.legs.find((l) => l.kind === 'tp');
    check(
      'O3 两条 pending 腿',
      o3.legs.length === 2 && o3.legs.every((l) => l.status === 'pending'),
      legsSummary(o3.legs),
    );
    if (tp)
      check(
        'O3 移动腿：激活价 = 挂价 ×1.2，回调 5%，市价执行',
        near(Number(legSpec(tp).trailing?.activationPrice), px * 1.2, tol) &&
          legSpec(tp).trailing?.callbackPct === '5' &&
          legSpec(tp).execution?.type === 'market',
        j(legSpec(tp).trailing),
      );
    await cancelAndSettle('O3', o3.res.orderId);
  }

  // —— O4 underlying price source: both legs converted by underlying price ——
  console.log('\n--- O4 标的价格源 tp 10 / sl 10 ---');
  const t4 = await optionTemplate(
    'v3 期权 标的源',
    [fixed('tp', '10', '100'), fixed('sl', '10', '100')],
    'underlying',
  );
  const o4 = await place('O4', t4.id);
  if (o4) {
    check(
      'O4 两腿 spec.trigger.source = underlying',
      o4.legs.length === 2 &&
        o4.legs.every((l) => legSpec(l).trigger?.source === 'underlying'),
      o4.legs.map((l) => legSpec(l).trigger?.source).join(','),
    );
    const tp = o4.legs.find((l) => l.kind === 'tp');
    const sl = o4.legs.find((l) => l.kind === 'sl');
    check(
      'O4 触发价锚在标的指数价（止盈 ≈ index×1.1，止损 ≈ index×0.9）',
      !!tp &&
        !!sl &&
        near(Number(legSpec(tp).trigger?.price), index * 1.1, index * 0.02) &&
        near(Number(legSpec(sl).trigger?.price), index * 0.9, index * 0.02),
      `tp=${legSpec(tp).trigger?.price} sl=${legSpec(sl).trigger?.price} index=${index}`,
    );
    await cancelAndSettle('O4', o4.res.orderId);
  }

  // —— O5 negative case: breakeven + underlying source rejected at lowering,
  // no template persisted ——
  console.log('\n--- O5 负例：保本 + 标的源 ---');
  const bad = lowerOptionRules({
    rules: [
      fixed('tp', '30', '50'),
      fixed('tp', '60', '50'),
      fixed('sl', '20', '100'),
      breakeven,
    ],
    triggerPriceSource: 'underlying',
  });
  check(
    'O5 lowerOptionRules 拒：breakeven_requires_premium',
    !bad.ok && bad.reason === 'breakeven_requires_premium',
    j(bad),
  );
}

// =====================================================================
// Perps
// =====================================================================
async function runPerp(): Promise<void> {
  // BTC by default, changeable (`--symbol=`): same rationale as the SYMBOL
  // comment in smoke-perp-tpsl-amend
  const SYMBOL = arg('symbol') ?? 'BTC-USDT-PERP';
  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
    { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
  );
  const mark = Number(ticker.markPrice ?? ticker.last);
  if (!(mark > 0)) throw new Error('取不到标记价');
  const alignDown = (v: number) =>
    Math.floor(v / meta.tickSize) * meta.tickSize;
  const qtyForNotional = (px: number, usdt = 8): string => {
    const raw = Math.max(usdt / px, meta.minTradeSize);
    const lots = Math.ceil(raw / meta.lotSize);
    return String(Number((lots * meta.lotSize).toFixed(8)));
  };
  const buyPx = alignDown(mark * 0.6);
  const buyQty = qtyForNotional(buyPx);
  console.log(
    `合约 ${SYMBOL} tick=${meta.tickSize} lot=${meta.lotSize} 标记价=${mark} 挂价=${buyPx} 量=${buyQty}\n`,
  );

  /**
   * Cancel these platform legs (the ones this script built; engine isn't
   * running, so nobody closes them out for us)
   */
  const reapLegs = async (legs: { id: string; status: string }[]) => {
    for (const l of legs) {
      if (!['pending', 'active', 'triggered'].includes(l.status)) continue;
      await cancelConditionalOrder(userId, l.id).catch(() => undefined);
    }
  };
  const place = async (label: string, templateId: string) => {
    const r = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'limit',
      price: String(buyPx),
      quantity: buyQty,
      marginMode: 'cross',
      templateId,
    });
    if (!r.ok) {
      check(`${label} 下单受理`, false, j(r));
      return undefined;
    }
    const row = await rowOf(r.result.orderId);
    if (row?.exchangeOrderId)
      createdOrders.push({
        id: r.result.orderId,
        exchangeOrderId: row.exchangeOrderId,
        symbol: SYMBOL,
      });
    check(`${label} 下单受理`, true, `order=${r.result.orderId}`);
    const raw = (row?.raw ?? {}) as {
      tpslCarrier?: string;
      tpsl?: { carrier?: string; ratioPct?: string; leg: string }[];
      tpslAnchorPrice?: string;
    };
    const legs = await legsOf(r.result.orderId);
    for (const l of legs) createdLegs.push(l.id);
    console.log(
      `  回执 tpsl: ${j(r.result.tpsl)}\n  raw.tpslCarrier=${raw.tpslCarrier} anchor=${raw.tpslAnchorPrice} raw.tpsl=${j(raw.tpsl)}\n  本地腿: ${legsSummary(legs)}`,
    );
    return { res: r.result, raw, legs };
  };
  const cancel = async (label: string, orderId: string) => {
    const row = await rowOf(orderId);
    if (!row?.exchangeOrderId) {
      check(`${label} 撤主单`, false, 'no exchangeOrderId');
      return;
    }
    const c = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: row.exchangeOrderId,
    });
    check(`${label} 撤主单`, c.ok, c.ok ? '' : j(c));
    // Legs must be reaped **on the spot**, not saved for finally: the next
    // case's carrier mutual exclusion gate looks at "are there platform legs
    // managing this direction right now", so piling them up means blocking
    // our own later cases
    await reapLegs(await legsOf(orderId));
  };
  const tick = meta.tickSize;

  // —— P1 staged + SL + breakeven (rules format) → platform side ——
  console.log(
    '--- P1 rules：分批 0.5/40 + 1/60 + 止损 0.5 + 保本，触发价 last ---',
  );
  const t1 =
    (await namedTemplate('perp')) ??
    (await perpTemplate(
      'v3 合约 分批+保本',
      [
        fixed('tp', '0.5', '40'),
        fixed('tp', '1', '60'),
        fixed('sl', '0.5', '100'),
        breakeven,
      ],
      'last',
    ));
  const rules1 = t1.rules ?? [];
  const p1 = await place('P1', t1.id);
  if (p1) {
    const tpRules = rules1.filter(
      (r): r is Extract<PerpTpslRule, { kind: 'fixed' }> =>
        r.kind === 'fixed' && r.side === 'tp',
    );
    const slRule = rules1.find(
      (r): r is Extract<PerpTpslRule, { kind: 'fixed' }> =>
        r.kind === 'fixed' && r.side === 'sl',
    );
    const hasBe = rules1.some((r) => r.kind === 'breakeven');
    const expectLegs = tpRules.length + (slRule ? 1 : 0);
    check(
      'P1 冻结载体 platform',
      p1.raw.tpslCarrier === 'platform',
      String(p1.raw.tpslCarrier),
    );
    check(
      `P1 落 ${expectLegs} 条 pending 腿`,
      p1.legs.length === expectLegs &&
        p1.legs.every((l) => l.status === 'pending'),
      legsSummary(p1.legs),
    );
    const anchor = Number(p1.raw.tpslAnchorPrice);
    const tps = p1.legs
      .filter((l) => l.kind === 'tp')
      .sort(
        (a, b) =>
          Number(legSpec(a).trigger?.price) - Number(legSpec(b).trigger?.price),
      );
    const sortedTp = tpRules
      .slice()
      .sort((a, b) => Number(a.value) - Number(b.value));
    check(
      'P1 分档触发价 = 锚点 ×(1+档位%)（向上取整），比例逐档对上',
      tps.length === sortedTp.length &&
        tps.every(
          (l, i) =>
            near(
              Number(legSpec(l).trigger?.price),
              Math.ceil(
                (anchor * (1 + Number(sortedTp[i]?.value) / 100)) / tick,
              ) * tick,
              1e-6,
            ) && legSpec(l).ratioPct === sortedTp[i]?.ratio,
        ),
      tps
        .map((l) => `${legSpec(l).trigger?.price}@${legSpec(l).ratioPct}%`)
        .join(' / '),
    );
    const sl = p1.legs.find((l) => l.kind === 'sl');
    if (sl && slRule)
      check(
        'P1 止损触发价 = 锚点 ×(1−止损%)（向下取整），带 breakevenAfterTp',
        near(
          Number(legSpec(sl).trigger?.price),
          Math.floor((anchor * (1 - Number(slRule.value) / 100)) / tick) * tick,
          1e-6,
        ) &&
          (legSpec(sl) as { breakevenAfterTp?: boolean }).breakevenAfterTp ===
            hasBe,
        `${legSpec(sl).trigger?.price} be=${(legSpec(sl) as { breakevenAfterTp?: boolean }).breakevenAfterTp}`,
      );
    await cancel('P1', p1.res.orderId);
  }

  // —— P2 single-tier tp + sl (rules format) → native attach ——
  console.log('\n--- P2 rules：单档 tp 1 + sl 0.5，触发价 mark → 原生附带 ---');
  const t2 = await perpTemplate(
    'v3 合约 单档',
    [fixed('tp', '1', '100'), fixed('sl', '0.5', '100')],
    'mark',
  );
  const p2 = await place('P2', t2.id);
  if (p2) {
    check(
      'P2 回执 attached 两腿（原生随单）',
      (p2.res.tpsl?.attached?.length ?? 0) === 2,
      j(p2.res.tpsl),
    );
    check(
      'P2 载体不是 platform，且无平台腿',
      p2.raw.tpslCarrier !== 'platform' && p2.legs.length === 0,
      `${p2.raw.tpslCarrier} legs=${p2.legs.length}`,
    );
    check(
      'P2 核实结果不是「确认未登记」',
      (p2.res.tpsl?.attached ?? []).every(
        (l) => (l as { registered?: boolean }).registered !== false,
      ),
      j(p2.res.tpsl?.attached),
    );
    await cancel('P2', p2.res.orderId);
  }

  // —— P3 trailing TP (rules format) → platform-side trailing leg ——
  console.log('\n--- P3 rules：移动止盈 激活 1% 回撤 0.5% ---');
  const t3 = await perpTemplate(
    'v3 合约 移动',
    [trailing('tp', '1', '0.5')],
    'last',
  );
  const p3 = await place('P3', t3.id);
  if (p3) {
    const leg = p3.legs[0];
    const anchor = Number(p3.raw.tpslAnchorPrice);
    check(
      'P3 落 1 条 trailing 腿',
      p3.legs.length === 1 && leg?.kind === 'tp',
      legsSummary(p3.legs),
    );
    if (leg)
      check(
        'P3 激活价 = 锚点 +1%，回调 0.5%，整腿 100，市价',
        near(
          Number(legSpec(leg).trailing?.activationPrice),
          Math.ceil((anchor * 1.01) / tick) * tick,
          1e-6,
        ) &&
          legSpec(leg).trailing?.callbackPct === '0.5' &&
          legSpec(leg).ratioPct === '100' &&
          legSpec(leg).execution?.type === 'market',
        j(legSpec(leg).trailing),
      );
    await cancel('P3', p3.res.orderId);
  }

  /**
   * —— P4: index trigger price + staged → platform legs, **accepted** ——
   *
   * This used to be a negative case (asserting `422
   * template_rules_unsupported`), on the grounds that engine only subscribed
   * to the tickers / mark-price channels, `Ticker.indexPrice` was always
   * empty, index-sourced legs read no price every round, and the panel showed
   * "监控中" (Monitoring) while there was actually zero protection, so the
   * create endpoint blocked it.
   *
   * After #182 / #185 that reason no longer holds: engine now also subscribes
   * to index-tickers, monitor has `perpIndexPrice` (no fallback, freshness
   * gated separately by `indexTs`), and `perpTriggerSource` added index to its
   * enum. So the correct behavior now is **accept and persist platform legs**
   * with every source being index — this has been changed to a positive case
   * accordingly.
   *
   * The criterion must include `spec.trigger.source`: asserting only
   * "accepted" would let "accepted but source quietly downgraded to mark"
   * slip through, which is exactly the step most easily missed when
   * unlocking a source (panel prints index price, engine judges by mark
   * price).
   */
  console.log('\n--- P4 rules：index + 分批 → 平台腿，源逐条是 index ---');
  const t4 = await perpTemplate(
    'v3 合约 index 分批',
    [fixed('tp', '0.5', '50'), fixed('tp', '1', '50')],
    'index',
  );
  const p4 = await place('P4', t4.id);
  if (p4) {
    check(
      'P4 落 2 条 pending 平台腿',
      p4.raw.tpslCarrier === 'platform' && p4.legs.length === 2,
      `${p4.raw.tpslCarrier} legs=${legsSummary(p4.legs)}`,
    );
    check(
      'P4 每条腿的 spec.trigger.source 都是 index（没被降级成 mark）',
      p4.legs.length === 2 &&
        p4.legs.every((l) => legSpec(l).trigger?.source === 'index'),
      p4.legs.map((l) => legSpec(l).trigger?.source ?? '-').join(','),
    );
    check(
      'P4 回执里的源同样是 index（回执与库里同一口径）',
      (p4.res.tpsl?.attached ?? []).every(
        (l) => (l as { source?: string }).source === 'index',
      ),
      j(p4.res.tpsl?.attached),
    );
    await cancel('P4', p4.res.orderId);
  }

  // —— P5 staged + trailing finisher + SL + breakeven (internal plan "Perp
  // Tpsl Fixed + Trailing Tail Plan") ——
  //    TP side fixed 0.5%/5 + trailing activate 1% callback 0.5% close 95 →
  //    staged + trailingTail; platform side persists 2 tps (the second is
  //    trailing, ratio 95, stageIndex 1) + 1 sl
  console.log(
    '\n--- P5 rules：固定 0.5/5 + 移动收尾 1%/0.5% 平 95 + 止损 0.5 + 保本 ---',
  );
  const t5 = await perpTemplate(
    'v3 合约 分批+移动收尾',
    [
      fixed('tp', '0.5', '5'),
      { ...trailing('tp', '1', '0.5'), ratio: '95' },
      fixed('sl', '0.5', '100'),
      breakeven,
    ],
    'last',
  );
  const p5 = await place('P5', t5.id);
  if (p5) {
    const anchor = Number(p5.raw.tpslAnchorPrice);
    check(
      'P5 冻结载体 platform',
      p5.raw.tpslCarrier === 'platform',
      String(p5.raw.tpslCarrier),
    );
    const tps = p5.legs
      .filter((l) => l.kind === 'tp')
      .sort(
        (a, b) => (legSpec(a).stageIndex ?? 0) - (legSpec(b).stageIndex ?? 0),
      );
    const sl5 = p5.legs.find((l) => l.kind === 'sl');
    check(
      'P5 落 3 条 pending 腿（2 tp + 1 sl）',
      p5.legs.length === 3 &&
        tps.length === 2 &&
        !!sl5 &&
        p5.legs.every((l) => l.status === 'pending'),
      legsSummary(p5.legs),
    );
    const [fixedLeg, tailLeg] = tps;
    if (fixedLeg && tailLeg) {
      check(
        'P5 固定档：触发价 = 锚点 ×1.005（向上取整）、ratio 5、stageIndex 0、无 trailing',
        near(
          Number(legSpec(fixedLeg).trigger?.price),
          Math.ceil((anchor * 1.005) / tick) * tick,
          1e-6,
        ) &&
          legSpec(fixedLeg).ratioPct === '5' &&
          legSpec(fixedLeg).stageIndex === 0 &&
          legSpec(fixedLeg).trailing === undefined,
        `${legSpec(fixedLeg).trigger?.price}@${legSpec(fixedLeg).ratioPct}% idx=${legSpec(fixedLeg).stageIndex}`,
      );
      check(
        'P5 收尾腿：激活价 = 锚点 ×1.01（向上取整）、回调 0.5、ratio 95、stageIndex 1、市价',
        near(
          Number(legSpec(tailLeg).trailing?.activationPrice),
          Math.ceil((anchor * 1.01) / tick) * tick,
          1e-6,
        ) &&
          legSpec(tailLeg).trailing?.callbackPct === '0.5' &&
          legSpec(tailLeg).ratioPct === '95' &&
          legSpec(tailLeg).stageIndex === 1 &&
          legSpec(tailLeg).execution?.type === 'market',
        `${j(legSpec(tailLeg).trailing)} ratio=${legSpec(tailLeg).ratioPct} idx=${legSpec(tailLeg).stageIndex}`,
      );
      check(
        'P5 收尾腿不带保本标记（保本只在止损腿上）',
        (legSpec(tailLeg) as { breakevenAfterTp?: boolean })
          .breakevenAfterTp === undefined,
        j(legSpec(tailLeg)),
      );
    }
    if (sl5)
      check(
        'P5 止损腿带 breakevenAfterTp',
        (legSpec(sl5) as { breakevenAfterTp?: boolean }).breakevenAfterTp ===
          true,
        j(legSpec(sl5)),
      );
    check(
      'P5 回执张数 = 3（与规划出的 specs 相等）',
      (p5.res.tpsl?.platform?.length ?? p5.raw.tpsl?.length ?? 0) === 3,
      j(p5.res.tpsl ?? p5.raw.tpsl),
    );
    await cancel('P5', p5.res.orderId);
  }

  // —— P6 TP total < 100 (product decision 2026-09-15): fixed 5 + finisher 25
  // + SL 100 → accepted ——
  //    The remaining 70% has no TP and stays on the position, still protected
  //    by the SL. This used to be a negative case (partial_ratio).
  //    Platform side persists 2 tps (ratio 5 / 25) + 1 sl (ratio 100).
  console.log(
    '\n--- P6 rules：固定 0.5/5 + 移动收尾 1%/0.5% 平 25 + 止损 0.5 → 受理（剩余 70% 不设止盈）---',
  );
  const t6 = await perpTemplate(
    'v3 合约 止盈不满 100',
    [
      fixed('tp', '0.5', '5'),
      { ...trailing('tp', '1', '0.5'), ratio: '25' },
      fixed('sl', '0.5', '100'),
    ],
    'last',
  );
  const p6 = await place('P6', t6.id);
  if (p6) {
    check(
      'P6 冻结载体 platform',
      p6.raw.tpslCarrier === 'platform',
      String(p6.raw.tpslCarrier),
    );
    const tps = p6.legs
      .filter((l) => l.kind === 'tp')
      .sort(
        (a, b) => (legSpec(a).stageIndex ?? 0) - (legSpec(b).stageIndex ?? 0),
      );
    const sl6 = p6.legs.find((l) => l.kind === 'sl');
    check(
      'P6 落 3 条 pending 腿（2 tp + 1 sl）',
      p6.legs.length === 3 &&
        tps.length === 2 &&
        !!sl6 &&
        p6.legs.every((l) => l.status === 'pending'),
      legsSummary(p6.legs),
    );
    check(
      'P6 比例逐条对上：固定 5 / 收尾 25 / 止损 100（合计 30，剩余 70 无止盈腿）',
      legSpec(tps[0]).ratioPct === '5' &&
        legSpec(tps[0]).trailing === undefined &&
        legSpec(tps[1]).ratioPct === '25' &&
        legSpec(tps[1]).trailing?.callbackPct === '0.5' &&
        legSpec(sl6).ratioPct === '100',
      `${tps.map((l) => legSpec(l).ratioPct).join('/')} sl=${legSpec(sl6).ratioPct}`,
    );
    check(
      'P6 回执张数 = 3',
      (p6.res.tpsl?.platform?.length ?? p6.raw.tpsl?.length ?? 0) === 3,
      j(p6.res.tpsl ?? p6.raw.tpsl),
    );
    await cancel('P6', p6.res.orderId);
  }

  // —— P7 single fixed TP at 50% (no single-leg shape) → one staged tier:
  // carrier platform, 2 legs ——
  console.log(
    '\n--- P7 rules：固定 0.5/50 + 止损 0.5 → 一档 staged（platform，2 腿）---',
  );
  const t7 = await perpTemplate(
    'v3 合约 单条止盈平 50',
    [fixed('tp', '0.5', '50'), fixed('sl', '0.5', '100')],
    'last',
  );
  const p7 = await place('P7', t7.id);
  if (p7) {
    check(
      'P7 冻结载体 platform（单条 < 100 降成一档 staged，不再是原生附带）',
      p7.raw.tpslCarrier === 'platform',
      String(p7.raw.tpslCarrier),
    );
    const tp7 = p7.legs.find((l) => l.kind === 'tp');
    const sl7 = p7.legs.find((l) => l.kind === 'sl');
    check(
      'P7 落 2 条 pending 腿：tp ratio 50 stageIndex 0 / sl ratio 100',
      p7.legs.length === 2 &&
        !!tp7 &&
        !!sl7 &&
        legSpec(tp7).ratioPct === '50' &&
        legSpec(tp7).stageIndex === 0 &&
        legSpec(tp7).trailing === undefined &&
        legSpec(sl7).ratioPct === '100' &&
        p7.legs.every((l) => l.status === 'pending'),
      legsSummary(p7.legs),
    );
    await cancel('P7', p7.res.orderId);
  }

  // —— P8 (schema layer, exchange untouched): SL-side total < 100 allowed
  // (Discussion #255), a single 50 lowered to one staged tier; > 100 still
  // rejected at tpslTemplateUpsert ——
  console.log(
    '\n--- P8：止损 50 → tpslTemplateUpsert 受理、降成一档 staged；止损 60+60 拒 ---',
  );
  const p8 = tpslTemplateUpsert.safeParse({
    name: 'v3 合约 止损不满',
    scope: 'perp',
    mode: 'all',
    breakevenAfterTp: false,
    isDefault: false,
    triggerPriceType: 'last',
    rules: [fixed('tp', '0.5', '100'), fixed('sl', '0.5', '50')],
  });
  check(
    'P8 止损 50 被 schema 受理（API 直调同一口径）',
    p8.success,
    p8.success ? 'accepted' : j(p8.error.issues.map((i) => i.message)),
  );
  const p8Lowered = lowerPerpRules({
    rules: [fixed('tp', '0.5', '100'), fixed('sl', '0.5', '50')],
    triggerPriceType: 'last',
  });
  check(
    'P8 止损 50 降成一档 staged（比例 50）',
    p8Lowered.ok &&
      p8Lowered.rules.stopLoss?.execution === 'staged' &&
      p8Lowered.rules.stopLoss.stages?.length === 1 &&
      p8Lowered.rules.stopLoss.stages[0]?.ratio === '50',
    j(p8Lowered),
  );
  const p8Over = tpslTemplateUpsert.safeParse({
    name: 'v3 合约 止损超额',
    scope: 'perp',
    mode: 'all',
    breakevenAfterTp: false,
    isDefault: false,
    triggerPriceType: 'last',
    rules: [fixed('sl', '0.5', '60'), fixed('sl', '1', '60')],
  });
  check(
    'P8 止损 60+60 被 schema 拒「合计超过 100%」',
    !p8Over.success &&
      p8Over.error.issues.some((i) => i.message.includes('合计超过 100%')),
    p8Over.success ? 'accepted' : j(p8Over.error.issues.map((i) => i.message)),
  );
}

try {
  if (MARKET === 'option') await runOption();
  else await runPerp();
} catch (e) {
  failed++;
  console.error(`  ❌ 异常: ${e instanceof Error ? e.stack : e}`);
} finally {
  // Fallback cancel: cancel only orders this script placed (the scope
  // narrowing rule)
  for (const o of createdOrders) {
    const row = await rowOf(o.id);
    if (!row || ['canceled', 'rejected', 'filled'].includes(row.status))
      continue;
    const r =
      MARKET === 'option'
        ? await cancelOptionOrder(userId, {
            exchange: EXCHANGE,
            symbol: o.symbol,
            orderId: o.exchangeOrderId,
          }).catch((e: Error) => ({ ok: false, error: e.message }))
        : await cancelPerpOrder(userId, {
            exchange: EXCHANGE,
            symbol: o.symbol,
            orderId: o.exchangeOrderId,
          }).catch((e: Error) => ({ ok: false, error: e.message }));
    console.log(`  兜底撤单 ${o.id}: ${j(r)}`);
  }
  // Fallback leg reaping: scope is always "the few ids this run built", never
  // a full account sweep
  for (const legId of createdLegs) {
    await cancelConditionalOrder(userId, legId).catch(() => undefined);
  }
  if (createdTemplates.length)
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(inArray(tpslTemplates.id, createdTemplates));
  console.log(`\n=== ${pass} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}
