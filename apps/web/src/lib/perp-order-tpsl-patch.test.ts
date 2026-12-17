import { describe, expect, test } from 'bun:test';
import type { ActivityOrder } from '@hoko/schemas';
import { t } from '@/i18n';
import { snapToStep } from './grid';
import {
  orderTpslCtx,
  orderTpslDirty,
  orderTpslLiveLegs,
  orderTpslPatches,
  orderTpslProblems,
  orderTpslRequest,
  orderTpslSeedRules,
  planOrderTpslDirect,
} from './perp-order-tpsl-patch';
import {
  attachedLegPatch,
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  type PriceGrid,
  pctFromTrigger,
  ruleComplete,
  sameAsSeed,
  triggerSideError,
} from './position-tpsl-rules';

/**
 * #1664 moved PerpOrderTpslDialog's submit computation into
 * perp-order-tpsl-patch.ts so the chart can send the same request. `legacy`
 * below is the dialog's code as it was before the move (seed → rules →
 * patches → problems → body), kept verbatim apart from turning component
 * state into arguments; every case runs both and compares the bodies, so a
 * later edit to either side that changes what the dialog sends shows up
 * here.
 */

type Edit = {
  focusSide?: 'tp' | 'sl';
  initialTrigger?: string;
  removeSide?: 'tp' | 'sl';
};

function legacy(
  order: ActivityOrder,
  leverage: number | undefined,
  grid: PriceGrid,
  { focusSide, initialTrigger, removeSide }: Edit,
  /** Card edits after seeding (the user typing in the dialog) */
  tweak: (rules: PositionRuleDraft[]) => PositionRuleDraft[] = (r) => r,
) {
  const entry = Number(order.price) || Number(order.avgFillPrice) || 0;
  const ctx: PositionCtx = {
    entry,
    lev: order.leverage ?? leverage ?? 1,
    qty: Number(order.quantity) || 0,
    long: order.side === 'buy',
  };
  const legs = order.perpTpsl ?? [];
  const liveLegs = legs.filter(
    (l) => l.carrier !== 'platform' && l.registered !== false,
  );
  const seed = liveLegs;
  const dragged = (side: 'tp' | 'sl') =>
    side === focusSide && initialTrigger !== undefined
      ? initialTrigger
      : undefined;
  const seeded = seed
    .flatMap((l) => {
      const side = l.leg === 'takeProfit' ? 'tp' : 'sl';
      return side === removeSide ? [] : [l];
    })
    .map((l) => {
      const side = l.leg === 'takeProfit' ? 'tp' : 'sl';
      const trigger = dragged(side) ?? l.triggerPrice;
      return newRule(side, 'fixed', {
        id: `orig:${l.leg}`,
        src: l.source,
        trigger,
        pct: pctFromTrigger(ctx, 'roi', trigger),
        qty: String(ctx.qty),
        exec: l.orderPrice ? 'limit' : 'market',
        limit: l.orderPrice ?? '',
        open: side === focusSide,
      });
    });
  let rules: PositionRuleDraft[];
  if (!focusSide || seeded.some((r) => r.side === focusSide)) rules = seeded;
  else {
    const trigger = dragged(focusSide);
    rules = [
      ...seeded,
      newRule(focusSide, 'fixed', {
        qty: String(ctx.qty),
        ...(trigger === undefined
          ? {}
          : { trigger, pct: pctFromTrigger(ctx, 'roi', trigger) }),
      }),
    ];
  }
  rules = tweak(rules);
  const original = (leg: 'takeProfit' | 'stopLoss') =>
    seed.find((l) => l.leg === leg);
  const ruleOf = (side: 'tp' | 'sl') => rules.find((r) => r.side === side);
  const patchOf = (leg: 'takeProfit' | 'stopLoss') => {
    const side = leg === 'takeProfit' ? 'tp' : 'sl';
    return attachedLegPatch(ruleOf(side), original(leg), grid);
  };
  const tpPatch = patchOf('takeProfit');
  const slPatch = patchOf('stopLoss');
  const problems = rules
    .filter(
      (r) =>
        !sameAsSeed(
          r,
          original(r.side === 'tp' ? 'takeProfit' : 'stopLoss'),
          grid,
        ),
    )
    .map((r) =>
      !ruleComplete(r)
        ? t('tpsl-incomplete')
        : triggerSideError(ctx, r, entry)
          ? t('tpsl-trigger-price-wrong-side')
          : undefined,
    )
    .filter(Boolean);
  const dirty = tpPatch !== undefined || slPatch !== undefined;
  return {
    problems,
    dirty,
    body: {
      exchange: 'okx',
      accountId: order.accountId,
      symbol: order.ref.symbol,
      orderId: order.orderId,
      ...(tpPatch ? { takeProfit: tpPatch } : {}),
      ...(slPatch ? { stopLoss: slPatch } : {}),
    },
  };
}

