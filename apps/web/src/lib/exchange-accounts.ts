import {
  type AccountLimits,
  DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE,
  DEFAULT_MAX_ACCOUNTS_PER_USER,
  type EquityErrorCode,
  type ExchangeId,
} from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { missingIpsFor } from '@/lib/egress';
import {
  pickTradeAccountId,
  useTradeAccountStore,
} from '@/lib/trade-account-store';

/**
 * Short labels for equity fetch failure reasons; what to do about them is
 * explained by the banner at the top of the workspace. The top-bar
 * connection tooltip and the exchange management page share the wording —
 * the same account described two ways in two places would look like two
 * problems.
 */
export const EQUITY_ERROR_LABEL: Record<EquityErrorCode, string> = {
  ip_rejected: t('exchange-ip-not-allowlisted'),
  invalid_key: t('exchange-key-no-longer-valid'),
  unsupported: t('exchange-reads-not-supported-yet'),
  unavailable: t('exchange-temporarily-unreachable'),
};

/** List of bound exchange accounts (GET /exchange-accounts) */
export function useExchangeAccounts() {
  return useQuery({
    queryKey: ['exchange-accounts'],
    queryFn: async ({ signal }) => {
      const res = await api['exchange-accounts'].$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok)
        throw new Error(t('exchange-failed-load-connected-accounts'));
      return res.json();
    },
    // Refetch every 15s while failed: this data is upstream of the market
    // environment gate — the option page's expiry / option chain queries
    // are unpaused via useExchangeSimulated, and disabled queries in
    // react-query are always isPending. Without auto-recovery, one failure
    // window (slow cold start, network blip) would leave the option page on
    // "加载中" (Loading) until the user switches windows and comes back.
    refetchInterval: (query) =>
      query.state.status === 'error' ? 15_000 : false,
  });
}

/**
 * Whether this account may bind demo trading keys (GET
 * /exchange-accounts/capabilities).
 *
 * The check is on the server (internal account allowlist, see the api's
 * lib/simulated-access.ts); the frontend only gets the verdict: the list is
 * two real email addresses, and putting it in the frontend would publish it
 * with the build output.
 *
 * Returns undefined = not known yet (loading or request failed). Callers
 * always render it as "not available" — the binding endpoint uses the same
 * gate, and drawing the checkbox only to be rejected by the server is more
 * confusing than not showing it. The verdict almost never changes, so it's
 * cached longer and not polled.
 */
export function useSimulatedAccess(): boolean | undefined {
  return useBindCapabilities().data?.simulated;
}

/**
 * Binding count caps (#832): sent by the server from the
 * `MAX_ACCOUNTS_PER_*` env vars, the same numbers the binding endpoint uses
 * to detect overflow. Until received, @hoko/schemas' defaults apply — this
 * only affects whether "bind another" is grayed out; on a real overflow the
 * server still returns 409 account_limit.
 */
export function useAccountLimits(): AccountLimits {
  return (
    useBindCapabilities().data?.limits ?? {
      perExchange: DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE,
      perUser: DEFAULT_MAX_ACCOUNTS_PER_USER,
    }
  );
}

/**
 * GET /exchange-accounts/capabilities (whether demo trading is available +
 * count caps)
 */
function useBindCapabilities() {
  return useQuery({
    // Deliberately not under the ['exchange-accounts'] prefix: that key is
    // invalidated all over after bind/unbind, while this verdict is
    // unrelated to which accounts are bound, so refetching along would be
    // wasted work
    queryKey: ['exchange-capabilities'],
    queryFn: async ({ signal }) => {
      const res = await api['exchange-accounts'].capabilities.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok)
        throw new Error(t('exchange-failed-load-connection-options'));
      return res.json();
    },
    staleTime: 5 * 60_000,
  });
}

/**
 * Inventory of in-flight data before unbinding (GET
 * /exchange-accounts/:id/pending-activity): the unbind confirm dialog names
 * what "can no longer be managed after unbinding", and concrete numbers are
 * what make it convincing. One exchange may have several bound accounts,
 * queried one by one and summed; any failure fails the whole thing — a
 * half-counted number is more dangerous than none, so the dialog falls back
 * to a generic warning without numbers. Not cached (recounted every time the
 * dialog opens): it's the number an irreversible decision is about to be
 * based on.
 */
