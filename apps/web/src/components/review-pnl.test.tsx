import { describe, expect, test } from 'bun:test';
import type { PositionHistoryRow } from '@hoko/schemas';
import { fireEvent, render, within } from '@testing-library/react';
import { RealizedPnlHintBody } from '@/components/realized-pnl';
import {
  fmtBreakdownUsd,
  PositionPnlValue,
  positionPnlBreakdown,
  positionPnlNote,
} from '@/components/review-pnl';
import { t } from '@/i18n';
import { fmtCcyAmount, fmtSignedUsd, fmtUsd } from '@/lib/perp-format';
import { setupDom } from '../test/dom';

setupDom();

/**
 * Realized PnL breakdown of a review position (#1286). The funding row has
 * three readings and each must be distinct: a known non-zero amount, a
 * known 0 (really paid none), and unknown — which must say "not included",
 * never print 0. Options have no funding row at all.
 */

const perp: PositionHistoryRow = {
  id: '00000000-0000-4000-8000-000000128601',
  exchange: 'bitget',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
  side: 'long',
  marginMode: 'isolated',
  simulated: false,
  qty: '0.0001',
  entryPrice: '81554.3',
  closePrice: '82844.8',
  openedAt: 0,
  closedAt: 297_000_000,
  holdingMs: 297_000_000,
  pnlBasis: 'attributed',
  realizedPnlUsd: '0.11505791',
  pnlParts: {
    closingPnl: '0.12905',
    fee: '-0.00660176',
    funding: '-0.00739033',
  },
  fundingIncluded: true,
  fundingSource: 'exchange',
  source: 'hoko',
  closes: [],
  notes: [],
};
const zero: PositionHistoryRow = {
  ...perp,
  realizedPnlUsd: '0.12244824',
  pnlParts: { closingPnl: '0.12905', fee: '-0.00660176', funding: '0' },
  fundingSource: 'ledger',
};
const unknown: PositionHistoryRow = {
  ...perp,
  realizedPnlUsd: '0.12244824',
  pnlParts: { closingPnl: '0.12905', fee: '-0.00660176' },
  fundingIncluded: false,
  fundingSource: 'unknown',
};

/** label → printed value, as the popover shows it */
function shown(r: PositionHistoryRow): Record<string, string> {
  const breakdown = positionPnlBreakdown(r);
  if (!breakdown) throw new Error('no breakdown');
  const { container } = render(
    <RealizedPnlHintBody breakdown={breakdown} format={fmtBreakdownUsd} />,
  );
  const cells = [...container.querySelectorAll('.grid > span')].map(
    (el) => el.textContent ?? '',
  );
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < cells.length; i += 2) {
    out[cells[i] as string] = cells[i + 1] as string;
  }
  return out;
}

describe('positionPnlBreakdown', () => {
  test('non-zero funding is a row with its amount; equation has three terms', () => {
    const rows = shown(perp);
    expect(rows[t('perp-funding')]).toBe(fmtBreakdownUsd('-0.00739033'));
    expect(rows[t('perp-closed-pnl')]).toBe(fmtBreakdownUsd('0.12905'));
    expect(rows[t('order-fee')]).toBe(fmtBreakdownUsd('-0.00660176'));
    expect(rows[t('perp-other')]).toBeUndefined();
    expect(positionPnlBreakdown(perp)?.equation).toBe(
      t('perp-realized-pnl-closed-pnl'),
    );
  });

  test('known 0 funding prints 0 — a real amount, not hidden', () => {
    expect(shown(zero)[t('perp-funding')]).toBe(fmtBreakdownUsd('0'));
  });

  test('unknown funding says not included, never 0, and the equation drops it', () => {
    expect(shown(unknown)[t('perp-funding')]).toBe(
      t('positions-funding-not-included'),
    );
    expect(positionPnlBreakdown(unknown)?.equation).toBe(
      t('positions-realized-pnl-closed-pnl-fees-excludes-funding'),
    );
    // No residual "other" row from treating the missing part as 0
    expect(shown(unknown)[t('perp-other')]).toBeUndefined();
  });

  test('options have no funding row', () => {
    const { fundingSource: _, ...rest } = zero;
    const option: PositionHistoryRow = {
      ...rest,
      marketType: 'option',
      symbol: 'BTC-USD-261225-100000-C',
      pnlParts: { closingPnl: '0.12905', fee: '-0.00660176' },
    };
    expect(shown(option)[t('perp-funding')]).toBeUndefined();
    expect(positionPnlBreakdown(option)?.equation).toBe(
      t('perp-realized-pnl-closed-pnl-fees'),
    );
  });

  test('unattributable position has no breakdown', () => {
    const { realizedPnlUsd: _a, pnlParts: _b, ...rest } = perp;
    expect(positionPnlBreakdown({ ...rest, pnlBasis: 'unknown' })).toBe(
      undefined,
    );
  });
});

describe('PositionPnlValue', () => {
  test('unknown funding: just the value, 5 decimals, no extra mark next to it', () => {
    const { container } = render(<PositionPnlValue r={unknown} />);
    expect(container.textContent).toBe(fmtSignedUsd(unknown.realizedPnlUsd, 5));
    expect(container.textContent).toMatch(/\.\d{5}$/);
  });

  test('touch: tapping the value opens the breakdown sheet', () => {
    const { container, baseElement } = render(
      <PositionPnlValue r={unknown} sheet />,
    );
    const button = container.querySelector('button');
    if (!button) throw new Error('no button');
    fireEvent.click(button);
    expect(
      within(baseElement).getByText(t('positions-funding-not-included')),
    ).toBeTruthy();
  });
});

describe('positionPnlNote (coin-margined options, #774)', () => {
  const close = {
    id: '00000000-0000-4000-8000-000000128611',
    exchange: 'okx' as const,
    marketType: 'option' as const,
    symbol: 'BTC-USD-261225-100000-C',
    side: 'long' as const,
    simulated: false,
    qty: '1',
    parts: 1,
    openedAt: 0,
    closedAt: 1,
    holdingMs: 1,
    pnlBasis: 'attributed' as const,
    source: 'hoko' as const,
    closeKind: 'fill' as const,
  };
  const option: PositionHistoryRow = {
    ...perp,
    marketType: 'option',
    symbol: 'BTC-USD-261225-100000-C',
    realizedPnlUsd: '51',
    realizedPnlCcy: '0.001',
    pnlCcy: 'BTC',
    pnlUsdRate: '100494.95',
    pnlParts: { closingPnl: '51', fee: '0' },
    fundingIncluded: true,
    closes: [close],
  };

  const args = {
    v0: fmtUsd('100494.95'),
    v1: fmtCcyAmount('0.001', 'BTC', { min: 4, max: 8 }),
  };

  test('one close: the index price at that close', () => {
    expect(positionPnlNote(option)).toBe(
      t('positions-converted-index-price-close-v0-original', args),
    );
  });

  test('several closes: says the rate is a weighted average', () => {
    const several = {
      ...option,
      closes: [close, { ...close, id: `${close.id.slice(0, -1)}2` }],
    };
    expect(positionPnlNote(several)).toBe(
      t('positions-converted-weighted-index-price-v0-original', args),
    );
  });

  test('native USD perp: no note', () => {
    expect(positionPnlNote(perp)).toBeUndefined();
  });
});
