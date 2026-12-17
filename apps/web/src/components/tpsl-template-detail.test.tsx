import { describe, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { t } from '../i18n';
import type { TpslTemplateOption } from '../lib/tpsl-templates';
import { setupDom } from '../test/dom';
import { TpslTemplateDetail } from './tpsl-template-detail';

/**
 * #728: the breakeven definition is stated per product. An option's breakeven
 * price is adjusted by the actual opening fee + the closing fee at the same
 * price; while the current price doesn't yet cover fees it first moves to the
 * entry price (engine optionBreakevenTrigger). Perps use the actual opening fee
 * + the account taker fee rate, excluding funding fees (#697). Previously both
 * products shared the perp sentence, so option users read "永续取…" (Perp
 * uses…) — which didn't match how options actually execute.
 */

setupDom();

const OPTION_COPY = 'tpsl-breakeven-note-option';
const PERP_COPY = 'tpsl-breakeven-note-perp';

/** Staged TP 10% / 20% (half each), a 30% stop, breakeven on */
const RULES = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '10',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '20',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '30',
    ratio: '100',
    exec: 'market',
  },
  { kind: 'breakeven', side: 'sl' },
] as const;

// The strategy as each product stores it: options the rule list with a
// source per rule (`optionRules`), perps the list plus its trigger type
const option = (scope: 'option' | 'perp'): TpslTemplateOption =>
  ({
    id: scope,
    name: scope,
    desc: '',
    isDefault: false,
    template: {
      id: scope,
      name: scope,
      scope,
      mode: 'all',
      ...(scope === 'option'
        ? {
            optionRules: RULES.map((r) =>
              r.kind === 'breakeven' ? r : { ...r, source: 'premium' },
            ),
          }
        : { rules: RULES, triggerPriceType: 'mark' }),
    },
  }) as unknown as TpslTemplateOption;

const fmt = (n: number) => n.toFixed(4);

describe('TpslTemplateDetail: breakeven basis by product (#728)', () => {
  test('option strategy → option basis, without the perp sentence', () => {
    const { container } = render(
      <TpslTemplateDetail
        option={option('option')}
        ctx={{
          anchorPremium: 0.0155,
          optionType: 'call',
          fmtPremium: fmt,
          fmtUsd: fmt,
        }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(t(OPTION_COPY));
    expect(text).not.toContain(t(PERP_COPY));
  });

  test('perp strategy → perp basis unchanged', () => {
    const { container } = render(
      <TpslTemplateDetail
        option={option('perp')}
        ctx={{ perp: { side: 'buy', anchorPrice: 100000 }, fmtPrice: fmt }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(t(PERP_COPY));
    expect(text).not.toContain(t(OPTION_COPY));
  });
});
