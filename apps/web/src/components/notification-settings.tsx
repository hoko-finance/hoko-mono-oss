import { Button, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import {
  BellRing,
  Copy,
  Loader2,
  Send,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { HOST } from '@/host-edition';
import { type MessageKey, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { displayTzLabel } from '@/lib/display-time';
import {
  type NativePushStatus,
  refreshNativePush,
  registerNativePush,
  useNativePushStatus,
} from '@/lib/native-push';
import {
  useDeleteTelegramBinding,
  useSendTestNotification,
  useSetTelegramBindingEnabled,
  useTelegramLinkCode,
  useTelegramStatus,
} from '@/lib/notification-feed';
import {
  isPushableCategory,
  type NotificationCategory,
} from '@/lib/notification-payload';
import type { NotifyFailure, PushFailure } from '@/lib/notifications';
import {
  currentPushSubscription,
  isQuietHourNow,
  NOTIFICATION_SETTINGS,
  type NotificationChannelSetting,
  notificationSupport,
  notify,
  preferencesPayload,
  pushStatusRow,
  QUIET_HOURS,
  subscribeToPush,
  unsubscribeFromPush,
  useNotificationPermission,
  useNotificationPrefs,
  useSyncNotificationPreferences,
} from '@/lib/notifications';
import { IS_PAPER_ON_LIVE_HOST, switchTradeMode } from '@/lib/paper-mode';
import { useInstallPrompt } from '@/lib/pwa';
import {
  nativePushShell,
  openExternal,
  platformCapabilities,
} from '@/platform';

/**
 * Notification settings panel (push permission + Telegram binding +
 * category toggles + quiet hours).
 *
 * Extracted as a component because it has **two hosts**:
 * - the right column of `/notifications` on large screens (viewing
 *   notifications and adjusting settings are one task; no page hopping);
 * - the standalone page `/notifications/settings` (on small screens the
 *   notification center only holds the message list, and settings are
 *   reached via "我的 → 通知设置" (Me → Notification settings); desktop can
 *   also type the URL).
 *
 * The two places render **two copies of the same component**, but state
 * doesn't split: category toggles and quiet hours live in zustand +
 * localStorage (`useNotificationPrefs`), while push subscriptions and the
 * Telegram ledger are server state (one shared react-query cache).
 */

// ---- Toggles ----

function Switch({
  on,
  onToggle,
  label,
}: {
  on: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type='button'
      role='switch'
      aria-checked={on}
      aria-label={label}
      onClick={onToggle}
      className='flex h-11 shrink-0 cursor-pointer items-center hover:brightness-108 md:h-auto'
    >
      <span
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
          on ? 'bg-primary' : 'bg-secondary'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-primary-foreground shadow transition-transform ${
            on ? 'translate-x-4.5' : 'translate-x-0.75'
          }`}
        />
      </span>
    </button>
  );
}

// ---- Push permission card (real capability, not a mockup) ----

const NOTIFY_FAIL_TEXT: Record<NotifyFailure, string> = {
  unsupported: t('misc-browser-does-not-support-system-notifications'),
  denied: t('misc-notification-permission-not-granted'),
  'category-off': t('misc-category-switched-off'),
  'quiet-hours': t('misc-quiet-hours-active'),
  timeout: t('misc-timed-out-waiting-browser-show-notification'),
  failed: t('misc-failed-send-notification-please-try-again'),
};

const PUSH_ERROR_TEXT: Record<PushFailure, string> = {
  unsupported: t('misc-browser-does-not-support-web-push'),
  'not-configured': t('misc-build-has-no-push-public-key'),
  denied: t('misc-notification-permission-not-granted'),
  'sw-stalled': t('misc-service-worker-not-active-yet-reload'),
  timeout: t('misc-timed-out-reaching-push-service-check'),
  failed: t('misc-subscription-failed-please-try-again'),
};

/**
 * Plain language first, the browser's raw error text after.
 *
 * The raw text is English and usually very technical (`no active
 * registration` and the like), so it can't be all we show; but it can't be
 * omitted either — the two buttons once only said "失败，请重试" (Failed,
 * please retry), users retried a hundred times and got the same line, while
 * the information that actually decides the next step was all in that raw
 * text (#306).
 */
function withDetail(text: string, detail?: string): string {
  return detail ? `${text} · ${detail}` : text;
}

/** Two-digit clock copy: 23:00–08:00 */
function hh(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

/**
 * Unified size for action buttons in the two settings cards (push
 * permission / Telegram).
 *
 * On small screens it matches "设为默认" (Set as default) in the TP/SL
 * template list: 10px text, 32px touch target — the base class's
 * `pointer-coarse:min-h-10` is too fat here, adding a chunk of blank space
 * per card; wide screens return to the original h-7/11px. A constant
 * because both button rows must change together: both are right-aligned on
 * the same vertical line, and changing only one shows a height mismatch
 * immediately.
 */
const ACTION_BTN =
  'h-6 px-2 text-[10px] pointer-coarse:min-h-8 md:h-7 md:px-2.5 md:text-[11px]';

function SetupRow({
  tone = 'muted',
  children,
}: {
  tone?: 'muted' | 'warning' | 'down' | 'up';
  children: React.ReactNode;
}) {
  const color = {
    muted: 'text-muted-foreground',
    warning: 'text-warning',
    down: 'text-destructive',
    up: 'text-success',
  }[tone];
  return <div className={`text-[11px] ${color}`}>{children}</div>;
}

/**
 * Real state of notification permission and background push, with action
 * entries.
 *
 * This block deliberately explains "why you're not receiving them now"
 * rather than offering a bare toggle — notifications fail for five or six
 * reasons (iOS not installed to home screen, permission denied, browser
 * unsupported, build missing the public key, server not yet wired to the
 * push ledger), each with a different remedy; lumping them into "开启失败"
 * (Enabling failed) says nothing.
 */
function PushSetupCard() {
  const support = notificationSupport();
  const { liveNotifications } = platformCapabilities();
  const { permission, request } = useNotificationPermission();
  const { canInstall, promptInstall } = useInstallPrompt();
  const quietHours = useNotificationPrefs((s) => s.quietHours);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void currentPushSubscription().then((sub) => {
      if (alive) setSubscribed(sub !== null);
    });
    return () => {
      alive = false;
    };
  }, []);

  const shell = (children: React.ReactNode) => (
    <div className='flex flex-col gap-2 rounded-md border border-input bg-background p-3'>
      {children}
    </div>
  );

  // In an iOS/iPadOS Safari tab, Notification doesn't exist at all, so the
  // permission dialog can't be shown. This must be checked before
  // "unsupported", or users only get a dead-end "不支持" (Not supported).
  if (support.needsInstall) {
    return shell(
      <>
        <div className='flex items-center gap-2 font-semibold text-[13px]'>
          {tNodes('misc-v0-add-hoko-terminal-home-screen', {
            v0: <Smartphone size={14} className='text-warning' />,
          })}
        </div>
        <SetupRow tone='warning'>
          {t('misc-ios-only-lets-installed-apps-ask')}
        </SetupRow>
      </>,
    );
  }

  if (!support.notifications) {
    return shell(
      <>
        <div className='font-semibold text-[13px]'>
          {t('misc-browser-does-not-support-system-notifications')}
        </div>
        <SetupRow>
          {t('misc-needs-service-worker-notification-apis-which')}
        </SetupRow>
      </>,
    );
  }

  if (permission === 'denied') {
    return shell(
      <>
        <div className='font-semibold text-[13px]'>
          {t('misc-notification-permission-denied')}
        </div>
        <SetupRow tone='down'>
          {t('misc-browser-remembered-earlier-denial-so-clicking')}
        </SetupRow>
      </>,
    );
  }

  const enableNotifications = async () => {
    setBusy(true);
    const next = await request();
    setBusy(false);
    if (next === 'granted') {
      toast.success(t('misc-notifications'));
      return;
    }
    toast.info(
      next === 'denied'
        ? t('misc-denied-notification-permission')
        : t('misc-notification-permission-not-granted'),
    );
  };

  if (permission !== 'granted') {
    return shell(
      <>
        <div className='flex items-center gap-2 font-semibold text-[13px]'>
          {tNodes('misc-v0-turn-system-notifications', {
            v0: <BellRing size={14} className='text-primary' />,
          })}
        </div>
        <SetupRow>{t('misc-once-fill-reports-tp-sl-triggers')}</SetupRow>
        {/* Actions in cards are always right-aligned: description text left,
            buttons right, so the buttons of several cards land on the same
            vertical line, and a glance shows "where the clickable things
            are". */}
        <div className='flex flex-wrap justify-end gap-2'>
          <Button
            size='sm'
            className={ACTION_BTN}
            disabled={busy}
            onClick={() => void enableNotifications()}
          >
            {tNodes('misc-v0-turn-notifications', {
              v0: busy ? <Loader2 size={12} className='animate-spin' /> : null,
            })}
          </Button>
          {canInstall ? (
            <Button
              size='sm'
              variant='outline'
              className={ACTION_BTN}
              onClick={() => void promptInstall()}
            >
              {t('misc-add-home-screen')}
            </Button>
          ) : null}
        </div>
      </>,
    );
  }

  const togglePush = async () => {
    setBusy(true);
    if (subscribed) {
      const ok = await unsubscribeFromPush();
      setBusy(false);
      setSubscribed(!ok);
      toast[ok ? 'success' : 'error'](
        ok
          ? t('misc-background-push-off')
          : t('misc-failed-turn-off-please-try-again'),
      );
      return;
    }
    const res = await subscribeToPush();
    setBusy(false);
    if (!res.ok) {
      toast.error(withDetail(PUSH_ERROR_TEXT[res.reason], res.detail));
      return;
    }
    setSubscribed(true);
    if (res.sync === 'synced') toast.success(t('misc-background-push'));
    else if (res.sync === 'server-missing') {
      toast.info(t('misc-device-subscribed-takes-effect-once-server'));
    } else toast.warning(t('misc-subscription-created-but-could-not-reported'));
  };

  const sendTest = async () => {
    // The test notification deliberately bypasses category toggles and
    // quiet hours: it checks "does the pipeline work", and tapping it at
    // midnight with nothing popping up would be taken as broken. Real
    // notifications are still governed by the rules.
    const result = await notify(
      {
        title: t('misc-hoko-terminal-test-notification'),
        body: t('misc-sent-from-device-confirm-notification-path'),
        url: '/notifications',
        tag: 'hoko-test',
      },
      { ignorePreferences: true },
    );
    if (result.shown) {
      toast.success(t('misc-test-notification-sent'));
      return;
    }
    toast.error(
      t('misc-test-notification-did-not-appear-v0', {
        v0: withDetail(NOTIFY_FAIL_TEXT[result.reason], result.detail),
      }),
    );
  };

  return shell(
    <>
      <div className='flex items-center gap-2 font-semibold text-[13px]'>
        {tNodes('misc-v0-notifications-v1', {
          v0: <BellRing size={14} className='text-success' />,
          v1: support.standalone ? (
            <span className='font-mono font-normal text-[11px] text-faint'>
              {t('misc-installed-home-screen')}
            </span>
          ) : null,
        })}
      </div>

      {(() => {
        const row = pushStatusRow({
          liveNotifications,
          push: support.push,
          pushConfigured: support.pushConfigured,
          subscribed,
        });
        return <SetupRow tone={row.tone}>{t(row.key)}</SetupRow>;
      })()}

      {quietHours && isQuietHourNow() ? (
        <SetupRow tone='warning'>
          {tNodes('misc-quiet-hours-active-v0-v1-everything', {
            v0: hh(QUIET_HOURS.startHour),
            v1: hh(QUIET_HOURS.endHour),
          })}
        </SetupRow>
      ) : null}

      <div className='flex flex-wrap justify-end gap-2'>
        {support.pushConfigured && support.push ? (
          <Button
            size='sm'
            variant={subscribed ? 'outline' : 'default'}
            className={ACTION_BTN}
            disabled={busy}
            onClick={() => void togglePush()}
          >
            {busy ? <Loader2 size={12} className='animate-spin' /> : null}
            {subscribed
              ? t('misc-turn-off-background-push')
              : t('misc-turn-background-push')}
          </Button>
        ) : null}
        <Button
          size='sm'
          variant='outline'
          className={ACTION_BTN}
          onClick={() => void sendTest()}
        >
          {t('misc-send-test-notification')}
        </Button>
        {canInstall ? (
          <Button
            size='sm'
            variant='outline'
            className={ACTION_BTN}
            onClick={() => void promptInstall()}
          >
            {t('misc-add-home-screen')}
          </Button>
        ) : null}
      </div>
    </>,
  );
}

/**
 * What the iOS app's push card says and offers for a registration state
 * (#2343). Pure so every variant is testable without the native side.
 */
export function nativePushCard(status: NativePushStatus): {
  title: MessageKey;
  tone: 'muted' | 'warning' | 'down' | 'up';
  desc: MessageKey | null;
  action: 'enable' | 'settings' | 'retry' | 'test' | null;
} {
  switch (status.kind) {
    case 'idle':
      return {
        title: 'notify-native-push-checking',
        tone: 'muted',
        desc: null,
        action: null,
      };
    case 'unavailable':
      return {
        title: 'notify-native-push-unavailable',
        tone: 'warning',
        desc: null,
        action: null,
      };
    case 'prompt':
      return {
        title: 'notify-native-push-off-title',
        tone: 'muted',
        desc: 'notify-native-push-off-desc',
        action: 'enable',
      };
    case 'denied':
      return {
        title: 'notify-native-push-denied-title',
        tone: 'down',
        desc: 'notify-native-push-denied-desc',
        action: 'settings',
      };
    case 'registering':
      return {
        title: 'notify-native-push-registering',
        tone: 'muted',
        desc: null,
        action: null,
      };
    case 'registered':
      return status.configured
        ? {
            title: 'notify-native-push-on-title',
            tone: 'up',
            desc: 'notify-native-push-on-desc',
            action: 'test',
          }
        : {
            title: 'notify-native-push-on-title',
            tone: 'warning',
            desc: 'notify-native-push-not-configured',
            action: null,
          };
    case 'failed':
      return {
        title: 'notify-native-push-failed-title',
        tone: 'down',
        desc: 'notify-native-push-failed-desc',
        action: 'retry',
      };
  }
}

/**
 * The iOS app's push card (#2343), in place of the Web Push one: the
 * WebView has neither `Notification` nor a Service Worker, so every branch
 * of that card would say "unsupported". Permission is the system's, the
 * token goes to the server through lib/native-push; the category toggles
 * and quiet hours below are the same shared preferences as everywhere.
 */
export function NativePushCard() {
  const status = useNativePushStatus();
  const quietHours = useNotificationPrefs((s) => s.quietHours);
  const sendServerTest = useSendTestNotification();
  const [busy, setBusy] = useState(false);

  // Opened before the launch registration got anywhere (or after it was
  // forgotten): read the permission, never ask from here without a tap
  useEffect(() => {
    if (status.kind === 'idle') void refreshNativePush();
  }, [status.kind]);

  const card = nativePushCard(status);

  const enable = async () => {
    setBusy(true);
    const next = await registerNativePush({
      ask: true,
      preferences: preferencesPayload(),
    });
    setBusy(false);
    if (next.kind === 'denied')
      toast.info(t('misc-denied-notification-permission'));
  };

  const openSettings = () => {
    void nativePushShell()
      ?.openSettings()
      .catch((e: unknown) => console.error('[native-push] 打开设置失败', e));
  };

  const failedDetail = status.kind === 'failed' ? status.detail : undefined;

  return (
    <div className='flex flex-col gap-2 rounded-md border border-input bg-background p-3'>
      <div className='flex items-center gap-2 font-semibold text-[13px]'>
        {status.kind === 'registering' ? (
          <Loader2 size={14} className='animate-spin text-muted-foreground' />
        ) : (
          <BellRing
            size={14}
            className={
              card.tone === 'up'
                ? 'text-success'
                : card.tone === 'down'
                  ? 'text-destructive'
                  : card.tone === 'warning'
                    ? 'text-warning'
                    : 'text-primary'
            }
          />
        )}
        {t(card.title)}
      </div>
      {card.desc ? (
        <SetupRow tone={card.tone === 'up' ? 'muted' : card.tone}>
          {withDetail(t(card.desc), failedDetail)}
        </SetupRow>
      ) : null}
      {quietHours && isQuietHourNow() && status.kind === 'registered' ? (
        <SetupRow tone='warning'>
          {tNodes('misc-quiet-hours-active-v0-v1-everything', {
            v0: hh(QUIET_HOURS.startHour),
            v1: hh(QUIET_HOURS.endHour),
          })}
        </SetupRow>
      ) : null}
      {card.action ? (
        <div className='flex flex-wrap justify-end gap-2'>
          {card.action === 'enable' || card.action === 'retry' ? (
            <Button
              size='sm'
              className={ACTION_BTN}
              disabled={busy}
              onClick={() => void enable()}
            >
              {busy ? <Loader2 size={12} className='animate-spin' /> : null}
              {card.action === 'enable'
                ? t('notify-native-push-enable')
                : t('notify-native-push-retry')}
            </Button>
          ) : null}
          {card.action === 'settings' ? (
            <Button size='sm' className={ACTION_BTN} onClick={openSettings}>
              {t('notify-native-push-open-settings')}
            </Button>
          ) : null}
          {card.action === 'test' ? (
            <Button
              size='sm'
              variant='outline'
              className={ACTION_BTN}
              disabled={sendServerTest.isPending}
              onClick={() =>
                sendServerTest.mutate(undefined, {
                  onSuccess: () =>
                    toast.success(t('notify-native-push-test-sent')),
                  onError: (e) =>
                    toast.error(
                      e instanceof Error ? e.message : t('misc-send-failed'),
                    ),
                })
              }
            >
              {t('notify-native-push-test')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Binding entry for Telegram notifications.
 *
 * The binding direction is deliberately "app issues a code → user sends it
 * to the Bot", not the reverse: the latter makes users paste back and forth
 * between two apps, while the former needs a single deep-link tap on mobile
 * (Telegram automatically sends the code as the `/start` argument). Only on
 * desktop, where there's no deep link to tap, does it fall back to "copy
 * this command".
 */
/**
 * Fingerprint of a binding ledger row: `id@createdAt`. Rebinding the same
 * chat goes through upsert — the row id stays but createdAt refreshes — so
 * including it is what recognizes "this binding succeeded"
 */
const bindingMark = (b: { id: string; createdAt: string }): string =>
  `${b.id}@${b.createdAt}`;

function TelegramCard() {
  const [pending, setPending] = useState<{
    code: string;
    deepLink: string | null;
    expiresAt: string;
    /**
     * Bindings existing at the moment the code was issued, used to recognize
     * "the newly appeared one"
     */
    seen: ReadonlySet<string>;
  } | null>(null);
  // Poll only while waiting for the code: binding happens in Telegram, and
  // no event comes back to this page
  const status = useTelegramStatus(pending ? { pollMs: 3000 } : {});
  const linkCode = useTelegramLinkCode();
  const setEnabled = useSetTelegramBindingEnabled();
  const removeBinding = useDeleteTelegramBinding();
  const sendServerTest = useSendTestNotification();

  const data = status.data;
  const bindings = data?.bindings;

  // Once bound, collapse the "send this to the Bot" block. Otherwise the
  // page keeps showing a used code, the user comes back and taps it again,
  // and gets "此验证码已失效" (This code has expired) from the Bot
  useEffect(() => {
    if (!pending || !bindings) return;
    if (!bindings.some((b) => !pending.seen.has(bindingMark(b)))) return;
    setPending(null);
    toast.success(t('misc-telegram-linked'));
  }, [pending, bindings]);

  // Collapse on expiry too: a code guaranteed to yield "已失效" (Expired)
  // only misleads if left on screen
  useEffect(() => {
    if (!pending) return;
    const left = new Date(pending.expiresAt).getTime() - Date.now();
    if (left <= 0) {
      setPending(null);
      return;
    }
    const timer = setTimeout(() => setPending(null), left);
    return () => clearTimeout(timer);
  }, [pending]);

  const startLink = async () => {
    // The snapshot must be taken **before** issuing the code: taken after,
    // if the status happens to refresh in between, the new binding counts as
    // "already there", and the collapse moment never comes
    const seen = new Set((bindings ?? []).map(bindingMark));
    try {
      const issued = await linkCode.mutateAsync();
      setPending({
        code: issued.code,
        deepLink: issued.deepLink,
        expiresAt: issued.expiresAt,
        seen,
      });
      // On mobile the deep link takes the user straight into Telegram and
      // auto-sends /start <code>. A new window (openExternal) rather than
      // location.href: the latter replaces the current page, and switching
      // back from Telegram shows a freshly reloaded page with binding
      // progress lost
      if (issued.deepLink) openExternal(issued.deepLink);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('misc-failed-get-link'));
    }
  };

  const copyCommand = async (code: string) => {
    try {
      await navigator.clipboard.writeText(`/start ${code}`);
      toast.success(t('misc-copied-paste-into-bot-chat-send'));
    } catch {
      toast.error(t('misc-copy-failed-please-note-command-down'));
    }
  };

  return (
    <div className='mt-2 flex flex-col gap-2 rounded-md border border-input bg-background p-3'>
      <div className='flex items-center gap-2 font-semibold text-[13px]'>
        {tNodes('misc-v0-telegram-notifications', {
          v0: <Send size={14} className='text-primary' />,
        })}
      </div>

      {status.isPending ? (
        <SetupRow>{t('shell-loading')}</SetupRow>
      ) : !data?.configured ? (
        <SetupRow tone='warning'>
          {t('misc-server-has-no-telegram-bot-configured')}
        </SetupRow>
      ) : (
        <>
          <SetupRow>{t('misc-once-linked-fill-reports-tp-sl')}</SetupRow>

          {data.bindings.length > 0 ? (
            <div className='flex flex-col gap-1.5'>
              {data.bindings.map((b) => (
                <div
                  key={b.id}
                  className='flex items-center justify-between gap-2 rounded-md border border-input px-2.5 py-2 text-[12px]'
                >
                  <span className='flex min-w-0 flex-col'>
                    <span className='truncate'>
                      {b.displayName ?? t('misc-unnamed-chat')}
                      {b.chatType !== 'private' ? (
                        <span className='ml-1 font-mono text-[10px] text-faint'>
                          {t('misc-group-chat')}
                        </span>
                      ) : null}
                    </span>
                    {/* Delivery failure trace: when the link breaks (user
                        blocks the Bot / kicks the Bot from the group), the
                        server sets enabled back to false; the UI must state
                        why, or users only notice "it suddenly stopped" */}
                    {b.lastErrorAt && !b.enabled ? (
                      <span className='text-[10px] text-destructive'>
                        {t('misc-last-delivery-failed-bot-may-blocked')}
                      </span>
                    ) : null}
                  </span>
                  <span className='flex flex-none items-center gap-2'>
                    <Switch
                      on={b.enabled}
                      label={t('misc-telegram-delivery-v0', {
                        v0: b.displayName ?? '',
                      })}
                      onToggle={() =>
                        setEnabled.mutate({ id: b.id, enabled: !b.enabled })
                      }
                    />
                    <button
                      type='button'
                      aria-label={t('misc-unlink')}
                      className='cursor-pointer text-faint hover:text-destructive'
                      onClick={() => removeBinding.mutate(b.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {pending ? (
            <div className='flex flex-col gap-1.5 rounded-md border border-accent-border bg-accent px-2.5 py-2 text-[11px]'>
              <span className='text-accent-foreground'>
                {pending.deepLink
                  ? t('misc-telegram-has-opened-if-did-not')
                  : t('misc-send-bot-finish-linking')}
              </span>
              <span className='flex items-center gap-2'>
                <code className='truncate font-mono text-[11px]'>
                  /start {pending.code}
                </code>
                <button
                  type='button'
                  aria-label={t('misc-copy-command')}
                  className='cursor-pointer text-faint hover:text-primary'
                  onClick={() => void copyCommand(pending.code)}
                >
                  <Copy size={12} />
                </button>
              </span>
              <span className='text-faint'>
                {t('misc-valid-10-minutes-single-use-collapses')}
              </span>
            </div>
          ) : null}

          <div className='flex flex-wrap justify-end gap-2'>
            <Button
              size='sm'
              variant={data.bindings.length > 0 ? 'outline' : 'default'}
              className={ACTION_BTN}
              disabled={linkCode.isPending}
              onClick={() => void startLink()}
            >
              {linkCode.isPending ? (
                <Loader2 size={12} className='animate-spin' />
              ) : null}
              {data.bindings.length > 0
                ? t('misc-link-another-chat')
                : t('misc-link-telegram')}
            </Button>
            {data.bindings.length > 0 ? (
              <Button
                size='sm'
                variant='outline'
                className={ACTION_BTN}
                disabled={sendServerTest.isPending}
                onClick={() =>
                  sendServerTest.mutate(undefined, {
                    onSuccess: () =>
                      toast.success(
                        t('misc-server-sent-test-notification-push-telegram'),
                      ),
                    onError: (e) =>
                      toast.error(
                        e instanceof Error ? e.message : t('misc-send-failed'),
                      ),
                  })
                }
              >
                {t('misc-send-server-side-test')}
              </Button>
            ) : null}
            <Button
              size='sm'
              variant='ghost'
              className={ACTION_BTN}
              onClick={() => void status.refetch()}
            >
              {t('misc-refresh')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Definitions of the two terms "站内" (In-app) and "推送" (Push). Attached
 * to the terms themselves rather than written as a note paragraph at the
 * bottom of the panel: that small print mostly goes unread, while the terms
 * sit right of every row — those who need it can ask at a glance, those who
 * don't needn't skip three lines to reach the toggles.
 *
 * The definition is derived from `isPushableCategory`, no longer a
 * hand-written "channel" string: the hand-written one drifted from the
 * server once (`expiry`/`liq` were labeled "Push", while
 * `emitNotification` unconditionally writes an in-app list row for **every
 * category**; nobody came back to update it after Telegram was wired in
 * either).
 */
const CHANNEL_TERMS = {
  inApp: {
    label: t('misc-app'),
    desc: t('misc-recorded-notification-center-every-category-recorded'),
  },
  push: {
    label: t('misc-push'),
    desc: t('misc-system-push-which-arrives-app-closed'),
  },
} as const;

function ChannelTerm({ term }: { term: keyof typeof CHANNEL_TERMS }) {
  const { label, desc } = CHANNEL_TERMS[term];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A button rather than a span: it must open on touch. Don't count on
            focus — Radix's onFocus has `if (!isPointerDownRef.current)`, and
            on touch that ref is exactly true; what actually catches the tap
            is the touch open/close in @hoko/ui's Tooltip. The settings page
            is the main path on phones, so these two definitions can't be
            mouse-only */}
        <button
          type='button'
          aria-label={t('misc-label-desc', { label, desc })}
          className='tap-area cursor-help underline decoration-dotted underline-offset-3'
        >
          {label}
        </button>
      </TooltipTrigger>
      <TooltipContent side='top' className='max-w-64 leading-relaxed'>
        {desc}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Which channels a category uses. The only criterion lives in one place:
 * IN_APP_ONLY in @hoko/schemas. On a host without push channels (the paper
 * host, #1909) every category is in-app only — and the 「推送」 term, whose
 * definition names Telegram, never shows there (#1926)
 */
function ChannelLabel({
  category,
  pushChannels,
}: {
  category: NotificationCategory;
  pushChannels: boolean;
}) {
  return pushChannels && isPushableCategory(category) ? (
    <>
      <ChannelTerm term='push' /> + <ChannelTerm term='inApp' />
    </>
  ) : (
    tNodes('misc-only-v0', { v0: <ChannelTerm term='inApp' /> })
  );
}

/**
 * The panel itself. `useSyncNotificationPreferences` is mounted here rather
 * than on the host page — the toggles are in this component, so the sync
 * logic goes with them, and neither host has to remember to mount it.
 */
export function NotificationSettingsPanel({
  liveOnly = IS_PAPER_ON_LIVE_HOST,
}: {
  /**
   * A live-host page switched to paper (#2352): show the note below instead
   * of the form. Defaults to this page's answer
   */
  liveOnly?: boolean;
} = {}) {
  // Sync the latest prefs to the server on every toggle change: push and
  // Telegram filtering can only happen server-side (silently dropping in
  // the SW is treated as abuse by Chrome; see lib/notification-payload.ts)
  useSyncNotificationPreferences();

  if (liveOnly) return <LiveOnlySettingsNote />;

  return (
    <>
      {/* The paper api has no VAPID keys or Telegram bot (#1909):
          neither card could ever finish setting up there */}
      {HOST.pushChannels && (
        <>
          {/* The iOS app pushes through APNs, not Web Push (#2343) */}
          {platformCapabilities().nativePush ? (
            <NativePushCard />
          ) : (
            <PushSetupCard />
          )}
          <TelegramCard />
        </>
      )}
      <NotificationCategoryList
        pushChannels={HOST.pushChannels}
        rows={HOST.notificationRows(NOTIFICATION_SETTINGS)}
      />
    </>
  );
}

/**
 * A live-host page switched to paper (#2352): notification settings are
 * one set per person, stored on the live api (#2362 keeps
 * `/notifications/preferences`, push and Telegram there), and channels are
 * configured in live mode only (user's call, 2026-12-16). The paper surface
 * would render paper's rows without the push / Telegram cards over the live
 * settings — half one, half the other — so it says where to set them and
 * offers the switch instead. The paper host keeps its own in-app-only form
 * (its api has no live settings to share)
 */
function LiveOnlySettingsNote() {
  return (
    <div
      data-notification-live-only=''
      className='flex flex-col items-start gap-3 text-[12px]'
    >
      <div>
        <div className='font-semibold text-[13px]'>
          {t('paper-notification-live-only-title')}
        </div>
        <div className='mt-1 text-muted-foreground'>
          {t('paper-notification-live-only-desc')}
        </div>
      </div>
      <Button
        type='button'
        size='sm'
        className='pointer-coarse:min-h-0'
        onClick={() => switchTradeMode('live')}
      >
        {t('paper-notification-switch-live')}
      </Button>
    </div>
  );
}

/**
 * The category toggles and quiet hours. Separate from the panel (and its
 * server sync, whose once-per-session state is module-wide) so a test can
 * render both hosts' rows (#1926)
 */
export function NotificationCategoryList({
  pushChannels,
  rows,
}: {
  /** This host has push / Telegram (host-edition.tsx) */
  pushChannels: boolean;
  /** The category rows this host offers (`HOST.notificationRows`) */
  rows: readonly NotificationChannelSetting[];
}) {
  const categories = useNotificationPrefs((s) => s.categories);
  const setCategory = useNotificationPrefs((s) => s.setCategory);
  const quietHours = useNotificationPrefs((s) => s.quietHours);
  const setQuietHours = useNotificationPrefs((s) => s.setQuietHours);
  return (
    <div className='mt-2 flex flex-col gap-2 text-[12px]'>
      {rows.map((s) => {
        const on = categories[s.id] ?? false;
        return (
          <div
            key={s.id}
            className='flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3 py-2.5 hover:bg-secondary/50'
          >
            {/* The description wraps, the channel tag never does: on a
                phone the tag was squeezed to one character per line
                (「仅 / 站 / 内」, #1930) */}
            <span className='min-w-0'>{s.label}</span>
            <span className='flex shrink-0 items-center gap-2'>
              <span
                data-channel-tag=''
                className={`whitespace-nowrap font-mono ${on ? 'text-primary' : 'text-faint'}`}
              >
                <ChannelLabel category={s.id} pushChannels={pushChannels} />
              </span>
              <Switch
                on={on}
                label={s.label}
                onToggle={() => setCategory(s.id, !on)}
              />
            </span>
          </div>
        );
      })}

      <div className='flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3 py-2.5 hover:bg-secondary/50'>
        {/* The exception goes under the title, not beside the switch: in
            English it is ~300px of monospace and can't stay on one line
            next to it at phone width, and wrapped there it broke mid-phrase
            (#1930) */}
        <span className='min-w-0'>
          <span className='block'>
            {tNodes('misc-quiet-hours-v0-v1', {
              v0: hh(QUIET_HOURS.startHour),
              v1: hh(QUIET_HOURS.endHour),
              // Which clock: the display time zone (#1876)
              tz: displayTzLabel(),
            })}
          </span>
          <span
            data-quiet-exception=''
            className={`mt-0.5 block font-mono text-[11px] ${quietHours ? 'text-primary' : 'text-faint'}`}
          >
            {t('misc-liquidation-broken-stop-alerts-excepted')}
          </span>
        </span>
        <span className='flex shrink-0 items-center gap-2'>
          <Switch
            on={quietHours}
            label={t('misc-quiet-hours')}
            onToggle={() => setQuietHours(!quietHours)}
          />
        </span>
      </div>
    </div>
  );
}
