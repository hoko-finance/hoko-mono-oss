import type { ExchangeAccount, ExchangeId } from '@hoko/schemas';
import { useExchangeAccounts } from '@/lib/exchange-accounts';
import {
  pickTradeAccountId,
  tradeAccountsOf,
  useTradeAccountStore,
} from '@/lib/trade-account-store';

export { pickTradeAccountId, tradeAccountsOf };

/**
 * The currently selected order account id for this exchange (see
 * pickTradeAccountId)
 */
export function useTradeAccountId(
  exchange: ExchangeId | undefined,
): string | undefined {
  const { data } = useExchangeAccounts();
  const stored = useTradeAccountStore((s) =>
    exchange ? s.byExchange[exchange] : undefined,
  );
  return exchange ? pickTradeAccountId(data, exchange, stored) : undefined;
}

/** The full row of the currently selected order account for this exchange */
export function useTradeAccount(
  exchange: ExchangeId | undefined,
): ExchangeAccount | undefined {
  const { data } = useExchangeAccounts();
  const id = useTradeAccountId(exchange);
  return id ? data?.find((a) => a.id === id) : undefined;
}

/** Write entry point for switching the order account */
export function useSetTradeAccount(): (
  exchange: ExchangeId,
  accountId: string,
) => void {
  return useTradeAccountStore((s) => s.setAccount);
}

/**
 * How an account is named in the UI: the user's own label first, then the
 * redacted Key; when neither exists (legacy bindings), fall back to the first
 * 6 chars of the id — the two accounts must be distinguishable somehow.
 */
export function tradeAccountLabel(a: ExchangeAccount): string {
  return a.label?.trim() || a.apiKeyMasked || a.id.slice(0, 6);
}

/**
 * One exchange + account dropdown item; `value` encoding: see
 * encodeTradeTarget
 */
export interface TradeTargetOption {
  value: string;
  exchange: ExchangeId;
  accountId?: string;
  label: string;
}

/**
 * Dropdown item value: `okx` or `okx:<accountId>`. Exchange ids contain no
 * colon, so it splits cleanly.
 */
export function encodeTradeTarget(
  exchange: ExchangeId,
  accountId: string | undefined,
): string {
  return accountId ? `${exchange}:${accountId}` : exchange;
}

export function decodeTradeTarget(value: string): {
  exchange: ExchangeId;
  accountId?: string;
} {
  const at = value.indexOf(':');
  if (at < 0) return { exchange: value as ExchangeId };
  return {
    exchange: value.slice(0, at) as ExchangeId,
    accountId: value.slice(at + 1),
  };
}

/**
 * Items of the "exchange + account" dropdown (shared by the perp / options
 * simple / pro pages, same wording).
 *
 * Each exchange gets one item per usable account: with one account it's the
 * original "OKX (ab****cd)" (#830: no selector with a single account), unless
 * the user named it — then "OKX · 策略号" like the multi-account items, since
 * a name the user gave is a better clue than the key (2026-10-27); with
 * multiple accounts there's one item each, distinguished by name. An
 * exchange with nothing bound gets a single name-only item.
 */
export function tradeTargetOptions(
  accounts: readonly ExchangeAccount[] | undefined,
  exchanges: readonly { id: ExchangeId; name: string }[],
): TradeTargetOption[] {
  return exchanges.flatMap(({ id, name }) => {
    const usable = tradeAccountsOf(accounts, id);
    if (usable.length === 0) {
      return [
        { value: encodeTradeTarget(id, undefined), exchange: id, label: name },
      ];
    }
    if (usable.length === 1) {
      const [a] = usable as [ExchangeAccount];
      return [
        {
          value: encodeTradeTarget(id, a.id),
          exchange: id,
          accountId: a.id,
          label: a.label?.trim()
            ? `${name} · ${a.label.trim()}`
            : a.apiKeyMasked
              ? `${name} (${a.apiKeyMasked})`
              : name,
        },
      ];
    }
    return usable.map((a) => ({
      value: encodeTradeTarget(id, a.id),
      exchange: id,
      accountId: a.id,
      label: `${name} · ${tradeAccountLabel(a)}`,
    }));
  });
}

/** Hook version of the dropdown items (see tradeTargetOptions) */
export function useTradeTargetOptions(
  exchanges: readonly { id: ExchangeId; name: string }[],
): TradeTargetOption[] {
  const { data } = useExchangeAccounts();
  return tradeTargetOptions(data, exchanges);
}

/**
 * Copy on the exchange trigger: the dropdown item of that exchange's
 * **currently selected** trading account, word for word — "OKX · 策略号" when
 * the account is named, else "OKX (ab****cd)" with one account and
 * "OKX · ab****cd" with several. The trigger used to always
 * print the redacted key, so picking a renamed account showed its name in the
 * list and its key once picked. Unbound: the bare name.
 */
export function tradeTargetLabel(
  accounts: readonly ExchangeAccount[] | undefined,
  exchange: ExchangeId,
  name: string,
  stored: string | undefined,
): string {
  const accountId = pickTradeAccountId(accounts, exchange, stored);
  return (
    tradeTargetOptions(accounts, [{ id: exchange, name }]).find(
      (o) => o.accountId === accountId,
    )?.label ?? name
  );
}

/**
 * Hook version of tradeTargetLabel, shared by the option (novice/pro) and
 * perp pages
 */
export function useTradeTargetLabel(): (
  exchange: ExchangeId,
  name: string,
) => string {
  const { data } = useExchangeAccounts();
  const byExchange = useTradeAccountStore((s) => s.byExchange);
  return (exchange, name) =>
    tradeTargetLabel(data, exchange, name, byExchange[exchange]);
}

/**
 * Request type for trading mutations (#830): `accountId` **must be written
 * out** (the value may be undefined — when the exchange has no account
 * bound). It's optional in the schema (during the transition the server must
 * accept the old frontend), but a frontend that omits it hits
 * `account_required` with multiple accounts, or worse — acts on another
 * account's row in the panel. Making it a required key turns any omission
 * red at compile time.
 *
 * Value rule: the order panel uses the currently selected account
 * (useTradeAccountId); cancel / amend / close / attach on a panel row use
 * **that row's** `accountId`.
 */
export type AccountScoped<T> = Omit<T, 'accountId'> & {
  accountId: string | undefined;
};
