import { describe, expect, test } from 'bun:test';
import {
  ACCOUNT_EVENTS_ALIAS,
  accountEvent,
  accountEventsChannel,
  tpslFiredRoleOfKind,
} from './account-events';

/** The account-event contract (#2060): channel names, payload, leg roles */

const ok = {
  type: 'tpsl-fired',
  id: 'tpsl:done:c-1:3:o-1',
  accountId: '00000000-0000-4000-8000-0000000020a0',
  symbol: 'BTC-USDT-PERP',
  marketType: 'perp',
  role: 'sl',
  pnl: -5,
  ts: 1_765_000_000_000,
};

describe('account events', () => {
  test('channel: DID in the middle (it contains colons), alias with me', () => {
    expect(accountEventsChannel('did:privy:abc')).toBe(
      'acct:did:privy:abc:events',
    );
    expect(ACCOUNT_EVENTS_ALIAS).toBe('acct:me:events');
  });

  test('a tpsl-fired payload parses; role and pnl may be null', () => {
    expect(accountEvent.safeParse(ok).success).toBe(true);
    expect(
      accountEvent.safeParse({ ...ok, role: null, pnl: null }).success,
    ).toBe(true);
  });

  test('refused: unknown type / role / market, non-finite pnl, a non-uuid account', () => {
    for (const bad of [
      { ...ok, type: 'other' },
      { ...ok, role: 'entry' },
      { ...ok, marketType: 'spot' },
      { ...ok, pnl: Number.POSITIVE_INFINITY },
      { ...ok, pnl: '-5' },
      { ...ok, accountId: 'acc-1' },
    ]) {
      expect(accountEvent.safeParse(bad).success).toBe(false);
    }
  });

  test('leg kind → role: tp / sl as is, the backstop is breakeven, entry and timed close are none', () => {
    expect(tpslFiredRoleOfKind('tp')).toBe('tp');
    expect(tpslFiredRoleOfKind('sl')).toBe('sl');
    expect(tpslFiredRoleOfKind('breakeven_backstop')).toBe('breakeven');
    expect(tpslFiredRoleOfKind('entry')).toBeUndefined();
    expect(tpslFiredRoleOfKind('timed_close')).toBeUndefined();
  });
});

describe('notification event (#2336)', () => {
  const n = {
    type: 'notification',
    id: '00000000-0000-4000-8000-000000233601',
    payload: {
      title: 'Filled · BTC-USDT-PERP',
      body: 'Buy 0.001 @ 80,000',
      category: 'fill',
      url: '/perps?symbol=BTC-USDT-PERP',
      tag: 'fill:o-1:0.001',
      timestamp: 1_765_000_000_000,
    },
    bypassQuietHours: false,
    ignorePreferences: false,
    ts: 1_765_000_000_000,
  };

  test('parses; only the title is required in the payload', () => {
    expect(accountEvent.safeParse(n).success).toBe(true);
    expect(
      accountEvent.safeParse({ ...n, payload: { title: 'x' } }).success,
    ).toBe(true);
  });

  test('refused: a cross-site url, an unknown category, an empty title, a missing switch', () => {
    for (const bad of [
      { ...n, payload: { ...n.payload, url: '//evil.com' } },
      { ...n, payload: { ...n.payload, url: 'https://evil.com' } },
      { ...n, payload: { ...n.payload, category: 'spam' } },
      { ...n, payload: { ...n.payload, title: '' } },
      { ...n, bypassQuietHours: undefined },
    ]) {
      expect(accountEvent.safeParse(bad).success).toBe(false);
    }
  });
});
