import { describe, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { useState } from 'react';
import { t } from '../../i18n';
import {
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  type RuleScale,
  type RuleSide,
} from '../../lib/position-tpsl-rules';
import { setupDom, typeInto } from '../../test/dom';
import { PositionTpslEditor } from './position-tpsl-editor';

/**
 * The basis value cell (ROE / % change / PnL) defaults to `-` on SL legs.
 *
 * This cell derives direction from the sign (positive = favorable), so an
 * SL filled with `10` out of TP habit would be placed at +10% profit. The
 * `-` is display-only: the draft's `pct` is still an empty string; once the
 * user deletes it, it isn't added back (a profit-locking SL is legitimate).
 */

setupDom();

const CTX: PositionCtx = { entry: 100, lev: 10, qty: 1, long: true };

function Harness(props: {
  side: RuleSide;
  scale?: RuleScale;
  /** Locks the trigger-related cells (read-only display) */
  locked?: boolean;
  onRules?: (r: PositionRuleDraft[]) => void;
}) {
  const rel = props.scale === 'relative';
  const [rules, setRules] = useState<PositionRuleDraft[]>([
    newRule(props.side, 'fixed', {
      id: 'r1',
      open: true,
      ...(rel ? { src: 'premium', basis: 'change' } : {}),
    }),
  ]);
  return (
    <PositionTpslEditor
      rules={rules}
      ctx={CTX}
      base='BTC'
      quote='USDT'
      priceDp={2}
      {...(rel ? { scale: 'relative', limitMode: 'offsetPct' } : {})}
      sources={rel ? ['premium'] : ['mark']}
      kinds={['fixed']}
      addKinds={['fixed']}
      sides={[props.side]}
      {...(props.locked ? { locksOf: () => ({ trigger: true }) } : {})}
      onChange={(next) => {
        setRules(next);
        props.onRules?.(next);
      }}
    />
  );
}

/**
 * The cell right of the basis dropdown: the only input in the card whose
 * placeholder is "—" and that's immediately followed by %
 */
function pctInput(container: HTMLElement): HTMLInputElement {
  const inputs = [...container.querySelectorAll('input')];
  const el = inputs.find(
    (i) => i.nextElementSibling?.textContent === '%' && i.placeholder === '—',
  );
  if (!el) throw new Error('找不到口径值输入框');
  return el;
}

describe('SL basis values default to a minus sign', () => {
  test('empty SL shows `-`, TP does not', () => {
    const sl = render(<Harness side='sl' />);
    expect(pctInput(sl.container).value).toBe('-');
    sl.unmount();
    const tp = render(<Harness side='tp' />);
    expect(pctInput(tp.container).value).toBe('');
  });

  /**
   * Issue #482: `-` is an input default; a read-only cell has no "type a
   * number next", so showing it there is a fake value
   */
  test('a locked SL field shows no `-`, only the placeholder', () => {
    const sl = render(<Harness side='sl' locked />);
    const el = pctInput(sl.container);
    expect(el.readOnly).toBe(true);
    expect(el.value).toBe('');
  });

  test('typing digits after `-` gives a negative number, the trigger price lands on the loss side', () => {
    let last: PositionRuleDraft[] = [];
    const { container } = render(
      <Harness side='sl' onRules={(r) => (last = r)} />,
    );
    typeInto(pctInput(container), '-20');
    expect(pctInput(container).value).toBe('-20');
    expect(last[0]?.pct).toBe('-20');
    // 10× long, ROE −20% ≈ price −2%
    expect(last[0]?.trigger).toBe('98');
  });

  test('with the cursor before `-`, typing gives `5-` and is normalized to `-5`', () => {
    let last: PositionRuleDraft[] = [];
    const { container } = render(
      <Harness side='sl' onRules={(r) => (last = r)} />,
    );
    typeInto(pctInput(container), '5-');
    expect(last[0]?.pct).toBe('-5');
  });

  test('once the user deletes the `-` it is not added back, positive numbers allowed', () => {
    let last: PositionRuleDraft[] = [];
    const { container } = render(
      <Harness side='sl' onRules={(r) => (last = r)} />,
    );
    typeInto(pctInput(container), '');
    expect(pctInput(container).value).toBe('');
    typeInto(pctInput(container), '20');
    expect(last[0]?.pct).toBe('20');
    expect(last[0]?.trigger).toBe('102');
  });
});

/**
 * Option "自定义" (Custom) uses relative mode: that cell is an unsigned
 * magnitude (`pct` must be > 0; direction comes from TP/SL), so the signed
 * input above can't be reused. The SL just shows an undeletable `−` in
 * front so both sides read alike, while a positive number is still stored
 * underneath — entering `-30` on this form counts as incomplete.
 */
describe('option custom (relative tier): SL has a fixed − prefix', () => {
  /**
   * The cell's label position holds the "按涨跌幅 / 按价格" (By % change / By
   * price) dropdown (Issue #492), so the only text label left is the
   * screen-reader aria-label — query by it.
   */
  const relInput = (container: HTMLElement): HTMLInputElement => {
    const el = container.querySelector<HTMLInputElement>(
      `input[aria-label="${t('tpsl-trigger-distance')}"]`,
    );
    if (!el) throw new Error('找不到触发涨跌幅输入框');
    return el;
  };
  const prefixOf = (input: HTMLInputElement) =>
    input.previousElementSibling?.textContent ?? null;

  test('SL has a −, TP does not', () => {
    const sl = render(<Harness side='sl' scale='relative' />);
    expect(prefixOf(relInput(sl.container))).toBe('−');
    sl.unmount();
    const tp = render(<Harness side='tp' scale='relative' />);
    // TP has no −: immediately before the input is the entry-mode dropdown
    // (the Radix Select trigger; its displayed text can't be read under
    // happy-dom — closed-state options render into a portal, not mounted)
    expect(
      relInput(tp.container).previousElementSibling?.getAttribute('role'),
    ).toBe('combobox');
  });

  test('the entered value is still positive, the − does not go into pct', () => {
    let last: PositionRuleDraft[] = [];
    const { container } = render(
      <Harness side='sl' scale='relative' onRules={(r) => (last = r)} />,
    );
    typeInto(relInput(container), '30');
    expect(last[0]?.pct).toBe('30');
    expect(relInput(container).value).toBe('30');
    expect(prefixOf(relInput(container))).toBe('−');
  });
});

/**
 * Relative mode "按价格" (By price) (Issue #492): that cell takes an
 * absolute price, no %, and SL has no − either (prices have no direction
 * prefix); the entered number goes into `trigger`. The toggle dropdown
 * itself can't be opened under happy-dom (the Radix portal isn't mounted),
 * so only each state's look and write-back are checked.
 */
describe('option custom (relative tier): entered by price', () => {
  function PriceHarness(props: {
    side: RuleSide;
    onRules?: (r: PositionRuleDraft[]) => void;
  }) {
    const [rules, setRules] = useState<PositionRuleDraft[]>([
      newRule(props.side, 'fixed', {
        id: 'r1',
        open: true,
        src: 'premium',
        basis: 'change',
        byPrice: true,
      }),
    ]);
    return (
      <PositionTpslEditor
        rules={rules}
        ctx={CTX}
        base='BTC'
        quote='USDT'
        priceDp={2}
        scale='relative'
        limitMode='offsetPct'
        sources={['premium']}
        kinds={['fixed']}
        addKinds={['fixed']}
        sides={[props.side]}
        onChange={(next) => {
          setRules(next);
          props.onRules?.(next);
        }}
      />
    );
  }
  const priceInput = (container: HTMLElement): HTMLInputElement => {
    const el = container.querySelector<HTMLInputElement>(
      `input[aria-label="${t('positions-trigger-price')}"]`,
    );
    if (!el) throw new Error('找不到触发价输入框');
    return el;
  };

  test('shows the "Trigger price" field: the dropdown reads "By price", no % suffix, and no − on the SL either', () => {
    const { container } = render(<PriceHarness side='sl' />);
    const input = priceInput(container);
    // Immediately before is the entry-mode dropdown (not −); no % suffix after
    expect(input.previousElementSibling?.getAttribute('role')).toBe('combobox');
    expect(input.nextElementSibling).toBeNull();
    expect(
      container.querySelector(
        `input[aria-label="${t('tpsl-trigger-distance')}"]`,
      ),
    ).toBeNull();
  });

  test('the entered number goes into trigger, pct is only a display value converted from the anchor', () => {
    let last: PositionRuleDraft[] = [];
    const { container } = render(
      <PriceHarness side='tp' onRules={(r) => (last = r)} />,
    );
    typeInto(priceInput(container), '130');
    expect(last[0]?.trigger).toBe('130');
    expect(last[0]?.byPrice).toBe(true);
    // CTX.entry = 100: 130 is 30% from the anchor
    expect(last[0]?.pct).toBe('30');
  });
});
