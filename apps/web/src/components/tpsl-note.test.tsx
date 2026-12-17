import { describe, expect, test } from 'bun:test';
import { render, within } from '@testing-library/react';
import { t } from '../i18n';
import { breakevenFloorExplain } from '../lib/breakeven-floor-hint';
import { setupDom } from '../test/dom';
import { fixedLegNoteText, TpslNote } from './tpsl-note';

/**
 * #440: platform legs attached to **unfilled orders** are not protection for
 * this position.
 *
 * Prod instance: the position had no stop-loss at all, yet the panel drew
 * "6 档保护" (6 protection levels) because 3 resting limit orders each carried
 * 2 SL levels. The server now buckets them into `platformTpslAwaiting`; this
 * locks the two display-side rules: they must not overwrite "未设止盈止损"
 * (No TP/SL set); when other protection exists they're only a footnote and
 * stay out of the price segment.
 */

setupDom();

describe('TpslNote: legs waiting to go live are only a footnote, not protection', () => {
  test('position has no live protection → still says "No TP/SL set", with the count of legs waiting to go live', () => {
    const { container } = render(
      <TpslNote legs={[]} platformLegs={[]} planLegs={[]} awaitingCount={6} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(t('tpsl-no-tp-sl-set'));
    expect(text).toContain(
      t('tpsl-count-more-take-effect-once-their', { count: 6 }),
    );
  });

  test('live platform legs → the price section reports only them, waiting legs go in a separate section', () => {
    const { container } = render(
      <TpslNote
        legs={[]}
        platformLegs={[{ leg: 'stopLoss', triggerPrice: '0.4573' }]}
        awaitingCount={2}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain(t('tpsl-no-tp-sl-set'));
    expect(text).toContain('0.4573');
    expect(text).toContain(
      t('tpsl-count-more-take-effect-once-their-orders', { count: 2 }),
    );
  });

  test('no waiting legs → word-for-word identical to before the change (no extra footnote)', () => {
    const { container } = render(<TpslNote legs={[]} awaitingCount={0} />);
    expect(container.textContent).toBe(t('tpsl-no-tp-sl-set'));
  });
});

/**
 * #1488: the breakeven backstop is its own segment, never folded into the
 * platform "SL" price — dormant it says "active after the first take-profit"
 * (no price), armed it shows its line.
 */
describe('TpslNote: breakeven backstop segment', () => {
  const user = [
    { leg: 'takeProfit' as const, triggerPrice: '110' },
    { leg: 'stopLoss' as const, triggerPrice: '95' },
  ];

  test('dormant → name + "active after the first take-profit", the platform SL still reports only the user stop', () => {
    const { container } = render(
      <TpslNote legs={[]} platformLegs={user} backstops={[{}]} tick='0.1' />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(
      `${t('tpsl-breakeven-backstop')} ${t('tpsl-breakeven-backstop-dormant')}`,
    );
    expect(text).toContain(
      t('tpsl-hoko-tp-v0-sl-v1', { v0: '110.0', v1: '95.0' }),
    );
  });

  test('armed → name + its price', () => {
    const { container } = render(
      <TpslNote
        legs={[]}
        platformLegs={user}
        backstops={[{ effectiveTriggerPrice: '100.2' }]}
        tick='0.1'
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(`${t('tpsl-breakeven-backstop')} 100.2`);
    expect(text).not.toContain(t('tpsl-breakeven-backstop-dormant'));
  });

  test('no backstop → no segment', () => {
    const { container } = render(
      <TpslNote legs={[]} platformLegs={user} tick='0.1' />,
    );
    expect(container.textContent).not.toContain(t('tpsl-breakeven-backstop'));
  });
});

/**
 * #1511: a stop the breakeven floor holds shows the floor in effect and the
 * user's own price — two numbers, so an amend past the floor doesn't read as
 * "didn't take". #1536: the summary itself only tags the floor; the user's
 * price and the explanation open from the ⓘ after the note (hover or tap).
 */
describe('TpslNote: breakeven floor in effect', () => {
  const sl = {
    leg: 'stopLoss' as const,
    triggerPrice: '95',
    effectiveTriggerPrice: '100.1',
  };
  test('floor known and in effect → floor tag; the user price in the ⓘ', () => {
    const { container } = render(
      <TpslNote
        legs={[]}
        platformLegs={[{ ...sl, breakevenFloorPrice: '100.1' }]}
        tick='0.1'
      />,
    );
    expect(container.textContent).toContain(
      t('tpsl-floor-break-even-floor', { floor: '100.1' }),
    );
    expect(container.textContent).not.toContain('95.0');
    expect(
      within(container).getByLabelText(t('order-about-field')),
    ).toBeTruthy();
    // Radix doesn't mount the tooltip content under happy-dom; its text is
    // what the ⓘ is given
    expect(
      fixedLegNoteText({ ...sl, breakevenFloorPrice: '100.1' }, '0.1').tip,
    ).toBe(breakevenFloorExplain('100.1', '95.0'));
  });

  test('legacy row (no floor field) → same tag, explained without a user price', () => {
    const { container } = render(
      <TpslNote legs={[]} platformLegs={[sl]} tick='0.1' />,
    );
    expect(container.textContent).toContain(
      t('tpsl-floor-break-even-floor', { floor: '100.1' }),
    );
    expect(fixedLegNoteText(sl, '0.1').tip).toBe(
      breakevenFloorExplain('100.1'),
    );
  });

  test('no floor → no ⓘ', () => {
    const { container } = render(
      <TpslNote
        legs={[]}
        platformLegs={[{ leg: 'stopLoss', triggerPrice: '95' }]}
        tick='0.1'
      />,
    );
    expect(within(container).queryByLabelText(t('order-about-field'))).toBe(
      null,
    );
  });
});