/** The dialog after the move: the same four steps through the module */
function extracted(
  order: ActivityOrder,
  leverage: number | undefined,
  grid: PriceGrid,
  edit: Edit,
  tweak: (rules: PositionRuleDraft[]) => PositionRuleDraft[] = (r) => r,
) {
  const ctx = orderTpslCtx(order, leverage);
  const seed = orderTpslLiveLegs(order);
  const rules = tweak(
    orderTpslSeedRules(seed, ctx, {
      focusSide: edit.focusSide,
      trigger: edit.initialTrigger,
      removeSide: edit.removeSide,
    }),
  );
  const patches = orderTpslPatches(rules, seed, grid);
  return {
    problems: orderTpslProblems(rules, seed, ctx, grid),
    dirty: orderTpslDirty(patches),
    body: orderTpslRequest(order, 'okx', patches),
  };
}

const GRID: PriceGrid = {
  priceDp: 1,
  snapPx: (v) => {
    const n = Number(v);
    return n > 0 ? snapToStep(n, 0.1, 1) : n;
  },
};

const BASE = {
  orderId: 'o-1',
  accountId: '11111111-1111-4111-8111-111111111111',
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'buy',
  type: 'limit',
  price: '65000',
  quantity: '0.01',
  filledQuantity: '0',
  status: 'live',
  hasExchangeId: true,
  chasing: false,
  reduceOnly: false,
  createdAt: '2026-10-17T00:00:00.000Z',
} as unknown as ActivityOrder;
const withLegs = (perpTpsl: unknown[], over: object = {}) =>
  ({ ...BASE, ...over, perpTpsl }) as unknown as ActivityOrder;

const TP = { leg: 'takeProfit', triggerPrice: '67000', source: 'last' };
const TP_LIMIT = { ...TP, orderPrice: '66990' };
const SL = { leg: 'stopLoss', triggerPrice: '63000', source: 'mark' };

/** Strip the random rule ids: they never reach the body */
const same = (a: unknown, b: unknown) =>
  expect(JSON.stringify(b)).toBe(JSON.stringify(a));

const CASES: [
  string,
  ActivityOrder,
  Edit,
  ((r: PositionRuleDraft[]) => PositionRuleDraft[])?,
][] = [
  ['new TP dragged out', BASE, { focusSide: 'tp', initialTrigger: '66000' }],
  ['new SL dragged out', BASE, { focusSide: 'sl', initialTrigger: '64000.04' }],
  ['new TP clicked (empty, incomplete)', BASE, { focusSide: 'tp' }],
  [
    'new TP on an order with an SL',
    withLegs([SL]),
    { focusSide: 'tp', initialTrigger: '66000' },
  ],
  [
    'existing TP repriced',
    withLegs([TP, SL]),
    { focusSide: 'tp', initialTrigger: '68000' },
  ],
  [
    'existing limit TP repriced (dialog keeps the limit)',
    withLegs([TP_LIMIT, SL]),
    { focusSide: 'tp', initialTrigger: '68000' },
  ],
  ['TP removed', withLegs([TP, SL]), { removeSide: 'tp' }],
  ['SL removed', withLegs([TP, SL]), { removeSide: 'sl' }],
  [
    'wrong side (a buy TP below its price)',
    BASE,
    { focusSide: 'tp', initialTrigger: '64000' },
  ],
  [
    'wrong side on a sell',
    withLegs([], { side: 'sell' }),
    { focusSide: 'sl', initialTrigger: '64000' },
  ],
  ['nothing changed', withLegs([TP, SL]), {}],
  [
    'registered:false leg resubmitted as is',
    withLegs([{ ...SL, registered: false }]),
    { focusSide: 'sl', initialTrigger: '63000' },
  ],
  [
    'platform legs are not seeded',
    withLegs([{ ...TP, carrier: 'platform' }]),
    { focusSide: 'sl', initialTrigger: '64000' },
  ],
  [
    'card edited after seeding (limit typed in)',
    withLegs([TP]),
    { focusSide: 'tp', initialTrigger: '68000' },
    (rs) =>
      rs.map((r) =>
        r.side === 'tp' ? { ...r, exec: 'limit', limit: '67990.06' } : r,
      ),
  ],
];

