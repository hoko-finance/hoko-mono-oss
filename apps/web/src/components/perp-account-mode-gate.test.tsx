import { describe, expect, test } from 'bun:test';
import type { PerpAccountEligibility } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { setupDom } from '../test/dom';

// The gate card pulls in lib/telemetry via trackBlocker, which reads
// constants injected by Vite define at module evaluation; under bun we
// provide them. Values match tests/web-exception-scrub.test.ts (the run
// shares one module registry and whoever evaluates first pins them, so both
// places must give the same set to avoid clobbering each other), with
// reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { AccountModeGate } = await import('./perp-account-mode-gate');

setupDom();

function mount(eligibility: PerpAccountEligibility) {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AccountModeGate exchange='okx' eligibility={eligibility} />
    </QueryClientProvider>,
  );
  const items = [...view.container.querySelectorAll('li')].map(
    (li) => li.textContent,
  );
  const buttons = view.container.querySelectorAll('button').length;
  return { items, buttons, text: view.container.textContent ?? '' };
}

/**
 * #218: when we can't switch on the user's behalf and the exchange reported
 * reasons by type, the gate card lists "what to do before switching" by
 * type; unrecognized categories stay as before (exchange path only) — never
 * invent a reason for the user.
 */
describe('AccountModeGate blocking reasons list (#218)', () => {
  const blocked = {
    eligible: false,
    mode: '现货模式',
    switchable: false,
  } as const;

  test('with categories → one action line per category, and no switch button', () => {
    const r = mount({
      ...blocked,
      blockedReason:
        'precheck sCode=1 unmatched=pending_orders,isolated_option',
      blockedCodes: ['open_orders', 'option_positions'],
    });
    expect(r.items).toHaveLength(2);
    expect(r.buttons).toBe(0);
  });

  test('the raw exchange message never reaches the UI (only analytics)', () => {
    const r = mount({
      ...blocked,
      blockedReason: 'precheck sCode=1 unmatched=isolated_option',
      blockedCodes: ['option_positions'],
    });
    expect(r.text).not.toContain('sCode');
  });

  test('only other / no categories → no list, falls back to the exchange path', () => {
    expect(mount({ ...blocked, blockedCodes: ['other'] }).items).toEqual([]);
    const r = mount(blocked);
    expect(r.items).toEqual([]);
    // The path row is still there
    expect(r.text).toContain('OKX');
  });

  test('when we can switch on behalf of the user, the switch button is shown as before, no list', () => {
    const r = mount({ eligible: false, mode: '现货模式', switchable: true });
    expect(r.items).toEqual([]);
    expect(r.buttons).toBe(1);
  });
});
