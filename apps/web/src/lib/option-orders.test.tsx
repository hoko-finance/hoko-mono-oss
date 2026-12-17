import { describe, expect, test } from 'bun:test';
import type {
  ConditionalTrigger,
  ProOrderScheduledResult,
} from '@hoko/schemas';
import { act, render, renderHook, within } from '@testing-library/react';
import { t } from '../i18n';
import { setupDom } from '../test/dom';
import {
  OrderError,
  OrderScheduledView,
  useProOrderIdempotencyKey,
} from './option-orders';
import {
  OPTION_TRIGGER_SOURCES,
  optionSourceLabel,
} from './trigger-source-labels';

/**
 * Regression lock for the "触发条件" (Trigger condition) row of the accepted
 * dialog ("到价才发" (sent when price is reached)) (Issue #304, criteria from
 * #296).
 *
 * Two things are guarded here, both visible only at the **component** level —
 * extracting the formatting into a pure function and testing that tests a
 * shadow implementation, leaving the layer that actually misprints (which
 * value the component feeds to which formatter) unguarded:
 *
 * 1. **The premium axis gets no `$` and doesn't go through `fmtUsd`**.
 *    `fmtUsd` truncates to 2 places, turning 0.0452 into 0.04 — that's a
 *    different price, not a display glitch.
 * 2. **The source name is taken from `(source, basis)` together**. Looking
 *    only at `basis` would print an existing leg judged on the underlying
 *    index price with the perp leg's short name "指数价" (Index price), and
 *    print `perp + mark` as "标的最新价" (Underlying last price).
 */

setupDom();

const BASE: ProOrderScheduledResult = {
  scheduled: true,
  conditionalId: '00000000-0000-4000-8000-000000000001',
  exchange: 'okx',
  symbol: 'BTC-USD-260327-120000-C',
  quantity: '1',
  simulated: false,
  trigger: { source: 'premium', direction: 'risesTo', price: '0.0452' },
};

/**
 * Value of the "触发条件" (Trigger condition) row.
 *
 * Labels are fetched live with `t()` rather than hard-coded Chinese/English
 * strings (under `bun test` the language is always `en`, so hard-coded
 * Chinese can never be found). Queries use `within(container)` rather than
 * RTL's global `screen`, for two reasons:
 * ① `screen` binds `document.body` at module evaluation, before
 * `setupDom()`'s `beforeAll` runs and happy-dom is installed, so any query
 * throws "a global document has to be available";
 * ② auto-cleanup only runs in `afterEach`, so rendering twice in one test
 * leaves two trees on body at once, and global queries report "Found
 * multiple elements".
 */
function triggerRow(trigger: ConditionalTrigger): string {
  const { container } = render(
    <OrderScheduledView
      scheduled={{ ...BASE, trigger }}
      onClose={() => undefined}
    />,
  );
  return (
    within(container).getByText(t('option-trigger')).nextElementSibling
      ?.textContent ?? ''
  );
}

