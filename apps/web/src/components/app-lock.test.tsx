import { afterEach, describe, expect, test } from 'bun:test';
import { act, fireEvent, render, within } from '@testing-library/react';
import { useState } from 'react';
import { t } from '@/i18n';
import {
  APP_LOCK_AFTER_MS,
  APP_LOCK_KEY,
  resetAppLockForTest,
} from '@/lib/app-lock';
import {
  type AppLockShell,
  initNativeShell,
  resetNativeShellForTest,
  type VerifyOwnerResult,
} from '@/platform';
import { setupDom } from '../test/dom';
import { stubNativeShell } from '../test/native-shell';
import { AppLockGate, AppLockSection } from './app-lock';

setupDom();

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  localStorage.clear();
  resetAppLockForTest();
  resetNativeShellForTest();
  document.getElementById('root')?.remove();
});

/** An iOS lock shell the test drives: app state and the owner checks */
function fakeLock(answers: VerifyOwnerResult[] = []) {
  let report: ((active: boolean) => void) | undefined;
  const asked: string[] = [];
  const privacy: boolean[] = [];
  let resolveNext: ((r: VerifyOwnerResult) => void) | undefined;
  const shell: AppLockShell = {
    biometry: async () => ({ kind: 'face', available: true }),
    verifyOwner: (reason) => {
      asked.push(reason);
      const next = answers.shift();
      if (next) return Promise.resolve(next);
      return new Promise((r) => {
        resolveNext = r;
      });
    },
    setPrivacyScreen: (on) => privacy.push(on),
    watchAppActive: (onChange) => {
      report = onChange;
      return () => {
        report = undefined;
      };
    },
  };
  return {
    shell,
    asked,
    privacy,
    setActive: (a: boolean) => act(() => report?.(a)),
    answer: (r: VerifyOwnerResult) => act(async () => resolveNext?.(r)),
  };
}

const tick = () => act(async () => await new Promise((r) => setTimeout(r, 0)));

/** Stands in for the app: its own state must survive the lock */
function Content() {
  const [n, setN] = useState(0);
  return (
    <button type='button' onClick={() => setN(n + 1)}>
      account {n}
    </button>
  );
}

function mountGate(shell: AppLockShell | null, clock: { now: number }) {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  const view = render(
    <AppLockGate shell={shell} now={() => clock.now}>
      <Content />
    </AppLockGate>,
    { container: root },
  );
  const cover = () => document.querySelector('[data-testid="app-lock"]');
  return { view, root, cover };
}

