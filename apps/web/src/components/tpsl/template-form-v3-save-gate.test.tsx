/**
 * Save gate of the perp strategy form (#926): combinations that can't be
 * lowered at order time can't be added / selected while editing, rather
 * than being saved and turning into "暂不可下单" (Not orderable yet).
 * Button graying and reasons, and SL staging locked to market, are all
 * locked by rendered behavior.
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
    id: '00000000-0000-4000-8000-000000000926',
    name: 'gate',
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
const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
  exec = 'market',
) => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec,
});
const trailing = (side: 'tp' | 'sl', ratio = '100') => ({
  kind: 'trailing',
  side,
  actBasis: 'change',
  act: '5',
  cbMode: 'ratio',
  cb: '1',
  ratio,
});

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
  // ModalSheet uses a portal: query on body
  return within(document.body);
}
/** The "+" buttons in one side's groups: TP group first, SL group after */
function addButtons(q: ReturnType<typeof renderForm>, label: string) {
  return q.getAllByRole('button', { name: label }) as HTMLButtonElement[];
}

describe('perp strategy form: combinations that cannot be ordered cannot be added (#926)', () => {
  test('breakeven: clickable with TPs alone (#1645), and with an SL too', () => {
    let q = renderForm([fixed('tp', '3', '50'), fixed('tp', '6', '50')]);
    expect(addButtons(q, t('tpsl-break-even'))[0]?.disabled).toBe(false);
    cleanup();
    q = renderForm([
      fixed('tp', '3', '50'),
      fixed('tp', '6', '50'),
      fixed('sl', '2', '100'),
    ]);
    expect(addButtons(q, t('tpsl-break-even'))[0]?.disabled).toBe(false);
  });

  test('breakeven D3 (#974): one TP closing 50% + SL can be added; one closing fully is greyed out', () => {
    let q = renderForm([fixed('tp', '3', '50'), fixed('sl', '2', '100')]);
    expect(addButtons(q, t('tpsl-break-even'))[0]?.disabled).toBe(false);
    cleanup();
    q = renderForm([fixed('tp', '3', '100'), fixed('sl', '2', '100')]);
    expect(addButtons(q, t('tpsl-break-even'))[0]?.disabled).toBe(true);
  });

  test('existing breakeven, TP changed to close fully: the hint lands on the breakeven row (new sentence)', () => {
    const q = renderForm([
      fixed('tp', '3', '100'),
      fixed('sl', '2', '100'),
      { kind: 'breakeven', side: 'sl' },
    ]);
    expect(
      q.getByText(t('tpsl-break-even-no-remaining-position')),
    ).toBeTruthy();
  });

  /**
   * #993: "fixed + trailing" on the SL side is allowed (fixed guards the bulk,
   * trailing follows the rise), overturning #980's option A
   */
  test('SL side with fixed can still add trailing, with trailing can still add fixed; TP side mixes as usual (trailing final leg)', () => {
    let q = renderForm([fixed('tp', '3', '50'), fixed('sl', '2', '100')]);
    const [tpTrail, slTrail] = addButtons(q, t('tpsl-add-trailing'));
    expect(tpTrail?.disabled).toBe(false);
    expect(slTrail?.disabled).toBe(false);
    cleanup();
    q = renderForm([trailing('sl')]);
    expect(addButtons(q, t('tpsl-fixed'))[1]?.disabled).toBe(false);
  });

  test('SL fixed 100% next to a trailing: lowered to staged, execution locked to market', () => {
    const q = renderForm([
      fixed('sl', '2', '100', 'limit'),
      trailing('sl', '50'),
    ]);
    expect(
      q.queryAllByRole('combobox', { name: t('order-execution') }),
    ).toHaveLength(0);
  });

  test('same side already has a trailing rule: a second cannot be added', () => {
    const q = renderForm([trailing('tp')]);
    expect(addButtons(q, t('tpsl-add-trailing'))[0]?.disabled).toBe(true);
  });

  test('same side already has 6 fixed rules: the 7th cannot be added', () => {
    const six = ['1', '2', '3', '4', '5', '6'].map((v) => fixed('tp', v, '10'));
    const q = renderForm(six);
    expect(addButtons(q, t('tpsl-fixed'))[0]?.disabled).toBe(true);
  });

  test('staged SL: execution locked to market, no dropdown', () => {
    const q = renderForm([
      fixed('sl', '2', '50', 'limit'),
      fixed('sl', '4', '50'),
    ]);
    // Both SL rules show only the "市价" (Market) text, the limit one included
    expect(
      q.queryAllByRole('combobox', { name: t('order-execution') }),
    ).toHaveLength(0);
    expect(q.getAllByText(t('order-market')).length).toBeGreaterThanOrEqual(2);
  });

  test('single SL closing 100%: limit still selectable (not staged)', () => {
    const q = renderForm([fixed('sl', '2', '100', 'limit')]);
    expect(
      q.getAllByRole('combobox', { name: t('order-execution') }).length,
    ).toBe(1);
  });

  test('breakeven without an SL rule (#1645): no blocker, the SL group warns there is no stop until the first TP fills', () => {
    const q = renderForm([
      fixed('tp', '3', '50'),
      fixed('tp', '6', '50'),
      { kind: 'breakeven', side: 'sl' },
    ]);
    expect(
      q.getByText(t('tpsl-breakeven-no-stop-until-first-tp')),
    ).toBeTruthy();
    expect(
      q.queryByText(t('tpsl-break-even-no-remaining-position')),
    ).toBeNull();
  });
});
