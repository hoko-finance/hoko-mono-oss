import { Button } from '@hoko/ui';
import { RefreshCw, X } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router-dom';
import { create } from 'zustand';
import { ActionHint } from '@/components/hint';
import { InstallGuideSheet } from '@/components/install-guide';
import { t } from '@/i18n';
import {
  type InstallHintKind,
  installHintAllowedOn,
  installHintKind,
  installHintSnoozed,
} from '@/lib/install-hint-policy';
import { isStandalone } from '@/lib/notifications';
import { BRAND } from '@/lib/product-brand';
import { useInstallPrompt, useServiceWorkerUpdate } from '@/lib/pwa';
import { platformCapabilities } from '@/platform';

/**
 * "有新版本" (New version) and "添加到主屏" (Add to Home Screen) share this one
 * spot at the bottom right / above the tab bar; only one shows at a time, and
 * the update wins — two stacked would both cover content and leave it unclear
 * which to tap first, and a user running the old bundle who installs to the
 * home screen first just installs the old bundle. The two are mounted at
 * different levels (the update bar outside AuthGate, the install hint inside
 * Layout), so this module-level flag is the only way they can inform each
 * other.
 */
const useUpdatePromptShown = create<boolean>(() => false);

/**
 * Heights of the cards currently on screen, keyed per mounted card. A map
 * rather than "set on mount, remove on unmount": the two cards hand over in
 * one go (the update bar mounts, then the install hint unmounts a render
 * later), and a plain remove on unmount would wipe the room the update bar
 * had just reserved.
 */
const promptHeights = new Map<symbol, number>();

function writePromptSpace() {
  const h = Math.max(0, ...promptHeights.values());
  const root = document.documentElement.style;
  if (h > 0) {
    root.setProperty('--bottom-prompt-space', `calc(${h}px + 0.75rem)`);
  } else {
    root.removeProperty('--bottom-prompt-space');
  }
}

/**
 * The spot both cards share: bottom right on wide screens, a full-width card
 * above the tab bar on small ones. While mounted it publishes its height as
 * `--bottom-prompt-space` (index.css), which <main> adds to its small-screen
 * bottom padding: a fixed card always covers whatever is under it, but with
 * the room reserved the page's last rows can at least be scrolled clear of it
 * (#1931: on the settings page the last rows could never get out from under
 * the install card). Desktop doesn't use the variable — the card is a narrow
 * box in the corner there.
 */
function BottomPromptSlot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const key = Symbol('bottom-prompt');
    const measure = () => {
      promptHeights.set(key, el.offsetHeight);
      writePromptSpace();
    };
    measure();
    // The card's height changes with the language, the hint kind and the
    // width (text wraps); happy-dom in the component tests has no observer
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      promptHeights.delete(key);
      writePromptSpace();
    };
  }, []);
  return (
    <div
      ref={ref}
      className='fixed inset-x-4 bottom-[calc(var(--tabbar-h)+0.75rem)] z-50 md:inset-x-auto md:right-6 md:bottom-[calc(var(--statusbar-h)+1.5rem)] md:w-84'
    >
      {children}
    </div>
  );
}

/**
 * New-version prompt bar (the PWA update entry).
 *
 * Why it exists: after the Service Worker installs a new version it sits in
 * waiting while the page still holds the old bundle. The old autoUpdate
 * config decided for the user — reload right away — but this is a trading
 * terminal, and the reload could land right on a half-filled order form.
 * Switching to a prompt costs "the user stays on the old bundle until they
 * tap", so this prompt doesn't auto-dismiss and is deliberately styled like a
 * to-do rather than a toast.
 *
 * "稍后" (Later) doesn't close it either; it goes quiet for 30 minutes and
 * comes back (see dismiss in lib/pwa.ts) — if the user has updated in the
 * meantime, it won't pop up again when the time comes.
 *
 * Positioned to clear the mobile bottom tab bar (tab bar height + Home
 * indicator safe area); toasts on small screens now sit at the top, so they
 * no longer compete for this area.
 */