describe('the dialog sends the same body before and after the move', () => {
  for (const [name, order, edit, tweak] of CASES) {
    test(name, () => {
      same(
        legacy(order, 10, GRID, edit, tweak),
        extracted(order, 10, GRID, edit, tweak),
      );
    });
  }
});

describe('planOrderTpslDirect (the chart with the switch off)', () => {
  const plan = (
    order: ActivityOrder,
    edit: Parameters<typeof planOrderTpslDirect>[0]['edit'],
  ) => planOrderTpslDirect({ order, exchange: 'okx', edit, grid: GRID });

  test('new TP: the new-rule defaults (last + limit at the trigger), whole order', () => {
    expect(plan(BASE, { focusSide: 'tp', trigger: '66000.04' })).toEqual({
      kind: 'submit',
      req: {
        exchange: 'okx',
        accountId: BASE.accountId,
        symbol: 'BTC-USDT-PERP',
        orderId: 'o-1',
        takeProfit: {
          triggerPrice: '66000',
          source: 'last',
          execution: 'limit',
          price: '66000',
        },
      },
    });
  });

  test('new SL: mark + market', () => {
    const p = plan(BASE, { focusSide: 'sl', trigger: '64000' });
    expect(p.kind === 'submit' && p.req.stopLoss).toEqual({
      triggerPrice: '64000',
      source: 'mark',
      execution: 'market',
    });
  });

  test('repricing a limit leg moves its order price with the trigger', () => {
    const p = plan(withLegs([TP_LIMIT, SL]), {
      focusSide: 'tp',
      trigger: '68000',
      shiftLimit: true,
    });
    expect(p.kind === 'submit' && p.req).toMatchObject({
      takeProfit: {
        triggerPrice: '68000',
        source: 'last',
        execution: 'limit',
        price: '67990',
      },
    });
    // The other side is unchanged: not in the body
    expect(p.kind === 'submit' && 'stopLoss' in p.req).toBe(false);
  });

  test('removing a side sends {remove:true} for it alone', () => {
    const p = plan(withLegs([TP, SL]), { removeSide: 'tp' });
    expect(p.kind === 'submit' && p.req).toMatchObject({
      takeProfit: { remove: true },
    });
    expect(p.kind === 'submit' && 'stopLoss' in p.req).toBe(false);
  });

  test('wrong side: refused with the dialog reason', () => {
    expect(plan(BASE, { focusSide: 'tp', trigger: '64000' })).toEqual({
      kind: 'refused',
      reason: t('tpsl-trigger-price-wrong-side'),
    });
  });

  test('dragged back onto its own price: unchanged', () => {
    expect(
      plan(withLegs([TP]), {
        focusSide: 'tp',
        trigger: '67000.02',
        shiftLimit: true,
      }),
    ).toEqual({ kind: 'unchanged' });
  });

  test('orders the request cannot touch go to the dialog', () => {
    expect(
      plan(withLegs([{ ...TP, carrier: 'platform' }]), {
        focusSide: 'sl',
        trigger: '64000',
      }).kind,
    ).toBe('dialog');
    expect(
      plan(withLegs([], { reduceOnly: true }), {
        focusSide: 'sl',
        trigger: '64000',
      }).kind,
    ).toBe('dialog');
  });
});
