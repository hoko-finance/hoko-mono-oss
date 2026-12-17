import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { TpslRulesUpsert } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, within } from '@testing-library/react';
import {
  optionRulesOfLegs,
  optionStrategyLegs,
} from '../../../../../packages/schemas/src/planners/legs-testkit';
import { t } from '../../i18n';
import { BREAKEVEN_BLOCKER_TEXT } from '../../lib/breakeven-blocker-text';
import { setupDom } from '../../test/dom';
import { OptionCustomRulesForm } from './option-custom-rules-form';

/**
 * The breakeven toggle of the option "自定义" (Custom) form (Issue #326).
 *
 * The toggle's three preconditions map one-to-one to the schema's
 * `checkBreakeven`, and **the criterion is only visible at the component
 * layer**: the lowering function itself lets "single-tier TP + breakeven"
 * through (it only checks whether the SL leg exists and its source is
 * right); the block is in `tpslRulesUpsert`'s superRefine — i.e. a 422 only
 * on submit. The form states this precondition upfront with the repo's
 * single breakeven definition (`perpRulesBreakevenBlocker` via
 * `draftsBreakevenBlocker`, #1480) and the strategy form's sentences
 * (`BREAKEVEN_BLOCKER_TEXT`); untested, that logic might as well not exist:
 * the breakage shows as the user flipping the toggle and pressing confirm,
 * only to see a Chinese server validation error.
 *
 * Using the `premium` source with no cross-contract leg, the
 * reference-price query never actually sends a request.
 */

setupDom();

const SYMBOL = 'BTC-25SEP26-65000-C';