describe('AppLockGate (#2341)', () => {
  test('setting on: a cold start is covered from the first frame and asks once', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const lock = fakeLock();
    const { cover, root } = mountGate(lock.shell, { now: 0 });
    expect(cover()).not.toBeNull();
    expect(root.hasAttribute('inert')).toBe(true);
    await tick();
    expect(lock.asked).toEqual([t('shell-app-lock-reason')]);
    expect(lock.privacy.at(-1)).toBe(true);
    await lock.answer('ok');
    expect(cover()).toBeNull();
    expect(root.hasAttribute('inert')).toBe(false);
  });

  test('a failed or cancelled check keeps the lock; the button tries again', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const lock = fakeLock(['cancel', 'fail', 'fail']);
    const { cover } = mountGate(lock.shell, { now: 0 });
    await tick();
    // Cancelled: no error, still locked, no second prompt by itself
    expect(cover()).not.toBeNull();
    expect(lock.asked.length).toBe(1);
    const screen = within(cover() as HTMLElement);
    const button = screen.getByRole('button', {
      name: t('shell-app-lock-unlock'),
    });
    expect(screen.getByRole('status').textContent).toBe('');
    fireEvent.click(button);
    await tick();
    expect(screen.getByRole('status').textContent).toBe(
      t('shell-app-lock-failed'),
    );
    fireEvent.click(button);
    await tick();
    expect(lock.asked.length).toBe(3);
    expect(cover()).not.toBeNull();
  });

  test('background: covered while away, relocks only after the timeout', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const clock = { now: 0 };
    const lock = fakeLock(['ok', 'ok']);
    const { cover } = mountGate(lock.shell, clock);
    await tick();
    expect(cover()).toBeNull();

    clock.now = 1_000;
    lock.setActive(false);
    expect(cover()).not.toBeNull();
    clock.now = 1_000 + APP_LOCK_AFTER_MS - 1;
    lock.setActive(true);
    expect(cover()).toBeNull();
    expect(lock.asked.length).toBe(1);

    lock.setActive(false);
    clock.now += APP_LOCK_AFTER_MS;
    lock.setActive(true);
    // Locked again and asked on its own
    await tick();
    expect(lock.asked.length).toBe(2);
    expect(cover()).toBeNull();
  });

  test('the app stays mounted under the lock (a deep link lands after unlock)', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const clock = { now: 0 };
    const lock = fakeLock(['ok']);
    const { view, cover } = mountGate(lock.shell, clock);
    await tick();
    fireEvent.click(view.getByRole('button', { name: 'account 0' }));
    lock.setActive(false);
    clock.now = APP_LOCK_AFTER_MS * 2;
    lock.setActive(true);
    expect(cover()).not.toBeNull();
    // Rendered underneath all along, state kept
    expect(view.getByRole('button', { name: 'account 1' })).toBeTruthy();
    await lock.answer('ok');
    expect(cover()).toBeNull();
    expect(view.getByRole('button', { name: 'account 1' })).toBeTruthy();
  });

  test('setting off: no cover, no prompt, no privacy screen', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    const lock = fakeLock();
    const { cover } = mountGate(lock.shell, { now: 0 });
    lock.setActive(false);
    lock.setActive(true);
    await tick();
    expect(cover()).toBeNull();
    expect(lock.asked).toEqual([]);
    expect(lock.privacy).toEqual([false]);
  });

  test('no native shell: the lock fails open', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const { cover } = mountGate(null, { now: 0 });
    await tick();
    expect(cover()).toBeNull();
  });

  test('no device passcode any more: the lock switches itself off', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const lock = fakeLock(['unavailable']);
    const { cover } = mountGate(lock.shell, { now: 0 });
    await tick();
    expect(cover()).toBeNull();
    expect(localStorage.getItem(APP_LOCK_KEY)).toBeNull();
  });
});

describe('AppLockSection (#2341)', () => {
  test('hidden in a browser and the desktop app (no lock shell)', async () => {
    // Even with a shell up: the platform decides
    await initNativeShell('ios', async () => ({
      createCapacitorShell: async () => stubNativeShell(),
    }));
    const web = render(<AppLockSection />);
    await tick();
    expect(web.container.innerHTML).toBe('');
    window.hokoDesktop = { platform: 'electron' };
    try {
      const desktop = render(<AppLockSection />);
      await tick();
      expect(desktop.container.innerHTML).toBe('');
    } finally {
      window.hokoDesktop = undefined;
    }
  });

  test('shown on iOS, labelled by the device’s biometry', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    await initNativeShell('ios', async () => ({
      createCapacitorShell: async () =>
        stubNativeShell({
          biometry: async () => ({ kind: 'touch', available: true }),
        }),
    }));
    const view = render(<AppLockSection />);
    await tick();
    const sw = view.getByRole('switch', { name: t('shell-app-lock-touch') });
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  test('turning it on needs a passed check first', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    const lock = fakeLock(['fail', 'cancel', 'ok']);
    const view = render(<AppLockSection shell={lock.shell} />);
    await tick();
    const sw = () =>
      view.getByRole('switch', { name: t('shell-app-lock-face') });
    for (let i = 0; i < 2; i++) {
      fireEvent.click(sw());
      await tick();
      expect(sw().getAttribute('aria-checked')).toBe('false');
      expect(localStorage.getItem(APP_LOCK_KEY)).toBeNull();
    }
    fireEvent.click(sw());
    await tick();
    expect(lock.asked.length).toBe(3);
    expect(sw().getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(APP_LOCK_KEY)).toBe('1');
    // Off without a check
    fireEvent.click(sw());
    await tick();
    expect(lock.asked.length).toBe(3);
    expect(sw().getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(APP_LOCK_KEY)).toBeNull();
  });

  test('no passcode on the device: the switch is disabled and says why', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    const lock = fakeLock();
    lock.shell.biometry = async () => ({ kind: 'none', available: false });
    const view = render(<AppLockSection shell={lock.shell} />);
    await tick();
    const sw = view.getByRole('switch', { name: t('shell-app-lock-passcode') });
    expect(sw.hasAttribute('disabled')).toBe(true);
    expect(view.getByText(t('shell-app-lock-unavailable'))).toBeTruthy();
  });
});
