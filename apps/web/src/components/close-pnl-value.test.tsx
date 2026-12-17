import { describe, expect, test } from 'bun:test';
import type { PositionCloseRow } from '@hoko/schemas';
import { fireEvent, render, within } from '@testing-library/react';
import {
  ClosePnlValue,
  closePnlBreakdown,
  closePnlNote,
  fmtBreakdownUsd,
} from '@/components/close-pnl-value';
import { RealizedPnlHintBody } from '@/components/realized-pnl';
import { t } from '@/i18n';
import { fmtSignedUsd } from '@/lib/perp-format';
import { setupDom } from '../test/dom';

setupDom();

/**
 * PnL display on review rows (#774). Pins three readings: converted PnL
 * carries `≈` and states the rate and original value; native USD PnL is
 * shown as is, unadorned; unattributable rows say "无法归因" (Unattributable)
 * rather than 0.
 */

const base: PositionCloseRow = {
  id: '00000000-0000-4000-8000-000000774101',
  exchange: 'deribit',
  marketType: 'option',
  symbol: 'BTC-11SEP26-77000-C',
  side: 'long',
  simulated: false,
  qty: '0.1',
  parts: 1,
  entryPrice: '0.0215',
  closePrice: '0.0205',
  openedAt: 0,
  closedAt: 6_000,
  holdingMs: 6_000,
  realizedPnlUsd: '-17.76',
  feeUsd: '6.66',
  pnlBasis: 'attributed',
  source: 'external',
  closeKind: 'fill',
};

const converted: PositionCloseRow = {
  ...base,
  realizedPnlCcy: '-0.00016',
  pnlCcy: 'BTC',
  pnlUsdRate: '111000',
};

describe('ClosePnlValue', () => {
  test('converted PnL carries a ≈ prefix', () => {
    const { container } = render(<ClosePnlValue r={converted} />);
    expect(container.textContent?.startsWith('≈')).toBe(true);
    expect(container.textContent).toContain('17.76');
  });

  test('native USD PnL has no ≈', () => {
    const { container } = render(<ClosePnlValue r={base} />);
    expect(container.textContent).not.toContain('≈');
    expect(container.textContent).toContain('17.76');
  });

  test('unattributable is stated explicitly, not shown as 0', () => {
    const { realizedPnlUsd: _, ...rest } = base;
    const { container } = render(
      <ClosePnlValue r={{ ...rest, pnlBasis: 'unknown' }} />,
    );
    expect(container.textContent).toBe(t('positions-unattributed'));
  });
});

describe('closePnlNote', () => {
  test('close conversion: shows the index price at close and the original coin-margined value', () => {
    const note = closePnlNote(converted) ?? '';
    expect(note).toContain('111,000');
    expect(note).toContain('BTC');
    expect(note).toContain('0.00016');
  });

  test('settlement conversion says "at settlement"', () => {
    const settle = closePnlNote({ ...converted, closeKind: 'settlement' });
    const fill = closePnlNote(converted);
    expect(settle).not.toBe(fill);
  });

  test('native USD and unattributable both have no explanation', () => {
    expect(closePnlNote(base)).toBeUndefined();
    const { realizedPnlUsd: _, ...rest } = converted;
    expect(closePnlNote({ ...rest, pnlBasis: 'unknown' })).toBeUndefined();
  });
});

/**
 * Per-close breakdown (#1340): closing PnL / fee derived from the row's net
 * amount and fee magnitude; no funding row — funding is per position, and
 * the perp popover says so instead of printing 0.
 */

/** label → printed value, as the popover shows it */
function shown(r: PositionCloseRow): Record<string, string> {
  const breakdown = closePnlBreakdown(r);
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

const perpClose: PositionCloseRow = {
  ...base,
  exchange: 'bitget',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
  qty: '0.0027',
  entryPrice: '78000',
  closePrice: '77160.3',
  realizedPnlUsd: '-2.39208',
  feeUsd: '0.12499',
};

describe('closePnlBreakdown', () => {
  test('closing PnL + fee = net; fee is signed negative; no funding row', () => {
    const rows = shown(perpClose);
    expect(rows[t('positions-realized-pnl')]).toBe(fmtBreakdownUsd('-2.39208'));
    expect(rows[t('perp-closed-pnl')]).toBe(fmtBreakdownUsd('-2.26709'));
    expect(rows[t('order-fee')]).toBe(fmtBreakdownUsd('-0.12499'));
    expect(rows[t('perp-funding')]).toBeUndefined();
    expect(rows[t('perp-other')]).toBeUndefined();
    expect(closePnlBreakdown(perpClose)?.equation).toBe(
      t('perp-realized-pnl-closed-pnl-fees'),
    );
  });

  test('no fee on the row: no breakdown, never a 0 fee', () => {
    const { feeUsd: _, ...rest } = perpClose;
    expect(closePnlBreakdown(rest)).toBeUndefined();
    const { container } = render(<ClosePnlValue r={rest} />);
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe(fmtSignedUsd('-2.39208', 5));
  });

  test('unattributable close has no breakdown', () => {
    const { realizedPnlUsd: _, ...rest } = perpClose;
    expect(closePnlBreakdown({ ...rest, pnlBasis: 'unknown' })).toBeUndefined();
  });
});

describe('ClosePnlValue breakdown', () => {
  test('touch: tapping a perp close opens the sheet with the funding note', () => {
    const { container, baseElement } = render(
      <ClosePnlValue r={perpClose} sheet />,
    );
    const button = container.querySelector('button');
    if (!button) throw new Error('no button');
    fireEvent.click(button);
    const sheet = within(baseElement);
    expect(sheet.getByText(t('perp-closed-pnl'))).toBeTruthy();
    expect(
      sheet.getByText(t('positions-funding-counted-on-position')),
    ).toBeTruthy();
  });

  test('touch: an option close has no funding note', () => {
    const { container, baseElement } = render(<ClosePnlValue r={base} sheet />);
    const button = container.querySelector('button');
    if (!button) throw new Error('no button');
    fireEvent.click(button);
    const sheet = within(baseElement);
    expect(sheet.getByText(t('order-fee'))).toBeTruthy();
    expect(
      sheet.queryByText(t('positions-funding-counted-on-position')),
    ).toBeNull();
  });
});