export function PwaUpdatePrompt() {
  // Mounting the inner card is what registers the Service Worker
  // (useRegisterSW inside useServiceWorkerUpdate); where the shell has no SW
  // (iOS / Android, see src/platform) nothing must mount at all. The
  // platform never changes during a page's life, so the split is stable.
  if (!platformCapabilities().serviceWorker) return null;
  return <PwaUpdateCard />;
}

function PwaUpdateCard() {
  const { needRefresh, update, dismiss } = useServiceWorkerUpdate();
  useEffect(() => {
    useUpdatePromptShown.setState(needRefresh, true);
  }, [needRefresh]);
  if (!needRefresh) return null;
  return (
    <BottomPromptSlot>
      <div className='flex items-center gap-3 rounded-lg border border-input bg-card p-3.5 shadow-lg'>
        <RefreshCw size={16} className='shrink-0 text-primary' />
        <div className='flex-1'>
          <div className='font-semibold text-[13px]'>
            {t('shell-new-version-available')}
          </div>
          <div className='mt-0.5 text-[11px] text-muted-foreground'>
            {t('shell-updating-reloads-page-finish-any-order')}
          </div>
        </div>
        <div className='flex shrink-0 flex-col gap-1'>
          {/* pointer-coarse:min-h-8 lowers Button's touch floor (min-h-10):
              two stacked 40px buttons made this little bar tall on phones
              and tablets */}
          <Button
            size='sm'
            className='h-7 pointer-coarse:min-h-8 px-2.5 text-[11px]'
            onClick={update}
          >
            {t('shell-update-now')}
          </Button>
          <ActionHint text={t('shell-remind-me-again-30-minutes')}>
            <button
              type='button'
              onClick={dismiss}
              className='h-7 pointer-coarse:h-8 cursor-pointer rounded-md px-2.5 text-[11px] text-muted-foreground hover:text-foreground'
            >
              {t('shell-later')}
            </button>
          </ActionHint>
        </div>
      </div>
    </BottomPromptSlot>
  );
}

const DISMISS_KEY = 'hoko-install-hint-dismissed-at';
/**
 * Let the page settle before showing: slapping a banner on the first screen
 * comes before the user has even seen what site this is
 */
const SHOW_DELAY_MS = 2500;

function readDismissedAt(): number | null {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    return raw == null ? null : Number(raw);
  } catch {
    // Private mode / storage blocked: treat as never dismissed; worst case is
    // one prompt per visit
    return null;
  }
}

function writeDismissedAt(now: number) {
  try {
    localStorage.setItem(DISMISS_KEY, String(now));
  } catch {
    // Same as above; failing to store only means it prompts again next time
  }
}

/**
 * When visiting from a phone / tablet browser, guide the user to "添加到主屏幕"
 * (Add to Home Screen) (covers both iOS and Android).
 *
 * Why it's worth the interruption: installed to the home screen it's a
 * full-screen standalone window with no address bar eating height; and on
 * iOS, **without installing you get no push at all** (the Notification API
 * doesn't exist in Safari tabs, see needsInstall in lib/notifications.ts) —
 * fill reports and liquidation alerts aren't a nice-to-have for a trading
 * terminal.
 *
 * iOS has no install API, so only an illustrated guide through "分享 →
 * 添加到主屏幕" (Share → Add to Home Screen) is possible (illustrations in
 * install-guide.tsx); on Android, once beforeinstallprompt arrives we offer an
 * "安装" (Install) button directly (one step via the system dialog), otherwise
 * an illustrated guide through the browser menu. Dismissing snoozes it for 14
 * days (INSTALL_HINT_SNOOZE_MS in install-hint-policy), stored in localStorage
 * — this is a per-device matter, not tied to the account.
 *
 * Mounted inside Layout rather than outside AuthGate: on mobile the login
 * page's primary button is in the lower half of the screen, and the overlay
 * would cover exactly "登录 / 注册" (Log in / Sign up) (verified on 375×812: it
 * covers the button's bottom edge). Let people get in first; whether to
 * install comes after.
 */
