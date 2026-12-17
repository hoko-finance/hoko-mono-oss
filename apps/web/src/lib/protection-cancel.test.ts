import { describe, expect, test } from 'bun:test';
import { draftOf } from '@/lib/perp-leg-drafts';
import type { ExistingLeg } from '@/lib/perp-protection-set';
import { newRule } from '@/lib/position-tpsl-rules';
import {
  cancelCoverageNotes,
  cancelToastText,
  existingIdOf,
  legCancellable,
  planLegCancel,
} from './protection-cancel';

/**
 * The × on a chart TP/SL line (#1045): find the attached leg and build the
 * same "delete this one" request inputs as the editor.
 */

const ctx = { entry: 100, lev: 10, qty: 1, long: true };
const tp = newRule('tp', 'fixed', { id: 'd-tp', trigger: '110', qty: '1' });
const sl = newRule('sl', 'fixed', { id: 'd-sl', trigger: '90', qty: '1' });
const psl = newRule('sl', 'fixed', { id: 'd-psl', trigger: '92', qty: '1' });
const ex = (
  seed: ReturnType<typeof newRule>,
  origin: ExistingLeg['origin'],
  extra: Partial<ExistingLeg> = {},
): ExistingLeg => ({
  carrier: origin.carrier,
  origin,
  side: seed.side,
  seed,
  ...extra,
});
const seen = { triggerPrice: '1' } as never;

describe('existingIdOf', () => {
  const existing = {
    'd-tp': ex(
      tp,
      { type: 'existing', carrier: 'exchange', orderId: 'o1', seen },
      { orderId: 'o1' },
    ),
    'd-sl': ex(
      sl,
      { type: 'existing', carrier: 'exchange', orderId: 'o1', seen },
      { orderId: 'o1' },
    ),
    'd-psl': ex(psl, {
      type: 'existing',
      carrier: 'platform',
      conditionalId: '00000000-0000-4000-8000-000000000001',
      seen: { revision: 1 },
    }),
  };

  test('the two exchange order-attached legs share an order id and are told apart by side; platform legs by conditionalId', () => {
    expect(
      existingIdOf(existing, { carrier: 'exchange', id: 'o1', side: 'sl' }),
    ).toBe('d-sl');
    expect(
      existingIdOf(existing, { carrier: 'exchange', id: 'o1', side: 'tp' }),
    ).toBe('d-tp');
    expect(
      existingIdOf(existing, {
        carrier: 'platform',
        id: '00000000-0000-4000-8000-000000000001',
        side: 'sl',
      }),
    ).toBe('d-psl');
    expect(
      existingIdOf(existing, { carrier: 'plan', id: 'o1', side: 'sl' }),
    ).toBeUndefined();
  });

  test('cancel only this one: the rest go into the target as is; no naked-position warning when an SL remains', () => {
    const plan = planLegCancel({
      seed: { drafts: [tp, sl, psl], existing },
      leg: {
        carrier: 'platform',
        id: '00000000-0000-4000-8000-000000000001',
        side: 'sl',
      },
      exchange: 'okx',
      breakevenOn: false,
      tpFilled: false,
      ctx,
      grid: { qtyDp: 4, lotSize: 0.0001 },
    });
    expect(plan).toMatchObject({
      kind: 'ok',
      removed: ['d-psl'],
      pair: false,
      leavesNoStopLoss: false,
    });
    if (plan.kind === 'ok')
      expect(plan.drafts.map((d) => d.id)).toEqual(['d-tp', 'd-sl']);
  });

  test('the two Bitget attached legs are one order: canceling one puts the other into the cancel list too', () => {
    const plan = planLegCancel({
      seed: { drafts: [tp, sl], existing },
      leg: { carrier: 'exchange', id: 'o1', side: 'tp' },
      exchange: 'bitget',
      breakevenOn: false,
      tpFilled: false,
      ctx,
      grid: { qtyDp: 4, lotSize: 0.0001 },
    });
    expect(plan).toMatchObject({
      kind: 'ok',
      pair: true,
      leavesNoStopLoss: true,
    });
    if (plan.kind === 'ok')
      expect([...plan.removed].sort()).toEqual(['d-sl', 'd-tp']);
  });

  test('canceling the last SL: warns about a naked position, breakeven turns off with it', () => {
    // A TP of half the position: breakeven needs one that doesn't close
    // everything, so with a 100% TP the set never carried it to drop
    const halfTp = { ...tp, qty: '0.5' };
    const plan = planLegCancel({
      seed: { drafts: [halfTp, psl], existing },
      leg: {
        carrier: 'platform',
        id: '00000000-0000-4000-8000-000000000001',
        side: 'sl',
      },
      exchange: 'okx',
      breakevenOn: true,
      tpFilled: false,
      ctx,
      grid: { qtyDp: 4, lotSize: 0.0001 },
    });
    expect(plan).toMatchObject({
      kind: 'ok',
      leavesNoStopLoss: true,
      breakeven: false,
      breakevenDropped: true,
    });
  });

  test('canceling a TP on a position that never had an SL: does not say "no SL after canceling"', () => {
    const plan = planLegCancel({
      seed: {
        drafts: [tp],
        existing: {
          'd-tp': ex(tp, {
            type: 'existing',
            carrier: 'plan',
            planOrderId: 'p1',
            seen,
          }),
        },
      },
      leg: { carrier: 'plan', id: 'p1', side: 'tp' },
      exchange: 'bitget',
      breakevenOn: false,
      tpFilled: false,
      ctx,
      grid: { qtyDp: 4, lotSize: 0.0001 },
    });
    expect(plan).toMatchObject({ kind: 'ok', leavesNoStopLoss: false });
  });

  test('not found / cannot be canceled alone', () => {
    expect(
      planLegCancel({
        seed: { drafts: [], existing: {} },
        leg: { carrier: 'plan', id: 'x', side: 'tp' },
        exchange: 'okx',
        breakevenOn: false,
        tpFilled: false,
        ctx,
        grid: { qtyDp: 4, lotSize: 0.0001 },
      }).kind,
    ).toBe('not_found');
  });
});

