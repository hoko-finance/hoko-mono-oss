import { type UserLang, WATCHLIST_GROUPS_MAX } from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import {
  EMPTY_WATCHLIST,
  type MoveTarget,
  normalizeWatchlist,
  type Watchlist,
  withGroupOrder,
  withMove,
  withOrder,
  withoutGroup,
  withStar,
} from '@/lib/watchlist-groups';

/**
 * Account-level preferences (UI language, watchlist).
 *
 * Why language goes to the server rather than staying in localStorage: push
 * notifications and Telegram are sent by the **server**, usually while the
 * user doesn't have the page open, so the server can only take the language
 * from the account. As a bonus, "same language after logging in on another
 * device" holds.
 *
 * The watchlist lands on the account for the same reason: the mobile PWA and
 * the desktop are two devices, and a star tapped on the phone must show up on
 * the computer too.
 */

const KEY = ['user-preferences'] as const;

/**
 * `lang` null = never set (not the same as "set to Chinese"; see the comment
 * in schemas)
 */
export function useUserPreferences() {
  return useQuery({
    queryKey: KEY,
    queryFn: async ({ signal }) => {
      const res = await api.preferences.$get(undefined, queryInit(signal));
      if (!res.ok) throw new Error(t('shell-failed-load-account-settings'));
      return res.json();
    },
    // Preferences don't change on their own (only the user changes them), so
    // asking once on entry is enough; changes are written back to the cache by
    // the mutation
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
}

export function useSetUserLanguage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (lang: UserLang) => {
      // Idempotent write, so a timeout is safe: the caller (settings page)
      // waits for it to settle before switching language, and hanging would
      // keep the button spinning
      const res = await api.preferences.language.$put(
        { json: { lang } },
        { init: { signal: AbortSignal.timeout(10_000) } },
      );
      if (!res.ok) throw new Error(t('shell-failed-save-language-setting'));
      return res.json();
    },
    onSuccess: (data) => queryClient.setQueryData(KEY, data),
  });
}

// —— Watchlist ——

const WATCHLIST_KEY = ['perp-watchlist'] as const;

/**
 * Watchlist (the "自选" (Watchlist) tab in the contract picker dropdown, the
 * status bar strip). **Cross-exchange**: it stores unified symbols, so
 * switching exchange doesn't affect the list; when a coin isn't listed on the
 * current exchange the caller leaves it out (reasons in schemas'
 * perpWatchlist). With groups (#2276): `items` / `groups`, display order in
 * `symbols` (lib/watchlist-groups.ts).
 *
 * Same caching strategy as language: only the user can change it, ask once on
 * entry, then written back by the mutations.
 */
export function usePerpWatchlist() {
  return useQuery({
    queryKey: WATCHLIST_KEY,
    queryFn: async ({ signal }): Promise<Watchlist> => {
      const res = await api.preferences.watchlist.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('shell-failed-load-watchlist'));
      return normalizeWatchlist(await res.json());
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
}

/** Error codes the watchlist writes answer with (api routes/preferences.ts) */
type WatchErrorCode =
  | 'watchlist_full'
  | 'watchlist_changed'
  | 'watchlist_groups_full'
  | 'watchlist_group_not_found'
  | 'watchlist_group_name_taken'
  | 'watchlist_group_name_reserved'
  | 'watchlist_group_name_invalid';

function watchErrorText(code: string | undefined): string {
  switch (code as WatchErrorCode | undefined) {
    case 'watchlist_full':
      return t('shell-watchlist-full-remove-few-before-adding');
    case 'watchlist_changed':
      return t('shell-watchlist-changed-elsewhere-drag-again');
    case 'watchlist_groups_full':
      return t('shell-watchlist-groups-full', { v0: WATCHLIST_GROUPS_MAX });
    case 'watchlist_group_not_found':
      return t('shell-watchlist-group-gone');
    case 'watchlist_group_name_taken':
      return t('shell-watchlist-group-name-taken');
    case 'watchlist_group_name_reserved':
    case 'watchlist_group_name_invalid':
      return t('shell-watchlist-group-name-invalid');
    default:
      return t('shell-failed-save-watchlist');
  }
}

/**
 * A refused write. `list` = the server's current watchlist, sent with 409
 * `watchlist_changed` (another device changed the set): the cache takes it
 * instead of rolling back to the pre-change value, which is stale too
 */
class WatchlistWriteError extends Error {
  constructor(
    readonly code: string | undefined,
    readonly list: Watchlist | undefined,
  ) {
    super(watchErrorText(code));
  }
}

async function writeOrThrow(
  send: () => Promise<{ ok: boolean; json(): Promise<unknown> }>,
): Promise<Watchlist> {
  const res = await send();
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    symbols?: string[];
  };
  if (!res.ok) {
    throw new WatchlistWriteError(
      body.error,
      body.error === 'watchlist_changed' && Array.isArray(body.symbols)
        ? normalizeWatchlist(body as Watchlist)
        : undefined,
    );
  }
  return normalizeWatchlist(body as Watchlist);
}

/** Idempotent-or-refused writes, so a timeout can't leave a half state */
const WRITE_INIT = () => ({ init: { signal: AbortSignal.timeout(10_000) } });

/**
 * One watchlist write. `optimistic` = the value to show before the server
 * answers (stars, moves, orders: a dropped row snapping back until the
 * round trip ends reads as "it didn't take"); without it (group create /
 * rename / delete) the cache changes when the answer lands. Failure rolls
 * back and toasts; a 409 with a list takes the server's list; a group gone
 * on another device refetches.
 *
 * Never retried (react-query mutations default to 0; see providers.tsx):
 * these are user actions, the user repeats them if they want.
 */
function useWatchlistWrite<V>(
  send: (v: V) => Promise<{ ok: boolean; json(): Promise<unknown> }>,
  optimistic?: (w: Watchlist, v: V) => Watchlist,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (v: V) => writeOrThrow(() => send(v)),
    onMutate: async (v) => {
      if (!optimistic) return { prev: undefined };
      // Cancel the in-flight GET: it may carry an old list without this
      // change and overwrite the optimistic value when it lands
      await queryClient.cancelQueries({ queryKey: WATCHLIST_KEY });
      const prev = queryClient.getQueryData<Watchlist>(WATCHLIST_KEY);
      queryClient.setQueryData(
        WATCHLIST_KEY,
        optimistic(prev ?? EMPTY_WATCHLIST, v),
      );
      return { prev };
    },
    onError: (e: Error, _v, ctx) => {
      if (e instanceof WatchlistWriteError && e.list) {
        queryClient.setQueryData(WATCHLIST_KEY, e.list);
      } else if (ctx?.prev) {
        queryClient.setQueryData(WATCHLIST_KEY, ctx.prev);
      }
      if (
        e instanceof WatchlistWriteError &&
        e.code === 'watchlist_group_not_found'
      ) {
        void queryClient.invalidateQueries({ queryKey: WATCHLIST_KEY });
      }
      toast.error(e.message);
    },
    onSuccess: (data) => queryClient.setQueryData(WATCHLIST_KEY, data),
  });
}

