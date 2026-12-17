/**
 * Breakeven ladder switch in the perp strategy form (#2232 / #2236): offered
 * only where the ladder differs from plain breakeven, greyed with the reason
 * inline otherwise; a stored ladder rule reads back on.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, within } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import { TemplateFormV3Sheet } from './template-form-v3-sheet';

setupDom();

const tpl = (rules: unknown[]) =>
  ({
    id: '00000000-0000-4000-8000-000000002236',
    name: 'ladder',
    scope: 'perp',
    mode: 'all',
    triggerPriceType: 'mark',
    breakevenAfterTp: false,
    trailingStop: false,
    laddered: false,
    isDefault: false,
    version: 1,
    rules,
  }) as unknown as TpslTemplate;
const tp = (value: string, ratio: string) => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});
const sl = {
  kind: 'fixed',
  side: 'sl',
  basis: 'change',
  value: '2',
  ratio: '100',
  exec: 'market',
};

function renderForm(rules: unknown[]) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  render(
    <QueryClientProvider client={client}>
      <TemplateFormV3Sheet editing={tpl(rules)} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return within(document.body);
}
const ladderSwitch = (q: ReturnType<typeof renderForm>) =>
  q.getByRole('switch', { name: t('tpsl-ladder-switch') }) as HTMLButtonElement;

describe('perp strategy form: breakeven ladder switch (#2232)', () => {
  test('three fixed TPs: switch offered, off', () => {
    const q = renderForm([
      tp('3', '30'),
      tp('6', '30'),
      tp('9', '40'),
      sl,
      { kind: 'breakeven', side: 'sl' },
    ]);
    const s = ladderSwitch(q);
    expect(s.disabled).toBe(false);
    expect(s.getAttribute('aria-checked')).toBe('false');
    cleanup();
  });

  test('two TPs closing everything: greyed, reason inline', () => {
    const q = renderForm([
      tp('3', '50'),
      tp('6', '50'),
      sl,
      { kind: 'breakeven', side: 'sl' },
    ]);
    expect(ladderSwitch(q).disabled).toBe(true);
    expect(q.getByText(t('tpsl-ladder-too-few-rungs'))).toBeTruthy();
    cleanup();
  });

  test('a stored ladder rule reads back on', () => {
    const q = renderForm([
      tp('3', '30'),
      tp('6', '30'),
      tp('9', '40'),
      sl,
      { kind: 'breakeven', side: 'sl', mode: 'ladder' },
    ]);
    expect(ladderSwitch(q).getAttribute('aria-checked')).toBe('true');
    cleanup();
  });
});
