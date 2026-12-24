import { afterAll, describe, expect, test } from 'bun:test';
import { t } from '@/i18n';
import { useMarketStore } from '@/stores/market';
import {
  fmtElapsed,
  groupFeeds,
  type MarketConnectionInput,
  marketConnectionView,
  overCapText,
  STALE_AFTER_MS,
} from './market-connection';

const NOW = 1_000_000_000;

function view(over: Partial<MarketConnectionInput>) {
  return marketConnectionView({
    status: 'connected',
    downSince: NOW - 60_000,
    connectedAt: NOW - 60_000,
    lastPushAt: NOW - 1_000,
    subscribed: 3,
    now: NOW,
    ...over,
  });
}

describe('fmtElapsed', () => {
  test('truncates, never rounds up into the next unit', () => {
    expect(fmtElapsed(0)).toBe(t('shell-feed-duration-sec', { n: 0 }));
    expect(fmtElapsed(59_999)).toBe(t('shell-feed-duration-sec', { n: 59 }));
    expect(fmtElapsed(60_000)).toBe(t('shell-feed-duration-min', { n: 1 }));
    expect(fmtElapsed(3_599_999)).toBe(t('shell-feed-duration-min', { n: 59 }));
    expect(fmtElapsed(7_200_000)).toBe(t('shell-feed-duration-hour', { n: 2 }));
  });

  test('a clock running slightly backwards shows 0, not a negative', () => {
    expect(fmtElapsed(-500)).toBe(t('shell-feed-duration-sec', { n: 0 }));
  });
});

describe('marketConnectionView', () => {
  test('healthy: green, short label, nothing expanded', () => {
    expect(view({})).toEqual({ tone: 'up', label: t('shell-feed-connected') });
  });

  test('too many windows: the reason, whatever the retry is at (#2497)', () => {
    for (const status of ['connecting', 'connected', 'disconnected'] as const) {
      expect(view({ status, quota: { full: true, max: 8 } })).toEqual({
        tone: 'warning',
        label: t('shell-feed-over-cap'),
      });
    }
    expect(overCapText({ full: true, max: 8 })).toBe(
      t('shell-feed-over-cap-hint-n', { n: 8 }),
    );
    expect(overCapText({ full: true, max: undefined })).toBe(
      t('shell-feed-over-cap-hint'),
    );
    // At the cap but in: nothing is wrong with this window
    const quota = { full: false, count: 8, max: 8 } as const;
    expect(view({ quota })).toEqual(view({}));
    expect(overCapText(quota)).toBeUndefined();
  });

  test('disconnected: red, counts from downSince, shows the last push age', () => {
    expect(
      view({
        status: 'disconnected',
        downSince: NOW - 12_000,
        lastPushAt: NOW - 13_000,
      }),
    ).toEqual({
      tone: 'down',
      label: t('shell-feed-disconnected-for', {
        dur: t('shell-feed-duration-sec', { n: 12 }),
      }),
      detail: t('shell-feed-last-update-ago', {
        dur: t('shell-feed-duration-sec', { n: 13 }),
      }),
    });
  });

  test('disconnected before any push: no "last update" detail', () => {
    expect(
      view({ status: 'disconnected', lastPushAt: undefined }).detail,
    ).toBeUndefined();
  });

  test('reconnecting keeps the outage length (it does not reset per attempt)', () => {
    expect(view({ status: 'connecting', downSince: NOW - 40_000 })).toEqual({
      tone: 'warning',
      label: t('shell-feed-reconnecting'),
      detail: t('shell-feed-disconnected-for', {
        dur: t('shell-feed-duration-sec', { n: 40 }),
      }),
    });
  });

  test('first connect is "connecting", not "reconnecting"', () => {
    expect(view({ status: 'connecting', connectedAt: undefined })).toEqual({
      tone: 'warning',
      label: t('shell-feed-connecting'),
    });
  });

  test('connected but silent past the stale threshold: amber + last push age', () => {
    const v = view({ lastPushAt: NOW - STALE_AFTER_MS - 1_000 });
    expect(v.tone).toBe('warning');
    expect(v.label).toBe(t('shell-feed-connected'));
    expect(v.detail).toBe(
      t('shell-feed-last-update-ago', {
        dur: fmtElapsed(STALE_AFTER_MS + 1_000),
      }),
    );
  });

  test('silence is not a fault when no page subscribes to market data', () => {
    expect(
      view({ lastPushAt: NOW - 10 * STALE_AFTER_MS, subscribed: 0 }).tone,
    ).toBe('up');
  });

  test('a fresh connection gets the full threshold before being called stale', () => {
    // Last push long ago (before the outage), but connected just now
    expect(
      view({ lastPushAt: NOW - 600_000, connectedAt: NOW - 2_000 }).tone,
    ).toBe('up');
    expect(
      view({
        lastPushAt: undefined,
        connectedAt: NOW - STALE_AFTER_MS - 1,
      }),
    ).toEqual({
      tone: 'warning',
      label: t('shell-feed-connected'),
      detail: t('shell-feed-no-updates-yet'),
    });
  });
});

describe('groupFeeds', () => {
  test('groups by exchange + env, latest push wins, live before demo', () => {
    expect(
      groupFeeds(
        [
          'md:ticker:okx:demo:BTC-USDT-SWAP',
          'md:book:okx:demo:BTC-USDT-SWAP',
          'md:ticker:bitget:live:BTCUSDT',
          'md:ticker:okx:live:ETH-USDT-SWAP',
          'md:candle:okx:live:ETH-USDT-SWAP:1m',
        ],
        {
          'md:ticker:okx:demo:BTC-USDT-SWAP': 100,
          'md:book:okx:demo:BTC-USDT-SWAP': 300,
          'md:ticker:okx:live:ETH-USDT-SWAP': 50,
          // Not subscribed any more: must not count
          'md:ticker:okx:live:SOL-USDT-SWAP': 999,
        },
      ),
    ).toEqual([
      { exchange: 'bitget', env: 'live' },
      { exchange: 'okx', env: 'live', lastAt: 50 },
      { exchange: 'okx', env: 'demo', lastAt: 300 },
    ]);
  });

  test('skips shapes whose environment it cannot read', () => {
    expect(groupFeeds(['md:ticker:okx:paper:X', 'acct:123', 'md'], {})).toEqual(
      [],
    );
  });
});

describe('store bookkeeping', () => {
  // bun test shares the module registry across files: put the store back
  const initial = useMarketStore.getState();
  afterAll(() => useMarketStore.setState(initial, true));

  test('the outage clock starts when leaving connected, not on each flap', () => {
    const store = useMarketStore;
    const realNow = Date.now;
    try {
      Date.now = () => 1_000;
      store.getState().setWsStatus('connected');
      expect(store.getState().wsConnectedAt).toBe(1_000);
      Date.now = () => 2_000;
      store.getState().setWsStatus('disconnected');
      expect(store.getState().wsDownSince).toBe(2_000);
      Date.now = () => 3_000;
      store.getState().setWsStatus('connecting');
      Date.now = () => 4_000;
      store.getState().setWsStatus('disconnected');
      expect(store.getState().wsDownSince).toBe(2_000);
    } finally {
      Date.now = realNow;
    }
  });

  test('a market flush records lastPushAt', () => {
    const realNow = Date.now;
    try {
      Date.now = () => 5_000;
      useMarketStore.getState().applyBatch({
        tickers: [],
        optionQuotes: [],
        books: [],
        channels: ['md:ticker:okx:live:X'],
      });
      expect(useMarketStore.getState().lastPushAt).toBe(5_000);
    } finally {
      Date.now = realNow;
    }
  });
});
