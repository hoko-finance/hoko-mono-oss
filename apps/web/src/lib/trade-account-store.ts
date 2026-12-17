import type { ExchangeAccount, ExchangeId } from '@hoko/schemas';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { modeScopedKey } from './paper-mode';

/**
 * "Which account is currently used for placing orders" (#830).
 *
 * Once one exchange can bind multiple accounts (epic #833), picking the
 * exchange no longer determines which account the order lands on: with
 * multiple accounts and no accountId in the request, the server returns
 * `account_required` rather than choosing for the user. So the selection is
 * upgraded from "exchange" to "exchange + account".
 *
 * Storage: **one account remembered per exchange** (`byExchange`), stored
 * separately from "which exchange" — each page's exchange selection stays as
 * is (perps' `hoko-perp-exchange`, the options page's page state); this only
 * answers "which account for this exchange". The upside is that old persisted
 * keys need no migration: when nothing is stored (old users, new devices) or
 * the remembered account has been unbound, it falls back to that exchange's
 * **earliest bound** account.
 *
 * Why default to the earliest rather than the latest binding: binding a second
 * account shouldn't silently swap out the one currently in use. The account
 * list endpoint returns newest-first by creation time, so "earliest" = that
 * exchange's last entry.
 */
interface TradeAccountState {
  byExchange: Partial<Record<ExchangeId, string>>;
  setAccount: (exchange: ExchangeId, accountId: string) => void;
}

export const useTradeAccountStore = create<TradeAccountState>()(
  persist(
    (set) => ({
      byExchange: {},
      setAccount: (exchange, accountId) =>
        set((s) => ({
          byExchange: { ...s.byExchange, [exchange]: accountId },
        })),
    }),
    // Mode-scoped (epic #2346): these are account ids of one database. A
    // live id carried into paper mode matches nothing there (and the
    // reverse), and the fallback would quietly pick another account
    { name: modeScopedKey('hoko-trade-account') },
  ),
);

/**
 * Accounts that can place orders: that exchange's active bindings, in binding
 * order (earliest first)
 */
export function tradeAccountsOf(
  accounts: readonly ExchangeAccount[] | undefined,
  exchange: ExchangeId,
): ExchangeAccount[] {
  return (accounts ?? [])
    .filter((a) => a.exchange === exchange && a.status === 'active')
    .reverse();
}

/**
 * Use the remembered account if still usable, otherwise fall back to the
 * earliest bound one; undefined when the exchange has no usable account (the
 * request carries no accountId and the server treats it as "unbound / dev
 * hosted").
 */
export function pickTradeAccountId(
  accounts: readonly ExchangeAccount[] | undefined,
  exchange: ExchangeId,
  stored: string | undefined,
): string | undefined {
  const usable = tradeAccountsOf(accounts, exchange);
  if (stored && usable.some((a) => a.id === stored)) return stored;
  return usable[0]?.id;
}
