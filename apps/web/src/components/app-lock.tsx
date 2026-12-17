import { Button, Switch } from '@hoko/ui';
import { Fingerprint, Lock, ScanFace } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-toastify';
import { type MessageKey, t } from '@/i18n';
import { APP_LOCK_AFTER_MS, dispatchAppLock, useAppLock } from '@/lib/app-lock';
import {
  type AppLockShell,
  appLockShell,
  type Biometry,
  type VerifyOwnerResult,
} from '@/platform';

/**
 * The Face ID / Touch ID app lock (#2341): the cover over the app and the
 * settings row. When to lock is lib/app-lock.ts; the native calls go
 * through the platform seam (`appLockShell`, null outside the iOS app — the
 * lock then does nothing and the row isn't shown).
 */

/**
 * Wraps the whole app (main.tsx). The app stays mounted under the cover:
 * the socket stays warm, and a navigation that happens while locked — a
 * notification's deep link, an `appUrlOpen` — lands underneath and is what
 * the user sees once unlocked, rather than being dropped or racing the
 * lock. While covered, `#root` is `inert` (no focus, no VoiceOver) and the
 * cover sits above every portal (toasts, dialogs) so nothing of the account
 * shows through.
 */
export function AppLockGate({
  children,
  shell: given,
  now = Date.now,
}: {
  children: ReactNode;
  /** Tests only: the native side (default: the platform seam's) */
  shell?: AppLockShell | null;
  /** Tests only: the clock */
  now?: () => number;
}) {
  // Read once: the shell is up before the first render (main.tsx)
  const [shell] = useState(() =>
    given === undefined ? appLockShell() : given,
  );
  const lock = useAppLock();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const busyRef = useRef(false);
  const nowRef = useRef(now);
  nowRef.current = now;

  // Without a shell there's no owner check: the lock must fail open rather
  // than cover the app for good (see `appLockShell`)
  const on = shell !== null && lock.enabled;
  const covered = on && (lock.locked || lock.away);

  useEffect(() => {
    if (!shell) return;
    return shell.watchAppActive((active) =>
      dispatchAppLock({
        type: active ? 'active' : 'inactive',
        at: nowRef.current(),
      }),
    );
  }, [shell]);

  // The app switcher's snapshot is taken after the page may have stopped
  // painting; the native privacy screen covers it either way
  useEffect(() => {
    shell?.setPrivacyScreen(on);
  }, [shell, on]);

  const unlock = async () => {
    if (!shell || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailed(false);
    let result: VerifyOwnerResult;
    try {
      result = await shell.verifyOwner(t('shell-app-lock-reason'));
    } catch (e) {
      console.error('[app-lock] verify', e);
      result = 'fail';
    }
    busyRef.current = false;
    setBusy(false);
    if (result === 'ok') {
      dispatchAppLock({ type: 'unlocked', at: nowRef.current() });
    } else if (result === 'unavailable') {
      // The device has no passcode any more (iOS drops Face ID with it):
      // there's no owner check left, and anyone holding the phone is
      // already in. Keeping the cover up would lock the owner out of the
      // app for good, so the lock switches itself off
      dispatchAppLock({ type: 'disable' });
    } else if (result === 'fail') {
      setFailed(true);
    }
  };
  const unlockRef = useRef(unlock);
  unlockRef.current = unlock;

  // Ask once on its own when the lock has just come down (cold start, back
  // after the timeout); after that only the button asks
  useEffect(() => {
    if (lock.prompt > 0 && lock.locked && shell) void unlockRef.current();
  }, [lock.prompt, lock.locked, shell]);

  useEffect(() => {
    if (!covered) setFailed(false);
    const root = document.getElementById('root');
    if (!root) return;
    if (covered) root.setAttribute('inert', '');
    else root.removeAttribute('inert');
    return () => root.removeAttribute('inert');
  }, [covered]);

  return (
    <>
      {children}
      {covered
        ? createPortal(
            <LockScreen
              // Away but not (yet) locked: only the curtain — nobody is
              // looking, and a button would flash on a quick return
              showUnlock={lock.locked}
              busy={busy}
              failed={failed}
              onUnlock={() => void unlock()}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function LockScreen({
  showUnlock,
  busy,
  failed,
  onUnlock,
}: {
  showUnlock: boolean;
  busy: boolean;
  failed: boolean;
  onUnlock: () => void;
}) {
  return (
    <div
      role='dialog'
      aria-modal='true'
      aria-label={t('shell-app-lock-locked')}
      data-testid='app-lock'
      // Above toasts (react-toastify's 9999) and every Radix portal
      className='fixed inset-0 z-[10000] flex flex-col items-center justify-center gap-5 bg-background px-6 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'
    >
      <img src='/logo.svg' alt='' className='size-16' draggable={false} />
      {showUnlock ? (
        <>
          <div className='flex items-center gap-1.5 font-medium text-muted-foreground text-sm'>
            <Lock size={14} />
            {t('shell-app-lock-locked')}
          </div>
          <Button
            type='button'
            size='lg'
            className='min-w-40'
            disabled={busy}
            onClick={onUnlock}
          >
            {t('shell-app-lock-unlock')}
          </Button>
          <div role='status' className='min-h-5 text-destructive text-sm'>
            {failed ? t('shell-app-lock-failed') : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

const LABEL: Record<Biometry['kind'], MessageKey> = {
  face: 'shell-app-lock-face',
  touch: 'shell-app-lock-touch',
  fingerprint: 'shell-app-lock-fingerprint',
  none: 'shell-app-lock-passcode',
};

/**
 * The settings row (its own card, like the desktop app's): renders nothing
 * where the platform has no app lock — a browser, the desktop app, Android
 * until #2386 — or the shell isn't up. Turning it on needs a passed owner
 * check first, so a lock is never switched on that its owner can't open;
 * turning it off doesn't — whoever can reach this row is already in.
 */
export function AppLockSection({
  shell: given,
}: {
  /** Tests only: the native side (default: the platform seam's) */
  shell?: AppLockShell | null;
} = {}) {
  const [shell] = useState(() =>
    given === undefined ? appLockShell() : given,
  );
  const lock = useAppLock();
  const [biometry, setBiometry] = useState<Biometry | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!shell) return;
    let live = true;
    shell
      .biometry()
      .then((b) => live && setBiometry(b))
      .catch((e: unknown) => {
        console.error('[app-lock] biometry', e);
        if (live) setBiometry({ kind: 'none', available: false });
      });
    return () => {
      live = false;
    };
  }, [shell]);

  // Wait for the device's answer (milliseconds) rather than flash a
  // generic label that then changes
  if (!shell || !biometry) return null;

  const label = t(LABEL[biometry.kind]);
  // Already on but the device lost its passcode: still let it be turned off
  const disabled = busy || (!biometry.available && !lock.enabled);

  const change = async (next: boolean) => {
    if (!next) {
      dispatchAppLock({ type: 'disable' });
      return;
    }
    setBusy(true);
    let result: VerifyOwnerResult;
    try {
      result = await shell.verifyOwner(t('shell-app-lock-reason'));
    } catch (e) {
      console.error('[app-lock] verify', e);
      result = 'fail';
    }
    setBusy(false);
    if (result === 'ok') dispatchAppLock({ type: 'enable' });
    else if (result === 'unavailable')
      toast.error(t('shell-app-lock-unavailable'));
    else if (result === 'fail') toast.error(t('shell-app-lock-enable-failed'));
  };

  const Icon = biometry.kind === 'face' ? ScanFace : Fingerprint;
  return (
    <div className='mt-4 overflow-hidden rounded-xl border border-input bg-card'>
      <div className='flex min-h-11 items-center gap-3 px-4 py-3.5'>
        <Icon size={17} className='shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div className='font-medium text-sm'>{label}</div>
          <div className='text-faint text-xs'>
            {biometry.available
              ? t('shell-app-lock-desc', {
                  minutes: APP_LOCK_AFTER_MS / 60_000,
                })
              : t('shell-app-lock-unavailable')}
          </div>
        </div>
        <Switch
          aria-label={label}
          checked={lock.enabled}
          disabled={disabled}
          onCheckedChange={(v) => void change(v)}
        />
      </div>
    </div>
  );
}
