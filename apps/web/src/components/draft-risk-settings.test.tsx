import { afterEach, describe, expect, test } from 'bun:test';
import type { PerpAccountSummary } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom, typeInto } from '../test/dom';

// lib/trade-prefs pulls in the chart sync modules and lib/api, which reach
// lib/telemetry: it reads constants Vite's define injects at module
// evaluation. Same values as the other component tests, reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { DraftRiskSettings } = await import('./draft-risk-settings');
const {
  draftRiskNow,
  EMPTY_TRADE_PREFS,
  lossFillNow,
  updateDraftRisk,
  updateTradePrefs,
} = await import('@/lib/trade-prefs');

setupDom();

/** Trade settings › Presets › chart draft order stop-loss & sizing (#1818) */

afterEach(() => {
  act(() => updateTradePrefs(() => EMPTY_TRADE_PREFS));
});

/**
 * The actual fill reads the order account's equity (#2075) through the
 * same queries the order panel uses: seeded here (no exchange bound → the
 * default exchange, no account id), so nothing goes to the network.
 * `account` undefined = the summary for an unbound user
 */
function setup(account?: PerpAccountSummary) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
    },
  });
  client.setQueryData(['exchange-accounts'], []);
  client.setQueryData(
    ['perp-account', 'okx', undefined],
    account ?? { error: 'no_exchange_account' },
  );
  // A fixed prefix so the test can find each field by id
  const prefix = 'dr';
  const { container } = render(
    <QueryClientProvider client={client}>
      <DraftRiskSettings id={prefix} />
    </QueryClientProvider>,
  );
  const q = within(container);
  const input = (id: string) =>
    container.querySelector<HTMLInputElement>(`#${id}`) as HTMLInputElement;
  const mode = (key: 'amount' | 'stop-distance') =>
    q.getByRole('radio', {
      name: t(`perp-trade-settings-draft-risk-mode-${key}`),
    });
  const fill = (key: 'actual' | 'manual') =>
    q.getByRole('radio', {
      name: t(`perp-trade-settings-draft-risk-loss-fill-${key}`),
    });
  const riskOut = () => container.querySelector('#dr-actual-risk')?.textContent;
  return { container, q, input, mode, fill, riskOut };
}

/** Type, then leave the field (the field commits on blur) */
function commit(el: HTMLInputElement, text: string) {
  act(() => typeInto(el, text));
  act(() => {
    fireEvent.focusOut(el);
  });
}

