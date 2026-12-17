import { afterEach, describe, expect, mock, test } from 'bun:test';
import {
  NOTIFICATION_CATEGORIES,
  type NotificationDeliveredEvent,
  type NotificationPreferences,
  shouldDeliver,
  systemNotificationOptions,
} from '@hoko/schemas';
import { setupDom } from '../test/dom';
import {
  deliveredNotificationOf,
  handleDeliveredFrame,
  notificationTargetPath,
  RecentIds,
  setNotificationNavigator,
  shouldShowDelivered,
  showPageNotification,
} from './desktop-notifications';
import { pushStatusRow } from './notifications';

/**
 * The desktop app's notifications (#2336): what the page does with a
 * `notification` event from `acct:me:events`. Server side (that the event
 * carries the Web Push payload) is tests/desktop-notification-event.test.ts.
 */

setupDom();

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  window.hokoDesktop = undefined;
  setNotificationNavigator(undefined);
});

/** UTC+8 */
const CST = -480;
/** 2026-12-16 15:00 UTC = 23:00 UTC+8: quiet hours for a UTC+8 user */
const NIGHT = Date.UTC(2026, 11, 16, 15);
/** 2026-12-16 04:00 UTC = 12:00 UTC+8 */
const NOON = Date.UTC(2026, 11, 16, 4);

function event(
  over: Partial<NotificationDeliveredEvent> = {},
  payload: Partial<NotificationDeliveredEvent['payload']> = {},
): NotificationDeliveredEvent {
  return {
    type: 'notification',
    id: '00000000-0000-4000-8000-000000233601',
    payload: {
      title: '已成交 · BTC-USDT-PERP',
      body: '永续买入 0.001 @ 80,000',
      category: 'fill',
      url: '/perps?symbol=BTC-USDT-PERP',
      tag: 'fill:o-1:0.001',
      timestamp: NOON,
      ...payload,
    },
    bypassQuietHours: false,
    ignorePreferences: false,
    ts: NOON,
    ...over,
  };
}

const quiet: NotificationPreferences = {
  categories: {},
  quietHours: true,
  tzOffsetMinutes: CST,
};

describe('parsing the pushed frame', () => {
  test('a notification event parses; the other account events do not count', () => {
    expect(deliveredNotificationOf(event())?.id).toBe(event().id);
    expect(
      deliveredNotificationOf({
        type: 'tpsl-fired',
        id: 'x',
        accountId: '00000000-0000-4000-8000-0000000020a0',
        symbol: 'BTC-USDT-PERP',
        marketType: 'perp',
        role: 'sl',
        pnl: -1,
        ts: NOON,
      }),
    ).toBeUndefined();
    expect(deliveredNotificationOf(null)).toBeUndefined();
  });

  test('refused: a cross-site click target, an unknown category, no title', () => {
    for (const bad of [
      event({}, { url: '//evil.com' }),
      event({}, { url: 'https://evil.com/x' }),
      { ...event(), payload: { ...event().payload, category: 'nope' } },
      { ...event(), payload: { ...event().payload, title: '' } },
    ]) {
      expect(deliveredNotificationOf(bad)).toBeUndefined();
    }
  });
});