describe('legCancellable', () => {
  test('plan orders and platform legs can always be canceled; exchange attached legs depend on the exchange', () => {
    expect(
      legCancellable({ carrier: 'plan', id: 'x', side: 'sl' }, 'deribit'),
    ).toBe(true);
    expect(
      legCancellable({ carrier: 'platform', id: 'x', side: 'sl' }, 'deribit'),
    ).toBe(true);
    expect(
      legCancellable({ carrier: 'exchange', id: 'x', side: 'sl' }, 'okx'),
    ).toBe(true);
    expect(
      legCancellable({ carrier: 'exchange', id: 'x', side: 'sl' }, 'deribit'),
    ).toBe(false);
  });
});

/**
 * #1429: the success toast of an accepted × cancel says what the touched side
 * has left uncovered. Language under bun test is always en (apps/web
 * AGENTS.md), so the sentences are compared as whole strings
 */
describe('cancelCoverageNotes', () => {
  const tier = (id: string, side: 'tp' | 'sl', qty: string) =>
    newRule(side, 'fixed', {
      id,
      trigger: side === 'tp' ? '110' : '90',
      qty,
    });
  const tp1 = tier('t1', 'tp', '0.5');
  const tp2 = tier('t2', 'tp', '0.5');
  const sl1 = tier('s1', 'sl', '1');

  test('one of two 50% TP tiers canceled: 50% of the position is left without TP', () => {
    const notes = cancelCoverageNotes({
      before: [tp1, tp2, sl1],
      plan: { removed: ['t1'], drafts: [tp2, sl1] },
      ctx,
    });
    expect(notes).toEqual(['50% of the position has no take-profit']);
    expect(cancelToastText(notes)).toBe(
      'Protection updated; 50% of the position has no take-profit',
    );
  });

  test('the side is empty afterwards: says so, same meaning as the last-SL confirm', () => {
    expect(
      cancelCoverageNotes({
        before: [tp1, sl1],
        plan: { removed: ['s1'], drafts: [tp1] },
        ctx,
      }),
    ).toEqual(['this position now has no stop-loss']);
  });

  test('an exchange leg without a size counts as the whole position: nothing left uncovered, nothing said', () => {
    const whole = draftOf(
      {
        carrier: 'exchange',
        leg: {
          leg: 'takeProfit',
          orderId: 'o9',
          triggerPrice: '120',
          source: 'mark',
          execution: 'market',
        },
      },
      ctx,
    );
    expect(
      cancelCoverageNotes({
        before: [whole, tp2],
        plan: { removed: ['t2'], drafts: [whole] },
        ctx,
      }),
    ).toEqual([]);
    expect(cancelToastText([])).toBe('Protection updated');
  });

  test('a remaining leg with an unreadable size: no share sentence, never a guess', () => {
    const unknown = tier('t3', 'tp', '');
    expect(
      cancelCoverageNotes({
        before: [tp1, unknown],
        plan: { removed: ['t1'], drafts: [unknown] },
        ctx,
      }),
    ).toEqual([]);
    // Unreadable position size: same
    expect(
      cancelCoverageNotes({
        before: [tp1, tp2],
        plan: { removed: ['t1'], drafts: [tp2] },
        ctx: { ...ctx, qty: Number.NaN },
      }),
    ).toEqual([]);
  });

  test('Bitget attached pair canceled together: each side reported on its own, TP first', () => {
    const quarter = tier('t4', 'tp', '0.25');
    const notes = cancelCoverageNotes({
      before: [sl1, tp1, quarter],
      plan: { removed: ['s1', 't1'], drafts: [quarter] },
      ctx,
    });
    expect(cancelToastText(notes)).toBe(
      'Protection updated; 75% of the position has no take-profit; this position now has no stop-loss',
    );
  });

  test('share is truncated, and float noise does not knock a whole percent down', () => {
    const c = { ...ctx, qty: 0.3 };
    expect(
      cancelCoverageNotes({
        before: [tier('a', 'tp', '0.06'), tier('b', 'tp', '0.24')],
        plan: { removed: ['a'], drafts: [tier('b', 'tp', '0.24')] },
        ctx: c,
      }),
    ).toEqual(['20% of the position has no take-profit']);
    expect(
      cancelCoverageNotes({
        before: [tier('a', 'tp', '0.2'), tier('b', 'tp', '0.1')],
        plan: { removed: ['a'], drafts: [tier('b', 'tp', '0.1')] },
        ctx: c,
      }),
    ).toEqual(['66.66% of the position has no take-profit']);
  });
});