describe('DraftRiskSettings', () => {
  test('off by default: only the mode is disabled — the three numbers stay editable', () => {
    const { q, input, mode } = setup();
    expect(draftRiskNow().enabled).toBe(false);
    expect(mode('amount').hasAttribute('disabled')).toBe(true);
    // The order form's Loss size unit reads all three whatever the switch:
    // the stop % (#1972), the reward:risk and the default amount (#1974)
    for (const id of ['dr-value', 'dr-stop', 'dr-rr'])
      expect(input(id).disabled).toBe(false);
    expect(input('dr-value').value).toBe('100');
    expect(input('dr-rr').value).toBe('2');
    expect(input('dr-stop').value).toBe('50');
    expect(
      q.getByText(t('perp-trade-settings-draft-risk-stop-pct-note')),
    ).toBeTruthy();
    commit(input('dr-stop'), '20');
    commit(input('dr-rr'), '3.5');
    commit(input('dr-value'), '25');
    expect(draftRiskNow()).toMatchObject({
      enabled: false,
      costPct: 20,
      rewardRisk: 3.5,
      lossAmount: 25,
    });
  });

  test('stop distance by ATR (#2514): its rows replace the stop %, both keep their values', () => {
    const { q, input } = setup();
    const basis = (key: 'margin' | 'atr') =>
      q.getByRole('radio', {
        name: t(`perp-trade-settings-draft-risk-stop-basis-${key}`),
      });
    expect(basis('margin').getAttribute('aria-checked')).toBe('true');
    expect(input('dr-atr-mult')).toBeNull();
    commit(input('dr-stop'), '20');
    act(() => {
      fireEvent.click(basis('atr'));
    });
    expect(input('dr-stop')).toBeNull();
    expect(input('dr-atr-mult').value).toBe('1.5');
    expect(input('dr-atr-length').value).toBe('14');
    commit(input('dr-atr-mult'), '2');
    commit(input('dr-atr-length'), '21');
    expect(draftRiskNow()).toMatchObject({
      stopBasis: 'atr',
      atrMult: 2,
      atrLength: 21,
      costPct: 20,
    });
    // Out of range is refused, not clamped
    commit(input('dr-atr-length'), '200');
    commit(input('dr-atr-mult'), '0.1');
    expect(draftRiskNow()).toMatchObject({ atrMult: 2, atrLength: 21 });
    act(() => {
      fireEvent.click(basis('margin'));
    });
    expect(input('dr-stop').value).toBe('20');
  });

  test('turning it on enables the mode and is stored with the account', () => {
    const { q, mode } = setup();
    act(() => {
      fireEvent.click(
        q.getByRole('switch', {
          name: t('perp-trade-settings-draft-risk-enabled'),
        }),
      );
    });
    expect(draftRiskNow().enabled).toBe(true);
    expect(mode('amount').hasAttribute('disabled')).toBe(false);
  });

  test('"止损亏损额含手续费" (#2226): off by default, editable with the preset off, stored alone', () => {
    const { q } = setup();
    const fees = q.getByRole('switch', {
      name: t('perp-trade-settings-draft-risk-include-fees'),
    });
    expect(draftRiskNow().includeFees).toBe(false);
    expect(fees.getAttribute('aria-checked')).toBe('false');
    // The Loss unit reads it whatever the draft-line switch says
    expect(fees.hasAttribute('disabled')).toBe(false);
    act(() => {
      fireEvent.click(fees);
    });
    expect(draftRiskNow()).toMatchObject({ enabled: false, includeFees: true });
  });

  test('reward:risk and the loss amount stay shown and editable in stop-% mode (#1974)', () => {
    act(() => updateDraftRisk({ enabled: true }));
    const { container, input, mode } = setup();
    const unit = (id: string) =>
      input(id).parentElement?.querySelector('span')?.textContent;
    expect(unit('dr-value')).toBe('U');
    expect(unit('dr-stop')).toBe('%');

    act(() => {
      fireEvent.click(mode('stop-distance'));
    });
    expect(draftRiskNow().mode).toBe('costPct');
    expect(input('dr-value').disabled).toBe(false);
    expect(input('dr-stop').value).toBe('50');
    expect(input('dr-rr').disabled).toBe(false);
    commit(input('dr-rr'), '1');
    expect(draftRiskNow().rewardRisk).toBe(1);

    // Pressing the selected mode again doesn't empty the choice
    act(() => {
      fireEvent.click(mode('stop-distance'));
    });
    expect(draftRiskNow().mode).toBe('costPct');
    expect(container.textContent).toContain('%');
  });

  test('a valid value commits on blur and only that field is stored', () => {
    act(() => updateDraftRisk({ enabled: true }));
    const { input } = setup();
    commit(input('dr-value'), '250.5');
    commit(input('dr-rr'), '1.5');
    expect(draftRiskNow()).toEqual({
      enabled: true,
      mode: 'amount',
      lossAmount: 250.5,
      costPct: 50,
      rewardRisk: 1.5,
      includeFees: false,
      stopBasis: 'costPct',
      atrMult: 1.5,
      atrLength: 14,
      atrInterval: '1H',
    });
  });

  test('invalid input is refused, not rounded: shows why while typing, keeps the stored value', () => {
    act(() => updateDraftRisk({ enabled: true }));
    const { q, input, mode } = setup();
    const amount = input('dr-value');
    act(() => typeInto(amount, '100.001'));
    expect(amount.getAttribute('aria-invalid')).toBe('true');
    expect(
      q.getByText(
        t('perp-trade-settings-draft-risk-amount-invalid-v0', { v0: 2 }),
      ),
    ).toBeTruthy();
    act(() => {
      fireEvent.focusOut(amount);
    });
    expect(amount.value).toBe('100');
    expect(draftRiskNow().lossAmount).toBe(100);

    commit(input('dr-rr'), '10.1');
    expect(draftRiskNow().rewardRisk).toBe(2);
    expect(input('dr-rr').value).toBe('2');

    act(() => {
      fireEvent.click(mode('stop-distance'));
    });
    const pct = input('dr-stop');
    act(() => typeInto(pct, '81'));
    expect(
      q.getByText(
        t('perp-trade-settings-draft-risk-stop-pct-invalid-v0-v1', {
          v0: 1,
          v1: 80,
        }),
      ),
    ).toBeTruthy();
    act(() => {
      fireEvent.focusOut(pct);
    });
    commit(input('dr-stop'), '50.5');
    expect(draftRiskNow().costPct).toBe(50);
    commit(input('dr-stop'), '80');
    expect(draftRiskNow().costPct).toBe(80);
  });
});