export function usePendingActivity(accountIds: string[]) {
  return useQuery({
    queryKey: ['pending-activity', [...accountIds].sort()],
    enabled: accountIds.length > 0,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      // The server times out each upstream call at 8s (orders and positions
      // in parallel); the whole request gets 12s here
      const counts = await Promise.all(
        accountIds.map(async (id) => {
          const res = await api['exchange-accounts'][':id'][
            'pending-activity'
          ].$get({ param: { id } }, queryInit(signal, 12_000));
          if (!res.ok)
            throw new Error(t('exchange-failed-check-orders-positions-flight'));
          return res.json();
        }),
      );
      return counts.reduce(
        (acc, c) => ({
          openOrders: acc.openOrders + c.openOrders,
          positions: acc.positions + c.positions,
        }),
        { openOrders: 0, positions: 0 },
      );
    },
  });
}

/**
 * Rename an account's display name (PATCH /exchange-accounts/:id, #831).
 * When one exchange has several bound accounts, the trading page's account
 * dropdown tells them apart by it; empty string = clear the name and go back
 * to showing the masked key.
 */
export function useRenameExchangeAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['exchange_rename'],
    mutationFn: async (args: { id: string; label: string }) => {
      const res = await api['exchange-accounts'][':id'].$patch({
        param: { id: args.id },
        json: { label: args.label },
      });
      if (!res.ok) throw new Error(t('exchange-rename-failed'));
      return res.json();
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['exchange-accounts'] });
    },
  });
}

/**
 * One-click unbind (DELETE /exchange-accounts/:id): the server destroys the
 * ciphertext immediately and keeps the row for audit. One exchange may have
 * several bound accounts, deleted one by one; any failure fails the whole
 * thing, and the page keeps the error message accordingly, but still
 * refreshes the list — on partial success the user can see which ones
 * actually remain.
 */
