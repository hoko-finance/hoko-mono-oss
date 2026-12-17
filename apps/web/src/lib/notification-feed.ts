import type { NotificationGroup, NotificationItem } from '@hoko/schemas';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { usePageSize } from '@/stores/ui';

/**
 * Data layer for the in-app notification list and Telegram binding.
 *
 * Division of labor with `lib/notifications.ts`: that one handles **local
 * capabilities** (permission, category toggles, browser subscription), this
 * one **server data** (list, unread count, Telegram ledger). They're split
 * because the former works fully without a server (notifications while the
 * page is open), while the latter always goes through the API.
 */

export type { NotificationItem };

const FEED_KEY = ['notifications', 'feed'] as const;
const UNREAD_KEY = ['notifications', 'unread'] as const;
const TELEGRAM_KEY = ['notifications', 'telegram'] as const;

/**
 * Polling interval for the top-bar bell's unread count. Arriving pushes also
 * invalidate proactively; this is just the fallback
 */
const UNREAD_POLL_MS = 60_000;

/**
 * In-app notification list (cursor pagination).
 *
 * An infinite query rather than a page parameter: the notification stream
 * **keeps growing**, and offset pagination duplicates or skips rows when
 * "new notifications arrive while paging". The server provides a keyset
 * cursor; the client just sends back the previous page's nextCursor as is.
 */
export function useNotificationFeed(group?: NotificationGroup) {
  // Page size is a global setting (see lib/page-size.ts); it's in the
  // queryKey for the same reason as other paginated lists — the cursor
  // counts rows, so changing page size must restart from page one
  const limit = usePageSize();
  return useInfiniteQuery({
    queryKey: [...FEED_KEY, group ?? 'all', limit],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const res = await api.notifications.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(group ? { group } : {}),
            limit: String(limit),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('notify-failed-load-notifications'));
      return res.json();
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/**
 * Unread count (the top-bar red dot). The list page reads it too, so it's a
 * separate query to avoid coupling with pagination
 */
export function useUnreadNotificationCount() {
  return useQuery({
    queryKey: UNREAD_KEY,
    queryFn: async ({ signal }) => {
      const res = await api.notifications.$get(
        { query: {} },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('notify-failed-load-unread-count'));
      return (await res.json()).unreadCount;
    },
    refetchInterval: UNREAD_POLL_MS,
    // Background tabs needn't poll: refetchOnWindowFocus catches up on return
    // to the foreground
    refetchIntervalInBackground: false,
  });
}

/** Mark as read. No ids = mark all read */
export function useMarkNotificationsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ids?: string[]) => {
      const res = await api.notifications.read.$post({
        json: ids ? { ids } : {},
      });
      if (!res.ok) throw new Error(t('notify-failed-mark-read'));
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: FEED_KEY });
      void queryClient.invalidateQueries({ queryKey: UNREAD_KEY });
    },
  });
}

// —— Telegram binding ——

/**
 * @param pollMs Passing a value enables polling. Pass it only during the few
 * minutes of "waiting for the user to send the code to the Bot": binding
 * completes in another app and no event comes back to this page, so without
 * polling the UI would sit on "把这段发给 Bot" (Send this to the Bot) until
 * the user refreshes manually.
 */
export function useTelegramStatus(options: { pollMs?: number } = {}) {
  return useQuery({
    queryKey: TELEGRAM_KEY,
    queryFn: async ({ signal }) => {
      const res = await api.notifications.telegram.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok)
        throw new Error(t('notify-failed-load-telegram-connection-status'));
      return res.json();
    },
    ...(options.pollMs ? { refetchInterval: options.pollMs } : {}),
  });
}

function useInvalidateTelegram() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: TELEGRAM_KEY });
  };
}

/**
 * Fetch a binding code. Codes are valid for 10 minutes and single-use, so
 * **every button click fetches a new one**, uncached — caching an
 * already-used code would give the user's second click a link that's bound
 * to fail.
 */
export function useTelegramLinkCode() {
  return useMutation({
    mutationFn: async () => {
      const res = await api.notifications.telegram['link-code'].$post();
      if (res.status === 503)
        throw new Error(t('notify-server-has-no-telegram-bot-configured'));
      if (!res.ok)
        throw new Error(t('notify-failed-get-link-please-try-again'));
      return res.json();
    },
  });
}

export function useSetTelegramBindingEnabled() {
  const invalidate = useInvalidateTelegram();
  return useMutation({
    mutationFn: async (input: { id: string; enabled: boolean }) => {
      const res = await api.notifications.telegram[':id'].$patch({
        param: { id: input.id },
        json: { enabled: input.enabled },
      });
      if (!res.ok)
        throw new Error(t('notify-update-failed-please-try-again-shortly'));
      return res.json();
    },
    onSettled: invalidate,
  });
}

export function useDeleteTelegramBinding() {
  const invalidate = useInvalidateTelegram();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await api.notifications.telegram[':id'].$delete({
        param: { id },
      });
      if (!res.ok)
        throw new Error(t('notify-failed-unlink-please-try-again-shortly'));
      return res.json();
    },
    onSettled: invalidate,
  });
}

/**
 * The server sends a test notification (via Push + Telegram, ignoring
 * do-not-disturb)
 */
export function useSendTestNotification() {
  return useMutation({
    mutationFn: async () => {
      const res = await api.notifications.test.$post();
      // 429 and "really can't send" are different things: lumped into one
      // "发送失败" (Send failed), a user clicking a few times would think the
      // pipeline is broken and go rebind Telegram
      // The rate-limit 429 isn't in the OpenAPI response table (added by
      // middleware), so the RPC type only knows 200
      const status: number = res.status;
      if (status === 429)
        throw new Error(t('notify-too-many-attempts-try-again-minute'));
      if (!res.ok)
        throw new Error(t('notify-send-failed-please-try-again-shortly'));
      return res.json();
    },
  });
}