describe('quiet hours and switches: the same decision Web Push gets', () => {
  /**
   * Parity: for every category, preference shape and moment, the desktop
   * decision equals what `deliverToUser`'s `allow` does for a Web Push
   * endpoint holding the same preferences (`shouldDeliver` with the event's
   * quiet-hours exemption)
   */
  test('every category × preferences × time × urgency matches shouldDeliver', () => {
    const prefsCases: NotificationPreferences[] = [
      quiet,
      { ...quiet, quietHours: false },
      { ...quiet, categories: { fill: false, liq: false, price: false } },
      { categories: {}, quietHours: true },
      { categories: {}, quietHours: true, timeZone: 'Asia/Shanghai' },
    ];
    let compared = 0;
    for (const category of NOTIFICATION_CATEGORIES) {
      for (const prefs of prefsCases) {
        for (const now of [NIGHT, NOON]) {
          for (const bypassQuietHours of [false, true]) {
            const e = event({ bypassQuietHours }, { category });
            expect(shouldShowDelivered(e, prefs, now)).toBe(
              shouldDeliver(category, prefs, now, { bypassQuietHours }),
            );
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBe(NOTIFICATION_CATEGORIES.length * 5 * 2 * 2);
  });

  test('quiet hours hold a fill; liquidation and urgent events pass; noon passes', () => {
    expect(shouldShowDelivered(event(), quiet, NIGHT)).toBe(false);
    expect(shouldShowDelivered(event(), quiet, NOON)).toBe(true);
    expect(
      shouldShowDelivered(event({}, { category: 'liq' }), quiet, NIGHT),
    ).toBe(true);
    expect(
      shouldShowDelivered(
        event({ bypassQuietHours: true }, { category: 'account' }),
        quiet,
        NIGHT,
      ),
    ).toBe(true);
  });

  test('a test notification ignores switches and quiet hours, like the server test', () => {
    const off = { ...quiet, categories: { fill: false } };
    expect(
      shouldShowDelivered(event({ ignorePreferences: true }), off, NIGHT),
    ).toBe(true);
  });

  test('no category: not filtered (deliverToUser does the same)', () => {
    const { category: _drop, ...payload } = event().payload;
    const e = { ...event(), payload };
    expect(shouldShowDelivered(e, quiet, NIGHT)).toBe(true);
  });
});

describe('one event, one system notification', () => {
  test('RecentIds: first claim wins, repeats are refused, the oldest falls off past the cap', () => {
    const seen = new RecentIds(2);
    expect(seen.claim('a')).toBe(true);
    expect(seen.claim('a')).toBe(false);
    expect(seen.claim('b')).toBe(true);
    expect(seen.claim('c')).toBe(true);
    expect(seen.claim('a')).toBe(true);
    expect(seen.claim('c')).toBe(false);
  });

  test('the same frame twice shows once; a filtered repeat stays filtered', () => {
    const shown: string[] = [];
    const deps = {
      seen: new RecentIds(),
      prefs: () => quiet,
      permission: () => 'granted' as const,
      show: (p: { title: string }) => {
        shown.push(p.title);
      },
      now: () => NOON,
    };
    expect(handleDeliveredFrame(event(), deps)).toBe('shown');
    expect(handleDeliveredFrame(event(), deps)).toBe('duplicate');
    expect(shown).toEqual([event().payload.title]);

    const night = { ...deps, now: () => NIGHT };
    const other = event({ id: 'other' });
    expect(handleDeliveredFrame(other, night)).toBe('filtered');
    // quiet hours ended in between: still not shown a second time
    expect(handleDeliveredFrame(other, deps)).toBe('duplicate');
    expect(shown).toHaveLength(1);
  });

  test('other frames are ignored; no permission or a throwing constructor do not show', () => {
    const base = {
      seen: new RecentIds(),
      prefs: () => quiet,
      show: () => {
        throw new Error('blocked');
      },
      now: () => NOON,
    };
    expect(
      handleDeliveredFrame(
        { type: 'other' },
        { ...base, permission: () => 'granted' },
      ),
    ).toBe('ignored');
    expect(
      handleDeliveredFrame(event({ id: 'p' }), {
        ...base,
        permission: () => 'denied',
      }),
    ).toBe('no-permission');
    const err = console.error;
    console.error = () => {};
    try {
      expect(
        handleDeliveredFrame(event({ id: 'q' }), {
          ...base,
          permission: () => 'granted',
        }),
      ).toBe('failed');
    } finally {
      console.error = err;
    }
  });
});

describe('showing and clicking', () => {
  class FakeNotification {
    static last: FakeNotification | undefined;
    onclick: ((e: { preventDefault: () => void }) => void) | null = null;
    closed = false;
    constructor(
      readonly title: string,
      readonly options: NotificationOptions,
    ) {
      FakeNotification.last = this;
    }
    close() {
      this.closed = true;
    }
  }

  test('shown with the Service Worker options (same tag / body / data as Web Push)', () => {
    const payload = event().payload;
    showPageNotification(
      payload,
      FakeNotification as unknown as typeof Notification,
    );
    const n = FakeNotification.last;
    if (!n) throw new Error('not shown');
    expect(n.title).toBe(payload.title);
    const { timestamp: _a, ...got } = n.options as Record<string, unknown>;
    const { timestamp: _b, ...want } = systemNotificationOptions(
      payload,
      0,
    ) as unknown as Record<string, unknown>;
    expect(got).toEqual(want);
    expect(n.options.tag).toBe(payload.tag);
  });

  test('a click asks the shell to bring the window forward and opens the page in place', async () => {
    const focused: number[] = [];
    window.hokoDesktop = {
      platform: 'electron',
      focusWindow: () => {
        focused.push(1);
      },
    };
    // happy-dom starts on about:blank (origin "null"); the app has a real one
    (
      window as unknown as { happyDOM: { setURL: (u: string) => void } }
    ).happyDOM.setURL('https://app.hoko.finance/');
    const went: string[] = [];
    setNotificationNavigator((p) => went.push(p));
    showPageNotification(
      event().payload,
      FakeNotification as unknown as typeof Notification,
    );
    const n = FakeNotification.last;
    const preventDefault = mock(() => {});
    n?.onclick?.({ preventDefault });
    await Promise.resolve();
    await Promise.resolve();
    expect(preventDefault).toHaveBeenCalled();
    expect(n?.closed).toBe(true);
    expect(focused).toEqual([1]);
    expect(went).toEqual(['/perps?symbol=BTC-USDT-PERP']);
  });

  test('click target: same-origin paths only, the notification center otherwise', () => {
    const o = 'https://app.hoko.finance';
    expect(notificationTargetPath('/positions?tab=perp#x', o)).toBe(
      '/positions?tab=perp#x',
    );
    expect(notificationTargetPath(undefined, o)).toBe('/notifications');
    expect(notificationTargetPath('//evil.com/x', o)).toBe('/notifications');
    expect(notificationTargetPath('https://evil.com/x', o)).toBe(
      '/notifications',
    );
  });
});

describe('settings copy', () => {
  test('the desktop app says when notifications arrive and that Telegram covers a closed app', () => {
    const desktop = pushStatusRow({
      liveNotifications: true,
      push: false,
      pushConfigured: true,
      subscribed: false,
    });
    expect(desktop).toEqual({
      key: 'misc-desktop-app-notifications-while-window-open',
      tone: 'muted',
    });
  });

  test('a browser keeps its Web Push lines', () => {
    const row = (push: boolean, pushConfigured: boolean, subscribed: boolean) =>
      pushStatusRow({
        liveNotifications: false,
        push,
        pushConfigured,
        subscribed,
      }).key;
    expect(row(true, true, true)).toBe(
      'misc-subscribed-background-push-notifications-arrive-even',
    );
    expect(row(true, true, false)).toBe(
      'misc-not-subscribed-background-push-now-notifications',
    );
    expect(row(true, false, false)).toBe(
      'misc-build-has-no-push-public-key-so',
    );
    expect(row(false, true, false)).toBe(
      'misc-browser-does-not-support-web-push-so',
    );
  });
});
