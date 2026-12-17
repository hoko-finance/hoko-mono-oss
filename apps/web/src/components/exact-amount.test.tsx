import { describe, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { ExactAmount } from '@/components/exact-amount';
import { fmtExactUsd, fmtSignedUsd, fmtUsd } from '@/lib/perp-format';
import { setupDom } from '../test/dom';

setupDom();

/**
 * Review stats carry 8 decimals; the page truncates to cents and reveals the
 * rest on hover / tap (2026-12-06: +0.00315086 USD showed as +$0.00).
 */
describe('fmtExactUsd', () => {
  test('keeps every digit the server sent, grouped like fmtUsd', () => {
    expect(fmtExactUsd('0.00315086', { signed: true })).toBe('+$0.00315086');
    expect(fmtExactUsd('-1234.56789012', { signed: true })).toBe(
      '-$1,234.56789012',
    );
    expect(fmtExactUsd('1630')).toBe('$1,630.00');
    expect(fmtExactUsd('2.5')).toBe('$2.50');
  });

  test('zero is never negative; garbage is a dash', () => {
    expect(fmtExactUsd('-0', { signed: true })).toBe('+$0.00');
    expect(fmtExactUsd('1e-7')).toBe('—');
    expect(fmtExactUsd(undefined)).toBe('—');
  });

  test('equals the truncated form exactly when there is nothing more to show', () => {
    for (const v of ['1630', '-12.3', '0', '1234567.89']) {
      expect(fmtExactUsd(v, { signed: true })).toBe(fmtSignedUsd(v));
      expect(fmtExactUsd(v.replace('-', ''))).toBe(fmtUsd(v.replace('-', '')));
    }
  });
});

describe('ExactAmount', () => {
  test('plain text without a trigger when display and exact agree', () => {
    const { container } = render(
      <ExactAmount display='+$1,630.00' exact='+$1,630.00' />,
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe('+$1,630.00');
  });

  test('a focusable trigger showing the truncated value when they differ', () => {
    const v = '0.00315086';
    const { container } = render(
      <ExactAmount
        display={fmtSignedUsd(v)}
        exact={fmtExactUsd(v, { signed: true })}
      />,
    );
    const button = container.querySelector('button');
    expect(button?.textContent).toBe('+$0.00');
    expect(button?.getAttribute('type')).toBe('button');
  });
});
