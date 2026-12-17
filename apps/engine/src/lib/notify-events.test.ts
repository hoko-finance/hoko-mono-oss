import { describe, expect, mock, test } from 'bun:test';

/**
 * Pins **the two characters in the notification title**: when `kind` takes
 * the tp branch it must say "止盈" (take-profit).
 *
 * Why this deserves a test: standalone trailing orders used to hard-code kind
 * as `'sl'`, so when a leg created via "+ 移动止盈" (+ Trailing TP) executed
 * or expired, the push said "止损已执行" (Stop-loss executed) — and this one is
 * **pushed to the phone**: a UI label can be compared on the spot, a push
 * can't.
 *
 * Nothing is really sent: `emitNotification` is replaced with a capturer and
 * this test calls `render` itself. A real send writes the notifications table
 * and pushes to the user's devices per subscription (memory
 * notifications-module-done).
 *
 * ⚠️ **`mock.module` is process-wide and rewrites modules already in the
 * registry** (same as the comment on `tests/web-session-expiry.test.ts`).
 * `bun test packages apps` is one process: `apps/api/src/lib/notify-events.ts`
 * also imports `@hoko/notifications`, and `perp-activity` / `option-activity`
 * / `claim-orders` are all on its call chain. If the stub intercepted
 * unconditionally, **other test files would silently get my stub depending
 * on load order** — nobody asserts on notifications today, so the full run is
 * green: exactly the latent kind bun-test-shared-module-registry describes,
 * whose symptom would be some unrelated test mysteriously turning red or
 * green one day.
 *
 * So the stub **forwards to the real implementation by default** and only
 * intercepts inside the short stretch where this file explicitly turns on
 * `capturing`. Outside this file, `@hoko/notifications` behaves exactly as if
 * never mocked.
 */
const captured: {
  userId: string;
  render: (lang: 'zh' | 'en') => { title: string; body?: string };
}[] = [];
let capturing = false;

const real = await import('@hoko/notifications');
mock.module('@hoko/notifications', () => ({
  ...real,
  emitNotification: async (db: unknown, event: (typeof captured)[number]) => {
    if (!capturing) {
      return (
        real.emitNotification as unknown as (
          d: unknown,
          e: unknown,
        ) => Promise<boolean>
      )(db, event);
    }
    captured.push(event);
    return true;
  },
}));

const {
  notifyConditionalExecuted,
  notifyConditionalExpired,
  notifyConditionalFailed,
} = await import('./notify-events');

const account = { exchange: 'okx' as const, simulated: true };

/**
 * Emit one and return the Chinese title (rendering is a synchronous pure
 * function, see NotificationEvent.render)
 */
async function titleOf(emit: () => Promise<void>): Promise<string> {
  captured.length = 0;
  capturing = true;
  try {
    await emit();
  } finally {
    // Closing the window must be in finally: miss it once and the stub takes
    // effect for the whole process from here on
    capturing = false;
  }
  expect(captured.length).toBe(1);
  return captured[0]?.render('zh').title ?? '';
}

/** Emit one and return the Chinese body (same as titleOf) */
async function bodyOf(emit: () => Promise<void>): Promise<string> {
  captured.length = 0;
  capturing = true;
  try {
    await emit();
  } finally {
    capturing = false;
  }
  expect(captured.length).toBe(1);
  return captured[0]?.render('zh').body ?? '';
}

/**
 * The PnL line. Pins two things: **the sign of the direction** (an SL closing
 * a long printed as + makes the user think they're making money), and
 * **writing nothing at all when it can't be computed** (showing "unknown" as
 * +0.00 is far worse than not showing it).
 */
describe('notify-events close PnL', () => {
  const closed = {
    userId: 'u1',
    conditionalId: 'c-pnl',
    revision: 1,
    localOrderId: 'o-pnl',
    symbol: 'ETH-USDT-PERP',
    marketType: 'perp' as const,
    account,
    filledBase: '2',
    positionSide: 'long' as const,
    entryPrice: '3000',
  };

  test('TP closes a long: a gain carries +', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        kind: 'tp',
        avgFillPrice: '3100',
      }),
    );
    expect(body).toContain(
      '本笔盈亏 +200.0000 USDT（价格 +3.33%，未计手续费）',
    );
  });

  test('SL closes a long: a loss carries −', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-2',
        kind: 'sl',
        avgFillPrice: '2900',
      }),
    );
    expect(body).toContain('本笔盈亏 -200.0000 USDT');
  });

  /**
   * Leverage comes from the live position snapshot taken before the close
   * (passed along by executor); ROE = price change × leverage
   */
  test('with leverage: writes both the price change and ROE', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-lev',
        kind: 'sl',
        avgFillPrice: '2970',
        leverage: 10,
      }),
    );
    expect(body).toContain(
      '本笔盈亏 -60.0000 USDT（价格 -1.00%，收益率 -10.00%，未计手续费）',
    );
  });

  /**
   * #469: TP on a short — price fell, money made. "价格" (Price) describes
   * only the market (-); ROE follows the position direction (+). The old
   * implementation printed + for both, and users read it as the price rising.
   */
  test('TP closes a short: the price prints its actual drop, ROE is positive', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-short',
        kind: 'tp',
        positionSide: 'short',
        avgFillPrice: '2970',
        leverage: 10,
      }),
    );
    expect(body).toContain(
      '本笔盈亏 +60.0000 USDT（价格 -1.00%，收益率 +10.00%，未计手续费）',
    );
  });

  test('limit leg accepted but unfilled: no fill price means no PnL', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-3',
        kind: 'tp',
        filledBase: undefined,
      }),
    );
    expect(body).not.toContain('盈亏');
  });

  test('a plan order opens a position; no PnL', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-4',
        kind: 'entry',
        avgFillPrice: '3100',
      }),
    );
    expect(body).not.toContain('盈亏');
  });

  test('coin-margined options cannot be converted to USD: no PnL', async () => {
    const body = await bodyOf(() =>
      notifyConditionalExecuted({
        ...closed,
        conditionalId: 'c-pnl-5',
        kind: 'tp',
        symbol: 'BTC-26DEC25-100000-C',
        marketType: 'option',
        entryPrice: '0.02',
        avgFillPrice: '0.03',
      }),
    );
    expect(body).not.toContain('盈亏');
  });
});

