import { afterEach, describe, expect, test } from 'bun:test';
import type { NotificationPayload } from '@hoko/schemas';
import {
  installLiveNotificationPublisher,
  notificationDeliveredEventOf,
  publishLiveNotification,
} from './live';

/** The desktop app's live copy of a delivery (#2336) */

afterEach(() => installLiveNotificationPublisher(null));

const payload: NotificationPayload = {
  title: 'Filled · BTC-USDT-PERP',
  body: 'Buy 0.001 @ 80,000',
  category: 'fill',
  url: '/perps',
  tag: 'fill:o-1:0.001',
  timestamp: 1,
};

describe('notificationDeliveredEventOf', () => {
  test('carries the Web Push payload object itself, not a re-rendered copy', () => {
    const e = notificationDeliveredEventOf({
      id: 'row-1',
      payload,
      bypassQuietHours: true,
      ignorePreferences: false,
      now: 2,
    });
    expect(e.payload).toBe(payload);
    expect(e).toEqual({
      type: 'notification',
      id: 'row-1',
      payload,
      bypassQuietHours: true,
      ignorePreferences: false,
      ts: 2,
    });
  });
});

describe('publishLiveNotification', () => {
  const e = notificationDeliveredEventOf({
    id: 'row-1',
    payload,
    bypassQuietHours: false,
    ignorePreferences: false,
    now: 2,
  });

  test('nothing installed: a no-op (scripts, jobs, the pre-#2336 behaviour)', async () => {
    await expect(publishLiveNotification('u', e)).resolves.toBeUndefined();
  });

  test('hands the event to the installed publisher', async () => {
    const got: [string, unknown][] = [];
    installLiveNotificationPublisher(async (userId, event) => {
      got.push([userId, event]);
    });
    await publishLiveNotification('u-1', e);
    expect(got).toEqual([['u-1', e]]);
  });

  test('a publisher that throws never reaches the delivery path', async () => {
    installLiveNotificationPublisher(async () => {
      throw new Error('redis down');
    });
    const warn = console.warn;
    const warned: unknown[] = [];
    console.warn = (...a: unknown[]) => warned.push(a);
    try {
      await expect(publishLiveNotification('u', e)).resolves.toBeUndefined();
    } finally {
      console.warn = warn;
    }
    expect(warned).toHaveLength(1);
  });
});