describe('OrderScheduledView trigger condition line', () => {
  test('premium axis (premium / premium_last) printed as is, without $ and not truncated', () => {
    // The two premium sources must print as two names: `premium_last`
    // falling into `default: 'premium'` is the typical look of a #267-style
    // silent source swap — both tracks share an axis and anchor, so nothing
    // looks off in the UI
    expect(OPTION_TRIGGER_SOURCES.premium.label).not.toBe(
      OPTION_TRIGGER_SOURCES.premium_last.label,
    );
    for (const source of ['premium', 'premium_last'] as const) {
      const row = triggerRow({ source, direction: 'risesTo', price: '0.0452' });
      expect(row).not.toContain('$');
      expect(row).toBe(`${OPTION_TRIGGER_SOURCES[source].label} ≥ 0.0452`);
    }
  });

  test('underlying axis (underlying / spot / perp) carries $ and is truncated to 2 decimals by fmtUsd', () => {
    const row = triggerRow({
      source: 'underlying',
      direction: 'fallsTo',
      price: '104321.567',
    });
    expect(row).toBe(
      `${OPTION_TRIGGER_SOURCES.underlying.label} ≤ $104,321.56`,
    );

    // Existing spot and underlying are the same number with the same name
    // (measured on both exchanges)
    expect(
      triggerRow({ source: 'spot', direction: 'risesTo', price: '104321.567' }),
    ).toBe(`${OPTION_TRIGGER_SOURCES.underlying.label} ≥ $104,321.56`);

    expect(
      triggerRow({ source: 'perp', direction: 'risesTo', price: '100000' }),
    ).toBe(`${OPTION_TRIGGER_SOURCES.perp.label} ≥ $100,000`);
  });

  test('source name keyed by (source, basis): perp + mark = underlying mark price', () => {
    // The check itself must hold: these two names must really differ, or the
    // assertion below proves nothing
    expect(optionSourceLabel('perp_mark')).not.toBe(
      OPTION_TRIGGER_SOURCES.perp.label,
    );
    expect(
      triggerRow({
        source: 'perp',
        basis: 'mark',
        direction: 'risesTo',
        price: '100000',
      }),
    ).toBe(`${optionSourceLabel('perp_mark')} ≥ $100,000`);
  });

  test('basis only qualifies perp sources: underlying with basis:index still prints underlying index price', () => {
    // Looking only at basis would print the perp leg's short name "指数价"
    // (Index price) — a substring of "标的指数价" (Underlying index price), so
    // this must be a full-string equality; `toContain` can't tell them apart
    expect(
      triggerRow({
        source: 'underlying',
        basis: 'index',
        direction: 'risesTo',
        price: '100000',
      }),
    ).toBe(`${OPTION_TRIGGER_SOURCES.underlying.label} ≥ $100,000`);
  });
});

/**
 * Idempotency key of the pro-edition confirm dialog (#582): renewed after a
 * definite rejection, not when the outcome is unknown.
 *
 * Before the fix the key was only renewed when opening the dialog: retrying
 * in the same dialog after `pre_write_timeout` (409, "可直接重试" (safe to
 * retry)) made the server replay the same 409 for the original key, no
 * matter how many clicks (measured on OKX demo trading).
 */
describe('useProOrderIdempotencyKey', () => {
  const err = (status: number, code?: string) =>
    new OrderError('x', code, {}, status);

  function submitErrorRenews(e: unknown): boolean {
    const { result } = renderHook(() => useProOrderIdempotencyKey());
    const before = result.current.key;
    act(() => result.current.onSubmitError(e));
    return result.current.key !== before;
  }

  test('4xx that definitely did not place gets a new key: pre_write_timeout / exchange rejection / digest conflict', () => {
    expect(submitErrorRenews(err(409, 'pre_write_timeout'))).toBe(true);
    expect(submitErrorRenews(err(422, 'INSUFFICIENT_BALANCE'))).toBe(true);
    expect(submitErrorRenews(err(409, 'idempotency_conflict'))).toBe(true);
  });

  test('red line: an unknown outcome does not get a new key — that is exactly the retry the idempotency key must converge', () => {
    // Acceptance outcome unknown: the order may already be at the exchange;
    // re-placing with a new key would make two
    expect(submitErrorRenews(err(502, 'order_ack_pending'))).toBe(false);
    // Reverse proxy's HTML 502: no structured error code
    expect(submitErrorRenews(err(502))).toBe(false);
    // 4xx without a structured error code (not returned by our API)
    expect(submitErrorRenews(err(400))).toBe(false);
    // The response never came back
    expect(submitErrorRenews(new TypeError('Failed to fetch'))).toBe(false);
  });

  test('renew (opening the confirm dialog) gets a new key; the key of an instance stays the same between renewals', () => {
    const { result, rerender } = renderHook(() => useProOrderIdempotencyKey());
    const k0 = result.current.key;
    rerender();
    expect(result.current.key).toBe(k0);
    act(() => result.current.renew());
    expect(result.current.key).not.toBe(k0);
  });
});