export function useUnbindExchange() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['exchange_unbind'],
    mutationFn: async (accountIds: string[]) => {
      const results = await Promise.allSettled(
        accountIds.map(async (id) => {
          const res = await api['exchange-accounts'][':id'].$delete({
            param: { id },
          });
          if (!res.ok) throw new Error(t('exchange-failed-disconnect'));
        }),
      );
      if (results.some((r) => r.status === 'rejected'))
        throw new Error(t('exchange-failed-disconnect'));
    },
    onSettled: () => {
      // The top connection status, trading page guards and the workspace
      // total-assets card all depend on these two queries
      void queryClient.invalidateQueries({ queryKey: ['exchange-accounts'] });
      void queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

/**
 * Environment of the exchange's trading account: true = demo trading,
 * false = live, undefined = the account list hasn't returned yet
 * (environment unknown). Market data must follow the trading account —
 * Deribit Test and live have separate order books, and showing/pricing live
 * quotes for a demo account would hit opponent prices that don't exist, so
 * market queries should stay paused while the environment is unknown
 * (enabled: simulated !== undefined) rather than fetching live first.
 * A failed account list request also counts as unknown — a user with a demo
 * account fetching live data during the failure window would get wrong
 * quotes, so better to pause and wait for the retry.
 * The account is the exchange's **currently selected** trading account
 * (#830, lib/trade-account) — one exchange can have one live and one demo
 * account, and the market environment must follow the selected one. Unbound
 * counts as live (the server's dev-hosted account is judged separately from
 * .env, which can't be known here; impact limited to local dev).
 */
export function useExchangeSimulated(
  exchange: ExchangeId,
): boolean | undefined {
  const { data } = useExchangeAccounts();
  const stored = useTradeAccountStore((s) => s.byExchange[exchange]);
  if (data === undefined) return undefined;
  const accountId = pickTradeAccountId(data, exchange, stored);
  return data.find((a) => a.id === accountId)?.simulated ?? false;
}

/**
 * Upstream failure state of the market environment gate: when the account
 * list can't be fetched and there's no cache, useExchangeSimulated stays
 * undefined, and every market query hanging off it (enabled: simulated !==
 * undefined) is disabled — in react-query disabled also means isPending, so
 * the page just shows "加载中" (Loading) forever while each query's own
 * isError branch (with a retry button) is never reached. The option page
 * uses this hook to state the upstream failure explicitly, and retry
 * targets the account list itself (once fetched, simulated has a value and
 * the gate lifts automatically; the failure state also has a 15s auto
 * refetch as fallback).
 */
export function useMarketEnvError(): { retry: () => void } | undefined {
  const q = useExchangeAccounts();
  if (!q.isError || q.data !== undefined) return undefined;
  return { retry: () => void q.refetch() };
}

/**
 * Number of connected exchanges (deduped by exchange; loading/failure counts
 * as 0)
 */
export function useBoundExchangeCount(): number {
  const { data } = useExchangeAccounts();
  return new Set((data ?? []).map((a) => a.exchange)).size;
}

/**
 * Exchanges whose allowlist is missing our egress IPs (complete at binding
 * time, but the user later changed the allowlist on the exchange).
 * Such accounts read and place manual orders normally; only the trigger /
 * chase orders sent by engine get rejected by the exchange at the moment
 * they actually trigger — without an alert, users think their orders are
 * resting fine.
 * Data comes from the account row's lastCheck: each portfolio refresh
 * re-checks and writes back, so later changes surface after the next
 * portfolio refresh + account list refetch (mount / window focus).
 */
export function useWhitelistGaps(): {
  exchange: ExchangeId;
  missing: string[];
}[] {
  const { data } = useExchangeAccounts();
  const byExchange = new Map<ExchangeId, string[]>();
  for (const account of data ?? []) {
    const missing = missingIpsFor(account);
    if (!missing.length) continue;
    const merged = new Set([
      ...(byExchange.get(account.exchange) ?? []),
      ...missing,
    ]);
    byExchange.set(account.exchange, [...merged]);
  }
  return [...byExchange].map(([exchange, missing]) => ({ exchange, missing }));
}

/**
 * Tone of the top nav's "已连接" (Connected) indicator (connection quality,
 * not binding count):
 * unbound → faint; only 1 exchange and its connection failed → down (red,
 * nothing works); any one of several failed → warning (yellow, partially
 * available); otherwise → up (green).
 * Before portfolio returns it counts as up, avoiding a red flash while
 * loading.
 * Connected but with our egress IP missing from the allowlist → also
 * warning (yellow): a green light would make users think all is well, and
 * this is exactly the "fine normally, fails on trigger" kind of problem.
 */
export function useExchangeConnectionStatus(): {
  count: number;
  failedCount: number;
  whitelistGaps: { exchange: ExchangeId; missing: string[] }[];
  tone: 'faint' | 'up' | 'warning' | 'down';
} {
  const count = useBoundExchangeCount();
  // Shares the workspace's query key, so no extra requests
  const { data } = usePortfolio();
  const whitelistGaps = useWhitelistGaps();
  const failed = new Set(
    (data?.accounts ?? []).filter((a) => a.equityError).map((a) => a.exchange),
  );
  const failedCount = failed.size;
  if (count === 0)
    return { count, failedCount: 0, whitelistGaps: [], tone: 'faint' };
  const base = { count, failedCount, whitelistGaps };
  // Connection failure is more severe and takes precedence for the tone; a
  // missing allowlist entry decides the color only when nothing failed
  if (failedCount === 0)
    return { ...base, tone: whitelistGaps.length ? 'warning' : 'up' };
  return { ...base, tone: count === 1 ? 'down' : 'warning' };
}

/**
 * Asset summary of bound accounts (GET /exchange-accounts/portfolio, fetching
 * live equity from the exchange per account)
 */
export function usePortfolio() {
  return useQuery({
    queryKey: ['portfolio'],
    queryFn: async ({ signal }) => {
      // The server has an 8s per-account timeout fallback; the whole request
      // gets 15s here
      const res = await api['exchange-accounts'].portfolio.$get(
        undefined,
        queryInit(signal, 15_000),
      );
      if (!res.ok) throw new Error(t('exchange-failed-load-balances'));
      return res.json();
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

/**
 * Position summary of bound accounts (GET /exchange-accounts/positions).
 * Unrealized PnL moves with the market, so it refreshes more often than
 * total assets (30s).
 */
export function usePositions() {
  return useQuery({
    queryKey: ['positions'],
    queryFn: async ({ signal }) => {
      // The server has an 8s per-account timeout fallback; the whole request
      // gets 15s here
      const res = await api['exchange-accounts'].positions.$get(
        undefined,
        queryInit(signal, 15_000),
      );
      if (!res.ok) throw new Error(t('exchange-failed-load-positions'));
      return res.json();
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}