export function InstallHint() {
  // Inside an installed native app there is nothing to install
  if (!platformCapabilities().installHint) return null;
  return <InstallHintCard />;
}

function InstallHintCard() {
  const { canInstall, promptInstall } = useInstallPrompt();
  const updateShown = useUpdatePromptShown();
  const { pathname } = useLocation();
  const [ready, setReady] = useState(false);
  /**
   * The kind while the sheet is open is **frozen at the moment it opened**,
   * not recomputed from canInstall on every render: on Android
   * beforeinstallprompt may arrive while the illustrated guide is open,
   * flipping kind from android-manual to android-prompt; with a recomputed
   * check the sheet would unmount on the spot and the banner button would
   * switch to "安装" (Install) — the steps vanish mid-read. After the sheet
   * closes, the banner offers "安装" (Install) per the new kind.
   */
  const [guideKind, setGuideKind] = useState<Exclude<
    InstallHintKind,
    'android-prompt'
  > | null>(null);
  const [dismissed, setDismissed] = useState(() =>
    installHintSnoozed(readDismissedAt(), Date.now()),
  );

  useEffect(() => {
    const timer = setTimeout(() => setReady(true), SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  // An open guide sheet stays put if the user navigates onto a trading page
  // meanwhile: unmounting it mid-read is the same problem as guideKind's
  if (!ready || dismissed || updateShown) return null;
  if (guideKind === null && !installHintAllowedOn(pathname)) return null;
  const kind = installHintKind({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: isStandalone(),
    canPrompt: canInstall,
  });
  if (kind == null) return null;

  const dismiss = () => {
    writeDismissedAt(Date.now());
    setDismissed(true);
  };
  const install = async () => {
    const outcome = await promptInstall();
    // Installed: obviously no more prompts; canceling in the system dialog
    // also counts as "稍后" (Later) — the system just asked the same question,
    // asking again right away is nagging
    if (outcome !== 'unavailable') dismiss();
  };

  return (
    <BottomPromptSlot>
      <div className='relative flex gap-3 rounded-lg border border-input bg-card p-3.5 pr-9 shadow-lg'>
        <img
          src={BRAND.appIcon}
          alt=''
          className='size-10 shrink-0 rounded-[10px]'
        />
        <div className='min-w-0 flex-1'>
          <div className='font-semibold text-[13px]'>
            {t(BRAND.installTitle)}
          </div>
          <div className='mt-0.5 text-[11px] text-muted-foreground'>
            {kind === 'in-app'
              ? t('shell-app-browser-open-page-system-browser')
              : kind === 'ios'
                ? t(BRAND.installHintIos)
                : t('shell-opens-full-screen-like-app-one')}
          </div>
          {/* The banner holds a single action: steps and illustrations go into
              the sheet; the banner stays above the tab bar, and laying out
              four images there would cover half the screen */}
          <Button
            size='sm'
            className='mt-2 h-7 px-3 text-[11px]'
            onClick={
              kind === 'android-prompt'
                ? () => void install()
                : () => setGuideKind(kind)
            }
          >
            {kind === 'android-prompt'
              ? t('shell-install')
              : t('shell-show-me-how')}
          </Button>
        </div>
        <ActionHint text={t('shell-dont-remind-me-14-days')}>
          <button
            type='button'
            onClick={dismiss}
            aria-label={t('order-close')}
            className='absolute top-1.5 right-1.5 flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground'
          >
            <X size={14} />
          </button>
        </ActionHint>
      </div>
      {guideKind !== null ? (
        <InstallGuideSheet
          kind={guideKind}
          onClose={() => setGuideKind(null)}
        />
      ) : null}
    </BottomPromptSlot>
  );
}
