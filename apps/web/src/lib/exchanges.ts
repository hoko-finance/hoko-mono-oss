import {
  type AccountLimits,
  DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE,
  DEFAULT_MAX_ACCOUNTS_PER_USER,
  MULTI_ACCOUNTS_PER_EXCHANGE,
} from '@hoko/schemas';

/**
 * Defaults used when server-provided caps aren't available (see
 * useAccountLimits)
 */
const DEFAULT_LIMITS: AccountLimits = {
  perExchange: DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE,
  perUser: DEFAULT_MAX_ACCOUNTS_PER_USER,
};

import { t } from '@/i18n';

/**
 * Static metadata for bindable exchanges (logo / copy / per-exchange binding
 * differences).
 *
 * Originally defined in pages/api-binding.tsx and imported back from it by 6
 * modules; register-exchange-picker needs the logos too, while api-binding
 * uses that component, so leaving it in the page would create a circular
 * dependency — hence moved down into lib.
 *
 * This table only describes "how to bind"; sign-up links and sign-up offers
 * are in `EXCHANGE_SIGNUPS` in `lib/exchange-signup.ts` (don't put
 * percentages here).
 */
export const EXCHANGES = [
  {
    id: 'okx',
    logo: '/images/logos/okx-black-and-white.svg',
    name: 'OKX',
    desc: t('shell-spot-perps-options-us-stocks'),
    needPassphrase: true,
    supportsSimulated: true, // Demo Trading
  },
  {
    id: 'bitget',
    logo: '/images/logos/bitget.svg',
    name: 'Bitget',
    desc: t('shell-spot-perps-options-us-stocks'),
    needPassphrase: true,
    supportsSimulated: true, // Demo Trading
  },
  {
    id: 'deribit',
    logo: '/images/logos/deribit.svg',
    name: 'Deribit',
    desc: t('shell-spot-options'),
    needPassphrase: false,
    // Test environment (test.deribit.com), account system isolated from live
    supportsSimulated: true,
  },
] as const;

export type ExchangeMeta = (typeof EXCHANGES)[number];

/**
 * Exchange display name; ids not in the table (newly integrated, entry not
 * yet added) are echoed as is rather than rendering undefined
 */
export function exchangeName(id: string): string {
  return EXCHANGES.find((e) => e.id === id)?.name ?? id;
}

/**
 * Copy for the "bind / manage" entry: when nothing "new" is left to bind, it
 * switches to "manage" — still saying "绑定新交易所" (Bind a new exchange)
 * would be an empty promise, since inside there's only rebind and unbind.
 * When everything is bound we change the wording rather than hide the entry:
 * unbind/rebind still go through here, and hiding it removes the exit.
 *
 * What "can still bind" means follows MULTI_ACCOUNTS_PER_EXCHANGE (#831):
 * - off: one account per exchange; full once every exchange in the table is
 *   bound;
 * - on: several per exchange; full by count caps (server-provided, see
 *   useAccountLimits) — total cap reached, or every exchange at its
 *   per-exchange cap.
 *
 * Input is the exchange ids of bound accounts (one entry per account,
 * repeats allowed); ids not in the table aren't counted, or a newly
 * integrated exchange without an entry would make "full" wrong.
 */
export function bindEntryLabel(
  boundExchanges: readonly string[],
  limits: AccountLimits = DEFAULT_LIMITS,
  multi: boolean = MULTI_ACCOUNTS_PER_EXCHANGE,
): string {
  return canBindMore(boundExchanges, limits, multi)
    ? t('shell-connect-another-exchange-api')
    : t('shell-manage-exchange-apis');
}

/** Whether one more account can be bound (definition: see bindEntryLabel) */
export function canBindMore(
  boundExchanges: readonly string[],
  limits: AccountLimits = DEFAULT_LIMITS,
  multi: boolean = MULTI_ACCOUNTS_PER_EXCHANGE,
): boolean {
  const known = boundExchanges.filter((id) =>
    EXCHANGES.some((e) => e.id === id),
  );
  if (!multi) {
    const bound = new Set(known);
    return EXCHANGES.some((e) => !bound.has(e.id));
  }
  if (boundExchanges.length >= limits.perUser) return false;
  return EXCHANGES.some(
    (e) => !exchangeFull(boundExchanges, e.id, limits, multi),
  );
}

/**
 * Whether this exchange can take one more account. In single-key mode "bound"
 * means full (binding again is a rebind, via "重新绑定" (Rebind) on the
 * binding page); in multi-account mode it's judged by the per-exchange and
 * total caps.
 */
export function exchangeFull(
  boundExchanges: readonly string[],
  exchange: string,
  limits: AccountLimits = DEFAULT_LIMITS,
  multi: boolean = MULTI_ACCOUNTS_PER_EXCHANGE,
): boolean {
  const here = boundExchanges.filter((id) => id === exchange).length;
  if (!multi) return here > 0;
  return here >= limits.perExchange || boundExchanges.length >= limits.perUser;
}