describe('DraftRiskSettings: how the loss amount is filled (#2075)', () => {
  test('never set: the actual fill, loss amount 100 typed directly, risk % — when not bound', () => {
    const { fill, input, riskOut, container } = setup();
    expect(fill('actual').getAttribute('aria-checked')).toBe('true');
    expect(input('dr-value').disabled).toBe(false);
    expect(input('dr-value').value).toBe('100');
    expect(input('dr-balance')).toBeNull();
    expect(input('dr-risk')).toBeNull();
    // Unknown equity is "—", not 0%
    expect(riskOut()).toBe('—');
    expect(container.textContent).not.toContain('0.00%');
  });

  test('a failed equity read is "—" too', () => {
    const { riskOut } = setup({ accountId: undefined, error: 'unavailable' });
    expect(riskOut()).toBe('—');
  });

  test('actual: the risk % is the loss amount over live equity, shown not stored', () => {
    const { input, riskOut, q } = setup({
      accountId: '00000000-0000-4000-8000-000000000001',
      equityUsd: '5000',
    });
    expect(riskOut()).toBe('2.00%');
    expect(
      q.getByText(
        t('perp-trade-settings-draft-risk-actual-equity-v0', {
          v0: '5,000.00 USD',
        }),
      ),
    ).toBeTruthy();
    commit(input('dr-value'), '250');
    expect(riskOut()).toBe('5.00%');
    expect(draftRiskNow().lossAmount).toBe(250);
    // Display only: the doc carries no risk % for the actual fill
    expect(lossFillNow().riskPct).toBe(1);
  });

  test('manual: balance × risk % drives the loss amount, which is read-only there', () => {
    const { fill, input } = setup();
    act(() => {
      fireEvent.click(fill('manual'));
    });
    expect(input('dr-balance').value).toBe('10000');
    expect(input('dr-risk').value).toBe('1');
    expect(input('dr-value').disabled).toBe(true);
    expect(input('dr-value').value).toBe('100');
    expect(input('dr-actual-risk')).toBeNull();

    commit(input('dr-balance'), '25000');
    expect(draftRiskNow().lossAmount).toBe(250);
    expect(input('dr-value').value).toBe('250');
    commit(input('dr-risk'), '2.5');
    expect(draftRiskNow().lossAmount).toBe(625);
    expect(input('dr-value').value).toBe('625');
  });

  test('switching back and forth loses neither balance nor risk %', () => {
    const { fill, input } = setup();
    act(() => {
      fireEvent.click(fill('manual'));
    });
    commit(input('dr-balance'), '5000');
    commit(input('dr-risk'), '2');
    expect(draftRiskNow().lossAmount).toBe(100);

    act(() => {
      fireEvent.click(fill('actual'));
    });
    // The loss amount stays what manual made; now typed directly
    expect(input('dr-value').disabled).toBe(false);
    expect(input('dr-value').value).toBe('100');
    commit(input('dr-value'), '42');
    expect(draftRiskNow().lossAmount).toBe(42);

    act(() => {
      fireEvent.click(fill('manual'));
    });
    expect(input('dr-balance').value).toBe('5000');
    expect(input('dr-risk').value).toBe('2');
    expect(input('dr-value').value).toBe('100');
    expect(lossFillNow()).toEqual({
      fill: 'manual',
      accountBalance: 5000,
      riskPct: 2,
    });

    // Pressing the selected fill again doesn't empty the choice
    act(() => {
      fireEvent.click(fill('manual'));
    });
    expect(lossFillNow().fill).toBe('manual');
  });

  test('a pair under a cent is refused with its own reason; nothing stored', () => {
    const { fill, input, q } = setup();
    act(() => {
      fireEvent.click(fill('manual'));
    });
    commit(input('dr-risk'), '0.1');
    expect(draftRiskNow().lossAmount).toBe(10);
    const balance = input('dr-balance');
    act(() => typeInto(balance, '9'));
    expect(balance.getAttribute('aria-invalid')).toBe('true');
    expect(
      q.getByText(t('perp-trade-settings-draft-risk-loss-too-small')),
    ).toBeTruthy();
    act(() => {
      fireEvent.focusOut(balance);
    });
    expect(balance.value).toBe('10000');
    expect(draftRiskNow().lossAmount).toBe(10);

    // A balance invalid on its own says so, not "too small"
    act(() => typeInto(balance, '1.5'));
    expect(
      q.getByText(
        t('perp-trade-settings-draft-risk-account-balance-invalid-v0', {
          v0: '1,000,000,000,000',
        }),
      ),
    ).toBeTruthy();
  });
});
