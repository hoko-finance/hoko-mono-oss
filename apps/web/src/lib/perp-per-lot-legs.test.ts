import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { isBreakevenBackstop, perpProtectionSetRequest } from '@hoko/schemas';
import { protectionRequest, seedProtection } from './perp-protection-set';
import { planRowAmend, platformRowAmend } from './perp-row-tpsl-targets';
import type { PositionCtx } from './position-tpsl-rules';
import { planLegCancel } from './protection-cancel';

/**
 * Legs the per-lot attach ("按批补挂", `POST /perps/positions/tpsl`) placed
 * before it was removed (#1489) stay on the books: native ones are reduce-only
 * plan orders of one lot (an OCO pair), platform ones a group per lot (base
 * = the lot's remaining size, `oco:` group id) that may carry a breakeven
 * backstop (#1488). Nothing on the web side knew they came from that path —
 * these pin that they still read and cancel through the paths every other
 * leg uses:
 * - the protection-set editor seeds them (and leaves the backstop out: it's
 *   not a user leg, naming it would 409), and a single-leg cancel (chart ×)
 *   builds a valid request that removes only that leg;
 * - the order tab's TP/SL rows still resolve them onto their position.
 */

const ACC = '11111111-1111-4111-8111-111111111111';
const LOT_GROUP = '33333333-3333-4333-8333-333333333333';
const TP = '44444444-4444-4444-8444-444444444441';
const SL = '44444444-4444-4444-8444-444444444442';
const BACKSTOP = '44444444-4444-4444-8444-444444444443';
const ctx: PositionCtx = { entry: 100, lev: 10, qty: 2, long: true };
const grid = { qtyDp: 3, lotSize: 0.001, priceDp: 2 };

const position = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'long',
  quantity: '2',
  entryPrice: '100',
  markPrice: '101',
  unrealizedPnl: '0',
  marginMode: 'cross',
  leverage: 10,
  simulated: true,
  accountId: ACC,
  tpsl: [],
  // Native per-lot pair of lot A (1 coin)
  planTpsl: [
    { leg: 'takeProfit', planOrderId: 'lot-a-tp', triggerPrice: '110' },
    { leg: 'stopLoss', planOrderId: 'lot-a-sl', triggerPrice: '95' },
  ],
  // Platform per-lot group of lot B (1 coin)
  platformTpsl: [
    { leg: 'takeProfit', triggerPrice: '112', conditionalId: TP },
    { leg: 'stopLoss', triggerPrice: '94', conditionalId: SL },
  ],
  platformBackstops: [{ conditionalId: BACKSTOP }],
} as unknown as PerpPanelPosition;

const plan = (id: string, trig: string) =>
  ({
    planOrderId: id,
    exchange: 'okx',
    symbol: 'BTC-USDT-PERP',
    triggerPrice: trig,
    triggerSource: 'last',
    quantity: '1',
    execution: 'market',
    reduceOnly: true,
  }) as unknown as PerpPlanOrder;

const leg = (
  id: string,
  kind: 'tp' | 'sl',
  price: string | undefined,
  extra: Record<string, unknown> = {},
) =>
  ({
    id,
    kind,
    status: 'active',
    revision: 3,
    exchange: 'okx',
    groupId: LOT_GROUP,
    ...(price
      ? {
          trigger: {
            source: 'mark',
            direction: kind === 'tp' ? 'risesTo' : 'fallsTo',
            price,
          },
        }
      : {}),
    execution: { type: 'market' },
    quantity: kind === 'tp' ? '50' : '100',
    baseQty: '1',
    ...extra,
  }) as unknown as ConditionalOrderView;

const triggers = {
  exchangeSide: [plan('lot-a-tp', '110'), plan('lot-a-sl', '95')],
  platformSide: [
    leg(TP, 'tp', '112'),
    leg(SL, 'sl', '94', { breakevenAfterTp: true }),
    // Dormant backstop of the lot group: no line until TP1 fills
    leg(BACKSTOP, 'sl', undefined, {
      role: 'breakevenBackstop',
      quantity: '100',
    }),
  ],
};

describe('per-lot legs placed before #1489: read and cancel paths', () => {
  test('the protection set seeds every per-lot user leg, none missing, never the backstop', () => {
    const s = seedProtection(position, triggers, ctx);
    expect(s.missing).toEqual([]);
    const ids = Object.values(s.existing).map((e) =>
      e.origin.carrier === 'plan'
        ? e.origin.planOrderId
        : e.origin.carrier === 'platform'
          ? e.origin.conditionalId
          : e.origin.orderId,
    );
    expect(ids).toEqual(['lot-a-tp', 'lot-a-sl', TP, SL]);
    expect(ids).not.toContain(BACKSTOP);
    // The platform TP's size is the lot's: base 1 × 50%
    const tpDraft = s.drafts.find(
      (d) => s.existing[d.id]?.origin.carrier === 'platform' && d.side === 'tp',
    );
    expect(tpDraft?.qty).toBe('0.5');
  });

  test.each([
    ['platform', SL],
    ['plan', 'lot-a-sl'],
  ] as const)(
    'cancelling one per-lot %s leg names only that leg, and the request is valid',
    (carrier, id) => {
      const s = seedProtection(position, triggers, ctx);
      const plan = planLegCancel({
        seed: s,
        leg: { carrier, id, side: 'sl' },
        exchange: 'okx',
        breakevenOn: false,
        tpFilled: false,
        ctx,
        grid,
      });
      expect(plan.kind).toBe('ok');
      if (plan.kind !== 'ok') return;
      const req = protectionRequest({
        p: position,
        drafts: plan.drafts,
        existing: s.existing,
        removed: plan.removed,
        breakeven: plan.breakeven,
        ladder: false,
        tpFilled: false,
        idempotencyKey: 'per-lot-1489',
        ctx,
        grid,
      });
      const parsed = perpProtectionSetRequest.parse(req);
      expect(parsed.remove).toHaveLength(1);
      expect(parsed.remove[0]?.origin).toMatchObject(
        carrier === 'platform'
          ? { carrier, conditionalId: id }
          : { carrier, planOrderId: id },
      );
      const named = [
        ...parsed.legs.map((l) => l.origin),
        ...parsed.remove.map((r) => r.origin),
      ];
      expect(
        named.some(
          (o) =>
            o.type === 'existing' &&
            o.carrier === 'platform' &&
            o.conditionalId === BACKSTOP,
        ),
      ).toBe(false);
    },
  );

  test('the order tab rows of both carriers still resolve onto the position', () => {
    const platformRow = platformRowAmend(
      [position],
      triggers.platformSide.filter((l) => !isBreakevenBackstop(l)),
    );
    expect(platformRow?.targets.map((t) => t.carrier)).toEqual([
      'platform',
      'platform',
    ]);
    const planRow = planRowAmend([position], triggers.exchangeSide);
    expect(planRow?.targets.map((t) => t.carrier)).toEqual(['plan', 'plan']);
  });
});
