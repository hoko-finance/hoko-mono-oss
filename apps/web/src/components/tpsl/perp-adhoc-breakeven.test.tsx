/**
 * The breakeven checkbox in order-time "自定义…" (Custom…) follows D3
 * (#974): "one TP closing 50% + SL" can be ticked, "one TP closing all + SL"
 * can't. The criterion itself is schemas' perpRulesBreakevenBlocker (the
 * single repo-wide definition); this locks that the dialog actually uses it
 * and shows the new sentence when it can't be ticked.
 *
 * Tooltip content (Radix portal) isn't mounted under happy-dom, so the
 * reason copy is locked via ADHOC_ERROR_TEXT.
 */
import { describe, expect, test } from 'bun:test';
import type { PerpTpslRule, TpslTemplate } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, within } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import {
  ADHOC_ERROR_TEXT,
  PerpAdhocTpslDialog,
} from './perp-adhoc-tpsl-dialog';

setupDom();

const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
): PerpTpslRule => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});

function renderDialog(
  rules: PerpTpslRule[],
  opts: { breakeven?: boolean; ladder?: boolean } = {},
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  render(
    <QueryClientProvider client={client}>
      <PerpAdhocTpslDialog
        exchange='okx'
        symbol='BTC-USDT-PERP'
        tick='0.1'
        anchor={60_000}
        anchorLabel='limit'
        leverage={10}
        qty={1}
        side='buy'
        sideToggle={null}
        initial={{
          template: {} as TpslTemplate,
          rules,
          triggerPriceType: 'mark',
          drafts: [],
          breakeven: opts.breakeven ?? false,
          ...(opts.ladder ? { ladder: true } : {}),
        }}
        onConfirm={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  const q = within(document.body);
  return q.getByRole('checkbox', {
    name: t('tpsl-after-first-take-profit-fills-move-stop'),
  }) as HTMLInputElement;
}

describe('order-time "Custom": breakeven judged by D3 (#974)', () => {
  test('one TP closing 50% + SL: breakeven can be checked', () => {
    const box = renderDialog([fixed('tp', '2', '50'), fixed('sl', '5', '100')]);
    expect(box.disabled).toBe(false);
  });

  test('one TP closing fully + SL: cannot be checked', () => {
    const box = renderDialog([
      fixed('tp', '2', '100'),
      fixed('sl', '5', '100'),
    ]);
    expect(box.disabled).toBe(true);
    cleanup();
  });

  test('the reason when it cannot be checked is the new sentence: the TP closes everything at once', () => {
    expect(ADHOC_ERROR_TEXT.breakeven_tp_closes_all).toBe(
      t('perp-breakeven-tp-closes-all'),
    );
  });
});

describe('order-time "Custom": breakeven ladder (#2232)', () => {
  const ladderSwitch = () =>
    within(document.body).queryByRole('switch', {
      name: t('tpsl-ladder-switch'),
    }) as HTMLButtonElement | null;
  test('only under a ticked breakeven; three TPs → offered', () => {
    const three = [
      fixed('tp', '2', '30'),
      fixed('tp', '4', '30'),
      fixed('tp', '6', '40'),
      fixed('sl', '5', '100'),
    ];
    renderDialog(three);
    expect(ladderSwitch()).toBeNull();
    cleanup();
    renderDialog(three, { breakeven: true });
    expect(ladderSwitch()?.disabled).toBe(false);
    cleanup();
  });
  test('two TPs closing everything: greyed with the reason', () => {
    renderDialog(
      [fixed('tp', '2', '50'), fixed('tp', '4', '50'), fixed('sl', '5', '100')],
      { breakeven: true },
    );
    expect(ladderSwitch()?.disabled).toBe(true);
    expect(
      within(document.body).getByText(
        ADHOC_ERROR_TEXT.breakeven_ladder_too_few_rungs,
      ),
    ).toBeTruthy();
    cleanup();
  });
});
