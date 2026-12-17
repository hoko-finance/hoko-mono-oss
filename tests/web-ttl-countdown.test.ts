/**
 * Order time-to-live: input conversion (apps/web/src/lib/ttl.ts) and the
 * countdown's stop condition (apps/web/src/components/ttl-remaining.tsx).
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-order-leverage-badge). The component half can only pin source
 * text — it depends on the `@/i18n` alias, which can't be imported here.
 */
import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { ttlToMinutes } from '../apps/web/src/lib/ttl';

describe('ttlToMinutes', () => {
  test('converts by unit, hours times 60', () => {
    expect(ttlToMinutes('30', 'min')).toBe(30);
    expect(ttlToMinutes('2', 'hour')).toBe(120);
  });

  test('empty / 0 / invalid all return undefined (= no expiry)', () => {
    // The request field is positive(), so sending 0 gets rejected by zod as a
    // 400 with no business code; and a user entering 0 means "no
    // time-to-live" anyway
    for (const v of ['', '0', 'abc']) {
      expect(ttlToMinutes(v, 'min')).toBeUndefined();
      expect(ttlToMinutes(v, 'hour')).toBeUndefined();
    }
  });
});

describe('TtlRemaining stop criterion', () => {
  /**
   * The only thing to guard: **while time remains > 0, the timer must not
   * stop**.
   *
   * The old code called `clearInterval` on entering the last minute (the
   * displayed value really doesn't change during it), but `left` is the
   * component's own state with an effect depending only on `expiresAt`, so
   * re-renders from panel polling don't recompute it — it got stuck **forever**
   * at "剩 <1 分" (<1 min left), and "到期待撤" (expired, canceling) never once
   * appeared on the normal path. An order that can't be canceled (account
   * disabled, the exchange repeatedly refusing the cancel) would keep showing
   * "less than a minute left" while it had long expired.
   */
  test('stops only when next <= 0; the last minute switches to sleeping until the moment of expiry', async () => {
    const src = await readFile(
      'apps/web/src/components/ttl-remaining.tsx',
      'utf-8',
    );
    expect(src).toContain('if (next <= 0) return;');
    // No idle ticking in the last minute, but that final tick must remain
    expect(src).toContain('next <= 60_000 ? next : 30_000');
    // The old style of clearing the timer on entering the last minute must
    // not come back
    expect(src).not.toContain('if (next <= 60_000) clearInterval');
    // The "到期待撤" (expired, canceling) branch must really be reachable
    expect(src).toContain("t('perp-expired-cancelling')");
  });
});