/**
 * Star / unstar a contract; `groupId` stars it into that group (#2276, the
 * 合约 tab's "加入自选到…").
 *
 * **Optimistic**: tapping the star is a light interaction in the dropdown;
 * making the star solid only after a round trip makes users think it didn't
 * take, so they tap again — which un-stars what they just starred.
 */
export function useTogglePerpWatch() {
  return useWatchlistWrite(
    (v: { symbol: string; starred: boolean; groupId?: string | null }) =>
      api.preferences.watchlist.$put(
        {
          json: {
            symbol: v.symbol,
            starred: v.starred,
            ...(v.groupId ? { groupId: v.groupId } : {}),
          },
        },
        WRITE_INIT(),
      ),
    (w, v) => withStar(w, v.symbol, v.starred, v.groupId ?? null),
  );
}

/**
 * Save a manual order of the watchlist (#1854): the **complete** list in the
 * new order (why the whole list, see schemas' reorderWatchlistRequest).
 * Group membership doesn't change here (withOrder)
 */
export function useReorderPerpWatchlist() {
  return useWatchlistWrite(
    (symbols: string[]) =>
      api.preferences.watchlist.order.$put({ json: { symbols } }, WRITE_INIT()),
    (w, symbols) => withOrder(w, symbols),
  );
}

/** One starred symbol into a group / position (#2276: drag, "移到分组") */
export function useMovePerpWatch() {
  return useWatchlistWrite(
    (m: MoveTarget) =>
      api.preferences.watchlist.move.$put({ json: m }, WRITE_INIT()),
    (w, m) => withMove(w, m),
  );
}

/**
 * New group (placed first); `symbol` goes into it in the same request,
 * starred if it wasn't. Not optimistic: the group's id comes from the server,
 * and a refused name must not flash a group in
 */
export function useCreateWatchGroup() {
  return useWatchlistWrite((v: { name: string; symbol?: string }) =>
    api.preferences.watchlist.groups.$post({ json: v }, WRITE_INIT()),
  );
}

export function useRenameWatchGroup() {
  return useWatchlistWrite((v: { id: string; name: string }) =>
    api.preferences.watchlist.groups[':id'].$patch(
      { param: { id: v.id }, json: { name: v.name } },
      WRITE_INIT(),
    ),
  );
}

/** Delete a group; its stars go back to 「未分组」 */
export function useDeleteWatchGroup() {
  return useWatchlistWrite(
    (id: string) =>
      api.preferences.watchlist.groups[':id'].$delete(
        { param: { id } },
        WRITE_INIT(),
      ),
    (w, id) => withoutGroup(w, id),
  );
}

/** All groups in a new order (the full order, see mergeGroupOrder) */
export function useReorderWatchGroups() {
  return useWatchlistWrite(
    (ids: string[]) =>
      api.preferences.watchlist.groups.order.$put(
        { json: { ids } },
        WRITE_INIT(),
      ),
    (w, ids) => withGroupOrder(w, ids),
  );
}
