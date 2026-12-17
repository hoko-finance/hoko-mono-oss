import { afterEach, describe, expect, mock, test } from 'bun:test';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setupDom } from '../test/dom';

setupDom();

/*
  The SW is registered by useRegisterSW, called from the update card. The
  virtual module exists only under Vite, so it is stubbed to count calls
  (status-bar-update.test.tsx stubs it too; bun patches the live binding,
  so whichever file runs uses its own stub).
*/
let registerCalls = 0;
mock.module('virtual:pwa-register/react', () => ({
  useRegisterSW: () => {
    registerCalls += 1;
    return {
      needRefresh: [false, () => {}],
      offlineReady: [false, () => {}],
      updateServiceWorker: async () => {},
    };
  },
}));

const { PwaUpdatePrompt } = await import('./pwa-prompts');
const { notificationSupport } = await import('@/lib/notifications');

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  window.hokoDesktop = undefined;
  registerCalls = 0;
});

function mountUpdatePrompt() {
  render(
    <MemoryRouter>
      <PwaUpdatePrompt />
    </MemoryRouter>,
  );
}

describe('Service Worker registration by platform', () => {
  test('web registers it', () => {
    g.__HOKO_PLATFORM__ = undefined;
    mountUpdatePrompt();
    expect(registerCalls).toBeGreaterThan(0);
  });

  test('Electron (hosted site) registers it', () => {
    g.__HOKO_PLATFORM__ = undefined;
    window.hokoDesktop = { platform: 'electron' };
    mountUpdatePrompt();
    expect(registerCalls).toBeGreaterThan(0);
  });

  test('iOS / Android do not', () => {
    for (const p of ['ios', 'android']) {
      g.__HOKO_PLATFORM__ = p;
      mountUpdatePrompt();
    }
    expect(registerCalls).toBe(0);
  });
});

describe('Web Push entry by platform', () => {
  /*
    happy-dom has neither serviceWorker nor PushManager, so the browser half
    is faked; what's under test is that Electron turns the entry off even
    when the APIs are present.
  */
  function withPushApis(run: () => void) {
    const nav = navigator as unknown as Record<string, unknown>;
    const win = window as unknown as Record<string, unknown>;
    const hadSw = 'serviceWorker' in nav;
    const hadPm = 'PushManager' in win;
    if (!hadSw) {
      Object.defineProperty(nav, 'serviceWorker', {
        value: {},
        configurable: true,
      });
    }
    if (!hadPm) win.PushManager = function PushManager() {};
    try {
      run();
    } finally {
      if (!hadSw) Reflect.deleteProperty(nav, 'serviceWorker');
      if (!hadPm) Reflect.deleteProperty(win, 'PushManager');
    }
  }

  test('web offers push when the browser has it', () => {
    g.__HOKO_PLATFORM__ = undefined;
    withPushApis(() => expect(notificationSupport().push).toBe(true));
  });

  test('Electron hides it even though PushManager exists', () => {
    g.__HOKO_PLATFORM__ = undefined;
    window.hokoDesktop = { platform: 'electron' };
    withPushApis(() => expect(notificationSupport().push).toBe(false));
  });
});