describe('notify-events KIND_LABEL', () => {
  test('execution notice: tp says take-profit, sl says stop-loss', async () => {
    const tp = await titleOf(() =>
      notifyConditionalExecuted({
        userId: 'u1',
        kind: 'tp',
        symbol: 'ETH-USDT-PERP',
        conditionalId: 'c1',
        revision: 1,
        localOrderId: 'o1',
        marketType: 'perp',
        account,
      }),
    );
    const sl = await titleOf(() =>
      notifyConditionalExecuted({
        userId: 'u1',
        kind: 'sl',
        symbol: 'ETH-USDT-PERP',
        conditionalId: 'c2',
        revision: 1,
        localOrderId: 'o2',
        marketType: 'perp',
        account,
      }),
    );
    expect(tp).toContain('止盈');
    expect(tp).not.toContain('止损');
    expect(sl).toContain('止损');
  });

  test('expiry notice: tp says take-profit', async () => {
    const tp = await titleOf(() =>
      notifyConditionalExpired({
        userId: 'u1',
        conditionalId: 'c3',
        kind: 'tp',
        symbol: 'ETH-USDT-PERP',
        marketType: 'perp',
        account,
      }),
    );
    expect(tp).toContain('止盈');
    expect(tp).not.toContain('止损');
  });

  test('failure notice: tp says take-profit', async () => {
    const tp = await titleOf(() =>
      notifyConditionalFailed({
        userId: 'u1',
        conditionalId: 'c4',
        revision: 1,
        keepMonitoring: false,
        kind: 'tp',
        symbol: 'ETH-USDT-PERP',
        reason: 'no_position',
        marketType: 'perp',
        account,
      }),
    );
    expect(tp).toContain('止盈');
    expect(tp).not.toContain('止损');
  });
});

/**
 * #520: mid-retry, the two `*_fill_unverified` saying "等待重查" (awaiting
 * re-check) is true; after retries are exhausted and it's finalized as
 * failed, saying so is a lie — no path will come back to re-check, and the
 * position may already have been bought. Pins that the terminal one says
 * "已放弃" (abandoned) and has an English counterpart (a missing entry
 * prints the Chinese verbatim).
 */
describe('notify-events unverified fill qty: wording for in-progress and terminal states', () => {
  async function failure(
    reason: string,
    keepMonitoring: boolean,
    kind = 'timed_close',
  ) {
    captured.length = 0;
    capturing = true;
    try {
      await notifyConditionalFailed({
        userId: 'u1',
        conditionalId: `c-${reason}-${keepMonitoring}`,
        revision: 1,
        keepMonitoring,
        kind,
        symbol: 'BTC-USD-261225-200000-C',
        reason,
        marketType: 'option',
        account,
      });
    } finally {
      capturing = false;
    }
    expect(captured.length).toBe(1);
    return {
      zh: captured[0]?.render('zh').body ?? '',
      en: captured[0]?.render('en').body ?? '',
    };
  }

  test.each([
    ['source_fill_unverified', 'timed_close'],
    ['source_gone_unverified', 'timed_close'],
    ['ioc_fill_unverified', 'timed_close'],
    ['ioc_fill_unverified', 'entry'],
  ])(
    '%s (%s) retries exhausted: says it gave up and asks for a manual check, no longer says it is waiting to re-check',
    async (reason, kind) => {
      const { zh, en } = await failure(reason, false, kind);
      expect(zh).toContain('已放弃');
      expect(zh).toContain('请手动检查持仓');
      expect(zh).not.toContain('等待重查');
      expect(en).toContain('abandoned');
      expect(en).not.toMatch(/[一-鿿]/);
    },
  );

  /**
   * #547 item 1: when the exchange says the order is gone at cancel time
   * (gone_unverified), it has most likely filled — #520's typical case is
   * exactly a fully filled source order whose read-back failed. Sharing the
   * "开仓委托已撤销" (Entry order canceled) line with "we canceled it" makes
   * users read it as "nothing was bought".
   */
  test.each([true, false])(
    'source_gone_unverified (keepMonitoring=%p) does not say "canceled" and points out it may have filled',
    async (keepMonitoring) => {
      const { zh, en } = await failure(
        'source_gone_unverified',
        keepMonitoring,
      );
      expect(zh).not.toContain('已撤销');
      expect(zh).toContain('可能已');
      expect(zh).toContain('成交');
      expect(en).not.toMatch(/\bcanceled\b/);
      expect(en).toContain('may have');
      expect(en).not.toMatch(/[一-鿿]/);
    },
  );

  test('control: the canceled_unverified code still says "canceled" (we canceled it, so that is true)', async () => {
    const { zh } = await failure('source_fill_unverified', false);
    expect(zh).toContain('已撤销');
  });

  test('control: a tp/sl leg returning to monitoring (keepMonitoring) still says it is waiting to re-check', async () => {
    const { zh } = await failure('ioc_fill_unverified', true, 'sl');
    expect(zh).toContain('等待重查');
    expect(zh).not.toContain('已放弃');
  });
});
