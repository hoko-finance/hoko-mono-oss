/**
 * Locks down the notification rules (apps/web/src/lib/notification-payload.ts).
 *
 * This module is used on both sides: the page (lib/notifications.ts) and the
 * Service Worker (src/sw.ts). The SW side has no observability at all — errors
 * thrown in the push handler are invisible to the user, and a wrong redirect
 * just shows as "clicking the notification does nothing / goes somewhere
 * weird", so three rules that are easy to break casually are mechanized here:
 *
 * 1. **Do-not-disturb across midnight**: 23:00–08:00 spans two days, so the
 *    check must be "or". Written as "and" it's always false, do-not-disturb
 *    stops working entirely, and no feature test notices anything.
 * 2. **Liquidation alerts are exempt**: "your money is about to vanish" must
 *    be said even at midnight. Muting liq along with the rest is a product
 *    incident.
 * 3. **Click-through accepts only same-origin relative paths**: the push
 *    payload comes from the server, and a protocol-relative address like
 *    `//evil.com` looks like an in-site path but resolves cross-site — the
 *    easiest one to miss.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-session-expiry.test.ts). The module under test deliberately
 * has no DOM dependency, so it can be imported directly here without stubs.
 */
import { expect, test } from 'bun:test';
import {
  isQuietHour,
  isSuppressedNow,
  parseNotificationPayload,
  QUIET_HOURS,
  safeNotificationUrl,
} from '../apps/web/src/lib/notification-payload';

/**
 * A given hour today (local time zone — do-not-disturb follows the user's
 * local schedule, not UTC)
 */
function at(hour: number): Date {
  return new Date(2026, 7, 26, hour, 30, 0);
}

test('quiet hours across midnight: anything between 23:00 and 08:00 the next day counts', () => {
  expect(QUIET_HOURS).toEqual({ startHour: 23, endHour: 8 });
  for (const hour of [23, 0, 3, 7]) {
    expect(isQuietHour(at(hour))).toBe(true);
  }
  for (const hour of [8, 12, 18, 22]) {
    expect(isQuietHour(at(hour))).toBe(false);
  }
});

test('liquidation alerts are exempt from quiet hours; other categories are muted as usual', () => {
  expect(isSuppressedNow('liq', at(3))).toBe(false);
  expect(isSuppressedNow('fill', at(3))).toBe(true);
  expect(isSuppressedNow('tpsl', at(3))).toBe(true);
  // Notifications without a category (local fallback) are treated as regular
  // notifications
  expect(isSuppressedNow(undefined, at(3))).toBe(true);
});

test('outside quiet hours everything passes, including liquidation alerts', () => {
  expect(isSuppressedNow('liq', at(14))).toBe(false);
  expect(isSuppressedNow('fill', at(14))).toBe(false);
});

test('push payload parsing: missing title or non-object is always invalid, left to the caller fallback', () => {
  expect(parseNotificationPayload(null)).toBeNull();
  expect(parseNotificationPayload('成交了')).toBeNull();
  expect(parseNotificationPayload({ body: '只有正文' })).toBeNull();
  expect(parseNotificationPayload({ title: '   ' })).toBeNull();
});

test('push payload parsing: known fields are kept, unknown categories are dropped rather than passed through', () => {
  const parsed = parseNotificationPayload({
    title: '  止盈已触发  ',
    body: '+$38.60',
    category: 'tpsl',
    url: '/perps',
    tag: 'tpsl:BTC',
    timestamp: 1_770_000_000_000,
    extra: '协议演进多出来的字段',
  });
  expect(parsed).toEqual({
    title: '止盈已触发',
    body: '+$38.60',
    category: 'tpsl',
    url: '/perps',
    tag: 'tpsl:BTC',
    timestamp: 1_770_000_000_000,
  });
  // The category drives the toggles and do-not-disturb exemptions, so the
  // server must not slip in a value this side doesn't recognize
  expect(parseNotificationPayload({ title: 'x', category: 'liq  ' })).toEqual({
    title: 'x',
  });
});

test('click navigation only accepts same-origin relative paths; otherwise falls back to the notification center', () => {
  const origin = 'https://app.hoko.finance';
  const fallback = `${origin}/notifications`;

  expect(safeNotificationUrl('/perps', origin)).toBe(`${origin}/perps`);
  expect(safeNotificationUrl('/options/pro?symbol=BTC', origin)).toBe(
    `${origin}/options/pro?symbol=BTC`,
  );

  // Protocol-relative address: starts with / but resolves cross-site
  expect(safeNotificationUrl('//evil.com/phish', origin)).toBe(fallback);
  expect(safeNotificationUrl('https://evil.com', origin)).toBe(fallback);
  expect(safeNotificationUrl('javascript:alert(1)', origin)).toBe(fallback);
  expect(safeNotificationUrl(undefined, origin)).toBe(fallback);
  expect(safeNotificationUrl(42, origin)).toBe(fallback);
});