let realFetch: typeof globalThis.fetch;
beforeAll(() => {
  realFetch = globalThis.fetch;
  // Fallback: the `useExchangeSimulated` path still sends a request; don't let
  // it hit the real network
  globalThis.fetch = Object.assign(
    async () =>
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    // React 19 attaches preconnect/prefetchDNS to fetch; the stub must carry
    // them too to match the type
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function renderForm(initial?: TpslRulesUpsert) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const { container } = render(
    <QueryClientProvider client={client}>
      <OptionCustomRulesForm
        {...(initial ? { initial: asRuleList(initial) } : {})}
        exchange='okx'
        symbol={SYMBOL}
        onChange={() => undefined}
      />
    </QueryClientProvider>,
  );
  return within(container);
}

const leg = (r: Partial<TpslRulesUpsert['takeProfit']> = {}) => ({
  triggerType: 'market_trigger' as const,
  value: '30',
  execution: 'market' as const,
  triggerPriceSource: 'premium' as const,
  ...r,
});

/**
 * Cases state the initial rules in single-leg notation; the form takes a
 * stored rule list (#1619: the single-leg refill is gone), so each one is
 * raised to the list the order panel would hand back
 */
const asRuleList = (legs: TpslRulesUpsert): TpslRulesUpsert => ({
  breakevenAfterTp: false,
  optionRules: optionRulesOfLegs(legs),
});

const BREAKEVEN_LABEL = t('tpsl-move-stop-loss-entry-price-once');

/**
 * The reason it can't be ticked is now a tooltip on hovering this line (no
 * longer persistent gray text). Popover content only enters the DOM on
 * hover / click, and under happy-dom Radix's portal doesn't mount even
 * when opened (verified: data-state is already open, yet body has no
 * popover), so the criterion uses the sr-only original text in the label
 * for screen readers: the text is right and visually hidden (a persistent
 * gray line reappearing would be a regression).
 */
function breakevenReason(q: ReturnType<typeof renderForm>, text: string) {
  const el = q.getByText(text);
  expect(el.className).toBe('sr-only');
  expect(el.closest('label')?.getAttribute('data-slot')).toBe(
    'tooltip-trigger',
  );
}

describe('breakeven switch: the three prerequisites are explained in place', () => {
  test('no rules at all → says "add a TP rule first"', () => {
    const q = renderForm();
    expect(q.getByText(BREAKEVEN_LABEL)).toBeTruthy();
    breakevenReason(q, BREAKEVEN_BLOCKER_TEXT.no_take_profit);
  });

  test('only a TP closing everything → says the TP closes everything', () => {
    const q = renderForm({ takeProfit: leg(), breakevenAfterTp: false });
    breakevenReason(q, BREAKEVEN_BLOCKER_TEXT.tp_closes_all);
  });

  test('only a TP closing 50% (#1645) → clickable; ticked, it warns there is no stop until the first TP fills', () => {
    const tpOnly = {
      takeProfit: leg({
        value: undefined,
        execution: 'staged' as const,
        stages: [{ value: '20', ratio: '50' }],
      }),
    };
    let q = renderForm({ ...tpOnly, breakevenAfterTp: false });
    const box = q.getByText(BREAKEVEN_LABEL).closest('label');
    expect(box?.querySelector('input[type=checkbox]')).not.toHaveProperty(
      'disabled',
      true,
    );
    for (const text of Object.values(BREAKEVEN_BLOCKER_TEXT)) {
      expect(q.queryByText(text)).toBeNull();
    }
    cleanup();
    q = renderForm({ ...tpOnly, breakevenAfterTp: true });
    expect(
      q.getByText(t('tpsl-breakeven-no-stop-until-first-tp')),
    ).toBeTruthy();
  });

  test('only an SL → says "add a TP rule first"', () => {
    const q = renderForm({ stopLoss: leg(), breakevenAfterTp: false });
    breakevenReason(q, BREAKEVEN_BLOCKER_TEXT.no_take_profit);
  });

  test('SL triggered by underlying price → says the trigger price and the breakeven price are not comparable', () => {
    // TP closes only half, so the shared criterion passes and the only
    // thing left in the way is the option-specific premium-axis rule
    const q = renderForm({
      takeProfit: leg({
        value: undefined,
        execution: 'staged',
        stages: [{ value: '20', ratio: '50' }],
      }),
      stopLoss: leg({ triggerPriceSource: 'underlying' }),
      breakevenAfterTp: false,
    });
    breakevenReason(q, t('tpsl-break-even-requires-option-mark-price'));
  });

  test('single-stage TP + premium SL → says the TP closes everything (not "all conditions met")', () => {
    const q = renderForm({
      takeProfit: leg(),
      stopLoss: leg(),
      breakevenAfterTp: false,
    });
    breakevenReason(q, BREAKEVEN_BLOCKER_TEXT.tp_closes_all);
  });

  test('one TP closing 50% + premium SL → clickable (a remainder is left; counting rules would get this wrong)', () => {
    const q = renderForm({
      takeProfit: leg({
        value: undefined,
        execution: 'staged',
        stages: [{ value: '20', ratio: '50' }],
      }),
      stopLoss: leg(),
      breakevenAfterTp: false,
    });
    const box = q.getByText(BREAKEVEN_LABEL).closest('label');
    expect(box?.querySelector('input[type=checkbox]')).not.toHaveProperty(
      'disabled',
      true,
    );
    for (const text of Object.values(BREAKEVEN_BLOCKER_TEXT)) {
      expect(q.queryByText(text)).toBeNull();
    }
  });

  test('staged TP + premium SL → the switch is clickable, no reason shown anymore', () => {
    const q = renderForm({
      takeProfit: leg({
        value: undefined,
        execution: 'staged',
        stages: [
          { value: '20', ratio: '40' },
          { value: '60', ratio: '60' },
        ],
      }),
      stopLoss: leg(),
      breakevenAfterTp: false,
    });
    const box = q.getByText(BREAKEVEN_LABEL).closest('label');
    expect(box?.querySelector('input[type=checkbox]')).not.toHaveProperty(
      'disabled',
      true,
    );
    for (const text of Object.values(BREAKEVEN_BLOCKER_TEXT)) {
      expect(q.queryByText(text)).toBeNull();
    }
  });
});

/**
 * The side whose total is < 100%. This is the first time the ratio is
 * fillable, and lowering passes `partialCover: true` — an SL covering only
 * part is **allowed**, leaving the rest with no stop-loss line. The group
 * header's progress bar only reports the number without saying what it
 * means, so the two sentences appear as in the template form (the SL one in
 * the warning color).
 */
describe('the side that does not close fully: explains what happens to the remaining position', () => {
  test('SL covers only 40% → risk notice shown', () => {
    const q = renderForm({
      takeProfit: leg(),
      stopLoss: leg({
        value: undefined,
        execution: 'staged',
        stages: [{ value: '30', ratio: '40' }],
      }),
      breakevenAfterTp: false,
    });
    expect(
      q.getByText(
        t('tpsl-stop-loss-covers-only-cover-remaining', {
          cover: 40,
          left: 60,
        }),
      ),
    ).toBeTruthy();
  });

  /**
   * #1488: with breakeven on, the part the SL doesn't cover gets a backstop
   * once the first TP fills, so the warning says "until the first TP" — and
   * this sentence is the form's preview of that backstop
   */
  test('SL 40% + breakeven (staged TP) → "no stop only until the first TP" instead', () => {
    const q = renderForm({
      takeProfit: leg({
        value: undefined,
        execution: 'staged',
        stages: [
          { value: '20', ratio: '50' },
          { value: '40', ratio: '50' },
        ],
      }),
      stopLoss: leg({
        value: undefined,
        execution: 'staged',
        stages: [{ value: '30', ratio: '40' }],
      }),
      breakevenAfterTp: true,
    });
    expect(
      q.getByText(t('tpsl-stop-loss-uncovered-until-first-tp', { left: 60 })),
    ).toBeTruthy();
    expect(
      q.queryByText(
        t('tpsl-stop-loss-covers-only-cover-remaining', {
          cover: 40,
          left: 60,
        }),
      ),
    ).toBeNull();
  });

  test('both sides close the whole position → neither sentence shown', () => {
    const q = renderForm({
      takeProfit: leg(),
      stopLoss: leg(),
      breakevenAfterTp: false,
    });
    expect(
      q.queryByText(
        t('tpsl-stop-loss-covers-only-cover-remaining', {
          cover: 40,
          left: 60,
        }),
      ),
    ).toBeNull();
    expect(
      q.queryByText(t('tpsl-left-has-no-take-profit-stays', { left: 60 })),
    ).toBeNull();
  });
});

/**
 * #729: a side's total > 100% is allowed, first come first served (same as
 * perp #695). Previously lowering rejected it as partial_ratio and the
 * group header printed "超出的部分不会成交" (The excess won't fill) — both
 * said the opposite of the truth for options: the engine executor caps at
 * the group's remainder (capToGroupRemaining), so the tier that fires first
 * closes its own ratio until nothing is left.
 */
describe('same-side total > 100%: first come first served (#729)', () => {
  test('TP 50% + 100% → lowered to staged with ratios as is, the group header says first come first served, no issue reported', () => {
    let last: TpslRulesUpsert | null | undefined;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <OptionCustomRulesForm
          initial={asRuleList({
            takeProfit: leg({
              execution: 'staged',
              value: undefined,
              stages: [
                { value: '20', ratio: '50' },
                { value: '50', ratio: '100' },
              ],
            }),
            stopLoss: leg(),
            breakevenAfterTp: false,
          })}
          exchange='okx'
          symbol={SYMBOL}
          onChange={(v) => {
            last = v as TpslRulesUpsert | null;
          }}
        />
      </QueryClientProvider>,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(
      t('tpsl-allocation-exceeds-position-legs-execute-first'),
    );
    expect(text).not.toContain(
      t('tpsl-allocated-share-exceeds-100-excess-not'),
    );
    expect(text).not.toContain(t('tpsl-lone-trailing-rule-must-close-100'));
    // Checked on the lowered view of the submitted rule list (#1491 ②)
    const tp = last ? optionStrategyLegs(last).takeProfit : undefined;
    expect(tp?.execution).toBe('staged');
    expect(tp?.stages?.map((s) => s.ratio)).toEqual(['50', '100']);
  });
});

describe('expected return printed with 8 decimals for coin-margined (2026-10-15 user feedback)', () => {
  /**
   * PnL per coin-margined option contract is often 0.000x BTC: the card used
   * to hard-code 2 decimals, printing "0.00 BTC", so the whole line conveyed
   * nothing. The criterion checks only the shape of the amount segment
   * (non-zero, more than 2 decimals), not the whole string — the ROE has
   * fees folded in, and the exact number varies with the fee-rate basis,
   * irrelevant to this criterion.
   */
  test('premium 0.0005 BTC, TP +30% closing fully → amount is not 0.00', () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <OptionCustomRulesForm
          initial={asRuleList({ takeProfit: leg(), breakevenAfterTp: false })}
          anchor={{ entry: '0.0005', qty: '1' }}
          exchange='okx'
          symbol={SYMBOL}
          onChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    // The fixed text around {pnl} in the message, used to extract the amount
    // segment
    const MARK = '\u0000';
    const [head = '', tail = ''] = t('tpsl-expected-pnl-pnl-quote-roi', {
      pnl: MARK,
      quote: 'BTC',
      roi: MARK,
    }).split(MARK);
    const line = [...container.querySelectorAll('div')]
      .map((d) => d.textContent ?? '')
      .find((s) => s.startsWith(head) && s.includes(tail));
    expect(line).toBeDefined();
    const amount = (line ?? '').slice(head.length).split(tail)[0] ?? '';
    expect(Number(amount)).toBeGreaterThan(0);
    expect((amount.split('.')[1] ?? '').length).toBeGreaterThan(2);
  });
});

/**
 * The rule constraints used to be one footnote under the list mixing TP and
 * SL; each side now carries its own half behind a ? after its "N 条" (N
 * rules). Tooltip content needs a portal (doesn't mount under happy-dom, see
 * breakevenReason), so the criterion is one help trigger per side section,
 * and the merged footnote no longer being printed.
 */
describe('per-side rule help: a ? after each side rule count', () => {
  test('one help trigger in the TP section and one in the SL section', () => {
    const q = renderForm();
    for (const label of [t('perp-take-profit'), t('perp-stop-loss')]) {
      const section = q.getByText(label).closest('section');
      expect(section).not.toBeNull();
      const tips = (section as HTMLElement).querySelectorAll(
        `button[data-slot="tooltip-trigger"][aria-label="${t('order-about-field')}"]`,
      );
      expect(tips.length).toBe(1);
    }
    const text = document.body.textContent ?? '';
    expect(text).not.toContain(t('tpsl-tp-side-rules-help'));
    expect(text).not.toContain(t('tpsl-sl-side-rules-help'));
  });
});
