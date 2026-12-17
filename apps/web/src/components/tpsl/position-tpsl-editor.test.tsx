import { describe, expect, test } from 'bun:test';
import { render, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { t } from '../../i18n';
import {
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  type RuleScale,
  type RuleSide,
  type RuleSource,
} from '../../lib/position-tpsl-rules';
import { fmtPrice } from '../../lib/price-format';
import { setupDom } from '../../test/dom';
import { PositionTpslEditor } from './position-tpsl-editor';

/**
 * Regression lock for the rule card's **relative mode**
 * (`scale='relative'`, Issue #325).
 *
 * Since option "自定义" (Custom) TP/SL switched to this card, both modes
 * share one component: absolute mode takes trigger price + coin size (all
 * perp entry points, option amend of managed legs); relative mode takes
 * magnitude % + ratio % (option custom — what's submitted is the
 * percentage; the server anchors it on each opening order's own average
 * fill price only when placing).
 *
 * Three things visible only at the component layer:
 *
 * 1. **Relative mode doesn't show the "触发价" (Trigger price) cell**.
 *    Showing it would ask the user for a number this form can't submit at
 *    all; and the position bulk-attach entry point has no anchor at all
 *    (N orders, each with its own average fill price), so nothing could
 *    convert an entered price back into a percentage.
 * 2. **Relative mode's expected PnL is signed**. The magnitude is unsigned;
 *    the sign comes from TP/SL. Missing it, the SL card prints a green
 *    "+30%" — this one was caught by review testing, and cases with only
 *    `sides=['tp']` can't see it at all.
 * 3. **Absolute mode is unchanged, word for word**. This check guards that
 *    "adding a mode to a shared component" didn't also change the six perp
 *    entry points — pure-function tests can't catch it, since what goes
 *    wrong is which cells the component renders.
 */

setupDom();

const CTX: PositionCtx = { entry: 0.05, lev: 1, qty: 2, long: true };

function renderEditor(
  rules: PositionRuleDraft[],
  scale: RuleScale,
  ctx: PositionCtx = CTX,
  sides: RuleSide[] = ['tp'],
  extra: Partial<ComponentProps<typeof PositionTpslEditor>> = {},
) {
  const { container } = render(
    <PositionTpslEditor
      rules={rules}
      ctx={ctx}
      base='BTC'
      quote='USD'
      priceDp={4}
      scale={scale}
      sources={['premium']}
      kinds={['fixed']}
      addKinds={['fixed']}
      sides={sides}
      limitMode='offsetPct'
      onChange={() => undefined}
      {...extra}
    />,
  );
  return { q: within(container), container };
}

/**
 * The full string of the "预期收益 x USD（y%）" (Expected PnL x USD (y%))
 * line (don't use toContain: the sign is exactly what's being checked)
 */
const pnlLine = (pnl: string, roi: string) =>
  t('tpsl-expected-pnl-pnl-quote-roi', { pnl, quote: 'USD', roi });

const relRule = (init: Partial<PositionRuleDraft> = {}) =>
  newRule('tp', 'fixed', {
    id: 'r1',
    src: 'premium',
    basis: 'change',
    pct: '30',
    qty: '100',
    exec: 'market',
    open: true,
    ...init,
  });

describe('relative tier: enter a move and a ratio, not an absolute price', () => {
  test('shows a "Trigger change %" field instead of the "Trigger price" field', () => {
    const { q } = renderEditor([relRule()], 'relative');
    expect(q.queryByLabelText(t('positions-trigger-price'))).toBeNull();
    // The label position holds the "按涨跌幅 / 按价格" (By % change / By price)
    // dropdown (#492), so the cell's name is only its aria-label; happy-dom
    // can't read the dropdown's displayed text (closed-state options render
    // into a portal), so only check that it's there
    const input = q.getByLabelText(t('tpsl-trigger-distance'));
    expect(input.previousElementSibling?.getAttribute('role')).toBe('combobox');
  });

  test('the close field is a ratio (unit %), not a coin qty', () => {
    const { q } = renderEditor([relRule()], 'relative');
    expect(q.getByText(t('positions-share-close'))).toBeTruthy();
    expect(q.queryByText(t('option-close-size'))).toBeNull();
    expect(q.queryByText('BTC')).toBeNull();
  });

  test('the allocated amount in the group header is scored against 100%, not the position size (still 100 / 100 % with a 2 BTC position)', () => {
    const { q } = renderEditor([relRule({ qty: '60' })], 'relative');
    expect(q.getByText('60 / 100 %')).toBeTruthy();
  });

  test('ratio above 100 shows an over-allocation hint (the bound is the ratio, not ctx.qty)', () => {
    const { q } = renderEditor([relRule({ qty: '120' })], 'relative');
    expect(q.getByText(t('tpsl-share-close-cannot-exceed-100'))).toBeTruthy();
    expect(
      q.getByText(t('tpsl-allocated-share-exceeds-100-excess-not')),
    ).toBeTruthy();
  });

  /**
   * Relative mode's `pct` is an **unsigned magnitude**; direction comes from
   * "TP on the favorable side, SL on the adverse side" (same as the server's
   * `planRulesToSpecs` and `crossTriggerPrice`'s `legSign`). Missing this
   * sign when converting to a trigger price, `triggerFromPct` looks only at
   * `ctx.long` and converts the SL toward the favorable side too — the card
   * prints a green +0.03 (+30%) on a "下跌 30% 平仓" (Close on 30% drop) SL,
   * while the summary line right next to it says "下跌" (drop): the two
   * numbers contradict each other on the spot.
   *
   * Anchor 0.05 × 2 contracts: TP +30% → 0.065, gains 0.03; SL −30% →
   * 0.035, loses 0.03.
   */
  test('the expected return of the SL is a **loss**: −0.03 USD (−30%), not +0.03', () => {
    const { q } = renderEditor(
      [relRule({ id: 'sl1', side: 'sl' })],
      'relative',
      CTX,
      ['sl'],
    );
    expect(q.getByText(pnlLine('-0.03', '-30.00'))).toBeTruthy();
    expect(q.queryByText(pnlLine('0.03', '30.00'))).toBeNull();
  });

  test('the TP side is still a gain: +0.03 USD (+30%)', () => {
    const { q } = renderEditor([relRule()], 'relative');
    expect(q.getByText(pnlLine('0.03', '30.00'))).toBeTruthy();
  });

  test('without an anchor it does not promise an expected return once filled in — the average fill price differs per order', () => {
    const { q } = renderEditor([relRule()], 'relative', {
      entry: 0,
      lev: 1,
      qty: 0,
      long: true,
    });
    expect(
      q.getByText(t('tpsl-each-opening-order-has-own-average')),
    ).toBeTruthy();
  });
});

describe('absolute tier (default) unchanged word for word', () => {
  test('still trigger price + close qty (coin qty)', () => {
    const { q } = renderEditor(
      [
        newRule('tp', 'fixed', {
          id: 'r1',
          src: 'premium',
          basis: 'change',
          trigger: '0.08',
          qty: '1',
          open: true,
        }),
      ],
      'absolute',
    );
    expect(q.getByText(t('positions-trigger-price'))).toBeTruthy();
    expect(q.getByText(t('option-close-size'))).toBeTruthy();
    expect(q.queryByText(t('tpsl-trigger-distance'))).toBeNull();
    // Allocated is scored against position size
    expect(q.getByText('1 / 2 BTC')).toBeTruthy();
  });
});

/**
 * An absolute-mode fixed rule (the shape of the perp "自定义规则" (Custom
 * rules) entry point)
 */
const absRule = (init: Partial<PositionRuleDraft> = {}) =>
  newRule('tp', 'fixed', {
    id: 'a1',
    src: 'premium',
    basis: 'change',
    trigger: '0.08',
    qty: '1',
    exec: 'market',
    open: true,
    ...init,
  });

/**
 * The second track for close size: entered as a percentage of the position
 * (`allowQtyPct`).
 *
 * Two things visible only at the component layer:
 * 1. **Enabled per entry point** — entry points not passing that prop
 *    shouldn't even show the selector (their submit doesn't convert, so
 *    "50" would be sent as 50 coins);
 * 2. The percentage track's **unit, upper bound and summary** must all
 *    switch: the suffix becomes %, the upper bound becomes 100, while the
 *    summary and "已分配" (Allocated) still print the converted coin size —
 *    that's the number that gets placed.
 */
describe('percentage track for close qty (allowQtyPct)', () => {
  test('entry points without allowQtyPct: no track selector, still a labeled coin qty input', () => {
    const { q } = renderEditor([absRule()], 'absolute');
    expect(q.getByText(t('option-close-size'))).toBeTruthy();
    expect(q.queryByText(t('tpsl-size'))).toBeNull();
    expect(q.queryByText(t('tpsl-percent'))).toBeNull();
  });

  test('once enabled the default is still by qty: unit is the coin, value unchanged', () => {
    const { q } = renderEditor([absRule()], 'absolute', CTX, ['tp'], {
      allowQtyPct: true,
    });
    expect(q.getByLabelText(t('option-close-size'))).toBeTruthy();
    expect(q.queryByLabelText(t('positions-share-close'))).toBeNull();
    expect(q.getByText('BTC')).toBeTruthy();
    expect(q.getByText('1 / 2 BTC')).toBeTruthy();
  });

  test('percentage track: unit becomes %, allocated and summary print the converted coin qty (50% of a 2 BTC position = 1)', () => {
    const { q } = renderEditor(
      [absRule({ qty: '50', qtyPct: true })],
      'absolute',
      CTX,
      ['tp'],
      { allowQtyPct: true },
    );
    expect(q.getByLabelText(t('positions-share-close'))).toBeTruthy();
    // Allocated is scored by converted coin size: printing 50 would mean the
    // ratio was added as a coin size
    expect(q.getByText('1 / 2 BTC')).toBeTruthy();
    expect(
      q.getByText(
        t('tpsl-v0-base-converted-from-current-position', {
          v0: 1,
          base: 'BTC',
        }),
      ),
    ).toBeTruthy();
  });

  test('the bound of the percentage track is 100, not the position size (120% is blocked, 1.5 coins is not)', () => {
    const { q } = renderEditor(
      [absRule({ qty: '120', qtyPct: true })],
      'absolute',
      CTX,
      ['tp'],
      { allowQtyPct: true },
    );
    expect(q.getByText(t('tpsl-share-close-cannot-exceed-100'))).toBeTruthy();
    expect(q.queryByText(t('tpsl-exceeds-position-size'))).toBeNull();
    const plain = renderEditor(
      [absRule({ qty: '1.5' })],
      'absolute',
      CTX,
      ['tp'],
      { allowQtyPct: true },
    );
    expect(
      plain.q.queryByText(t('tpsl-share-close-cannot-exceed-100')),
    ).toBeNull();
    expect(plain.q.queryByText(t('tpsl-exceeds-position-size'))).toBeNull();
  });

  test('no selector when there is no position size to convert from (nothing entered there could become a coin qty)', () => {
    const { q } = renderEditor(
      [absRule()],
      'absolute',
      { ...CTX, qty: 0 },
      ['tp'],
      { allowQtyPct: true },
    );
    expect(q.getByText(t('option-close-size'))).toBeTruthy();
    expect(q.queryByText(t('tpsl-size'))).toBeNull();
  });
});

/**
 * With limit, the basis cell gets an ⓘ: that cell is another way of
 * writing the **trigger price** (two-way bound to it), while a limit order
 * fills at the order price — the two numbers differ, and reading PnL off
 * the basis cell would overestimate it. With market they coincide, so it
 * doesn't take those 14px.
 *
 * The check counts "how many ⓘ in the card": the tip text only enters the
 * DOM on hover / click (Radix's TooltipContent), untestable at this layer,
 * and the icon itself is exactly what's being added. The source is fixed to
 * the perp mark price: the four option sources carry their own descriptions
 * (`tipOf`) and also render an ⓘ; using one as the baseline would make this
 * check count from 1 to 2, effectively not counting this one.
 */
// Issue #449: the ⓘ moved from the basis cell (the ROE tail) to the limit
// cell — the cause is "limit was selected", not the basis. The count is still
// "market 0 / limit 1"; one more would mean it's in both places
describe('the limit price field gets an ⓘ when limit', () => {
  const infoCount = (el: HTMLElement) =>
    el.querySelectorAll('svg.lucide-info').length;
  const perp = { sources: ['mark'] satisfies RuleSource[] as RuleSource[] };
  const perpRule = (init: Partial<PositionRuleDraft> = {}) =>
    absRule({ src: 'mark', ...init });

  test('none for market, one for limit', () => {
    const market = renderEditor([perpRule()], 'absolute', CTX, ['tp'], {
      ...perp,
    });
    expect(infoCount(market.container)).toBe(0);
    const limit = renderEditor(
      [perpRule({ exec: 'limit', limit: '1' })],
      'absolute',
      CTX,
      ['tp'],
      { ...perp },
    );
    expect(infoCount(limit.container)).toBe(1);
  });

  test('mixed-basis leg + absolute order price: nothing to say, no empty bubble', () => {
    const { container } = renderEditor(
      [perpRule({ exec: 'limit', limit: '1' })],
      'absolute',
      CTX,
      ['tp'],
      {
        ...perp,
        limitMode: 'price',
        factsOf: () => ({ anchored: false }),
      },
    );
    expect(infoCount(container)).toBe(0);
  });

  test('concession track: a mixed-basis leg must also explain that this field is the concession', () => {
    const { container } = renderEditor(
      [perpRule({ exec: 'limit', limit: '1' })],
      'absolute',
      CTX,
      ['tp'],
      {
        ...perp,
        limitMode: 'offsetPct',
        factsOf: () => ({ anchored: false }),
      },
    );
    expect(infoCount(container)).toBe(1);
  });
});

/**
 * #225: the trailing rule's "硬止损收益率" (Hard-stop ROE) cell. Enabled per
 * entry point (only entry points whose submit goes through a standalone
 * tracking order pass `allowHardStop`); once enabled it states in place "≈
 * price, effective before and after activation", and turns red when past
 * the current price — the cell looks like just another optional parameter,
 * yet it's the only protection before activation.
 */
describe('hard stop-loss for trailing rules (allowHardStop, #225)', () => {
  const PERP: PositionCtx = { entry: 8000, lev: 3, qty: 1.2, long: true };
  const trailRule = (init: Partial<PositionRuleDraft> = {}) =>
    newRule('sl', 'trailing', {
      id: 't1',
      src: 'mark',
      pct: '30',
      cb: '3',
      qty: '1.2',
      exec: 'market',
      open: true,
      ...init,
    });
  const renderTrail = (
    rule: PositionRuleDraft,
    extra: Partial<ComponentProps<typeof PositionTpslEditor>> = {},
  ) =>
    renderEditor([rule], 'absolute', PERP, ['sl'], {
      sources: ['mark'],
      kinds: ['trailing'],
      addKinds: ['trailing'],
      ...extra,
    });

  test('entry points without allowHardStop: no such field', () => {
    const { q } = renderTrail(trailRule());
    expect(q.queryByText(t('tpsl-hard-stop-roe'))).toBeNull();
  });

  test('enabled but empty: shows the field with the "Optional" note', () => {
    const { q } = renderTrail(trailRule(), { allowHardStop: true });
    expect(q.getByText(t('tpsl-hard-stop-roe'))).toBeTruthy();
    expect(
      q.getByText(t('tpsl-optional-stop-also-holds-before-activation')),
    ).toBeTruthy();
  });

  test('filled in: the note becomes the converted price + "active before and after activation", and the summary includes it too', () => {
    const { q } = renderTrail(trailRule({ hardStopPct: '-15' }), {
      allowHardStop: true,
      refPrice: 8100,
    });
    const px = fmtPrice('7600', String(10 ** -4));
    expect(
      q.getByText(
        t('tpsl-price-active-before-after-activation', { price: px }),
      ),
    ).toBeTruthy();
    expect(
      q.getByText(
        `${t('tpsl-track-after-act-roe-close-qty', {
          act: '30',
          cb: '3%',
          qty: '1.2',
          base: 'BTC',
        })}${t('tpsl-hard-stop-price', { price: px })}`,
      ),
    ).toBeTruthy();
  });

  test('beyond the current price: highlighted red with "would close immediately once placed"', () => {
    const { q } = renderTrail(trailRule({ hardStopPct: '-15' }), {
      allowHardStop: true,
      refPrice: 7500,
    });
    expect(
      q.getByText(t('tpsl-already-past-current-price-placing-would')),
    ).toBeTruthy();
  });

  test('fixed rules have no such field even when enabled', () => {
    const { q } = renderEditor(
      [
        newRule('sl', 'fixed', {
          id: 'f1',
          src: 'mark',
          trigger: '7600',
          qty: '1.2',
          open: true,
        }),
      ],
      'absolute',
      PERP,
      ['sl'],
      { sources: ['mark'], allowHardStop: true },
    );
    expect(q.queryByText(t('tpsl-hard-stop-roe'))).toBeNull();
  });
});
