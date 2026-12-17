import { describe, expect, test } from 'bun:test';
import {
  apiRoutePrefix,
  TRADE_MODE_ROUTE_CLASSES,
  tradeModeRouteClass,
  tradeModeRouteKey,
} from './trade-mode-routes';

describe('apiRoutePrefix', () => {
  test('first segment, query and fragment dropped', () => {
    expect(apiRoutePrefix('/perps/orders')).toBe('/perps');
    expect(apiRoutePrefix('/perps/orders?accountId=1')).toBe('/perps');
    expect(apiRoutePrefix('/perps?x=/options')).toBe('/perps');
    expect(apiRoutePrefix('/ws#x')).toBe('/ws');
    expect(apiRoutePrefix('//positions')).toBe('/positions');
    expect(apiRoutePrefix('positions/x')).toBe('/positions');
    expect(apiRoutePrefix('')).toBe('/');
    expect(apiRoutePrefix('/')).toBe('/');
    expect(apiRoutePrefix('/notifications/read')).toBe('/notifications');
  });
});

describe('tradeModeRouteClass', () => {
  test('nested mounts follow their parent', () => {
    expect(tradeModeRouteClass('/options/settlements')).toBe('mode');
    expect(tradeModeRouteClass('/agent/v1/sources')).toBe('shared');
  });

  test('the trading routes follow the mode', () => {
    for (const p of [
      '/perps/orders',
      '/options/positions',
      '/positions',
      '/exchange-accounts/1/portfolio',
      '/templates',
      '/trade-notes',
      '/markets/perps',
      '/onboarding',
      '/copy-trading',
      '/paper/ensure',
      '/ws',
      '/platform/status',
      '/price-alerts',
      '/price-alerts/abc/pause',
      '/price-alerts/drawing/anchors',
      // #2368: drawings and the alerts anchored on them on the same side
      '/preferences/chart-states',
    ]) {
      expect(`${p} ${tradeModeRouteClass(p)}`).toBe(`${p} mode`);
    }
  });

  test('account-agnostic data stays on live', () => {
    for (const p of [
      '/preferences',
      '/preferences/language',
      '/preferences/watchlist',
      '/market-data/keys',
      '/trade-playbooks',
      '/api-keys',
      '/oauth/grants',
      '/time',
      '/health',
    ]) {
      expect(`${p} ${tradeModeRouteClass(p)}`).toBe(`${p} shared`);
    }
  });

  // #2362: the list and mark-read follow the mode, the channel settings
  // stay on live
  test('split prefix: longest whole-segment key wins', () => {
    const cases: [string, string, 'mode' | 'shared'][] = [
      ['/notifications', '/notifications', 'mode'],
      ['/notifications?limit=20&cursor=x', '/notifications', 'mode'],
      ['/notifications/', '/notifications', 'mode'],
      ['//notifications', '/notifications', 'mode'],
      ['/notifications/read', '/notifications/read', 'mode'],
      ['/notifications/read?x=1', '/notifications/read', 'mode'],
      ['/notifications/preferences', '/notifications/preferences', 'shared'],
      [
        '/notifications/subscriptions',
        '/notifications/subscriptions',
        'shared',
      ],
      ['/notifications/telegram', '/notifications/telegram', 'shared'],
      [
        '/notifications/telegram/link-code',
        '/notifications/telegram',
        'shared',
      ],
      ['/notifications/telegram/42', '/notifications/telegram', 'shared'],
      ['/notifications/telegram/webhook', '/notifications/telegram', 'shared'],
      ['/notifications/test', '/notifications/test', 'shared'],
      // Whole segments here too: not the shared entry it starts like. The
      // parent's class is the answer only for paths nothing mounts (the
      // api's coverage test keeps it that way)
      ['/notifications/preferencesx', '/notifications', 'mode'],
      ['/notifications/readx', '/notifications', 'mode'],
    ];
    for (const [path, key, cls] of cases) {
      expect(
        `${path} ${tradeModeRouteKey(path)} ${tradeModeRouteClass(path)}`,
      ).toBe(`${path} ${key} ${cls}`);
    }
  });

  // #2368: chart state follows the mode, the rest of `/preferences` (the
  // routes apps/api mounts there) stays on live
  test('split prefix: /preferences', () => {
    const cases: [string, string, 'mode' | 'shared'][] = [
      ['/preferences', '/preferences', 'shared'],
      ['/preferences/', '/preferences', 'shared'],
      ['/preferences/chart-states', '/preferences/chart-states', 'mode'],
      [
        '/preferences/chart-states?keys=prefs:v1,layout:v1',
        '/preferences/chart-states',
        'mode',
      ],
      ['/preferences/language', '/preferences/language', 'shared'],
      ['/preferences/watchlist', '/preferences/watchlist', 'shared'],
      ['/preferences/watchlist/order', '/preferences/watchlist', 'shared'],
      ['/preferences/watchlist/move', '/preferences/watchlist', 'shared'],
      ['/preferences/watchlist/groups', '/preferences/watchlist', 'shared'],
      [
        '/preferences/watchlist/groups/order',
        '/preferences/watchlist',
        'shared',
      ],
      ['/preferences/watchlist/groups/g1', '/preferences/watchlist', 'shared'],
      // Whole segments: not the mode entry it starts like
      ['/preferences/chart-statesx', '/preferences', 'shared'],
    ];
    for (const [path, key, cls] of cases) {
      expect(
        `${path} ${tradeModeRouteKey(path)} ${tradeModeRouteClass(path)}`,
      ).toBe(`${path} ${key} ${cls}`);
    }
  });

  test('whole segments only: a prefix of a name is not that name', () => {
    expect(tradeModeRouteClass('/perpsx')).toBe('shared');
    expect(tradeModeRouteClass('/position')).toBe('shared');
  });

  test('unlisted reads as shared, Object keys included', () => {
    expect(tradeModeRouteClass('/no-such-route')).toBe('shared');
    expect(tradeModeRouteClass('/constructor')).toBe('shared');
    expect(tradeModeRouteClass('/__proto__')).toBe('shared');
  });

  test('unlisted resolves to no key', () => {
    expect(tradeModeRouteKey('/no-such-route/x')).toBeUndefined();
    expect(tradeModeRouteKey('/')).toBeUndefined();
    expect(tradeModeRouteKey('')).toBeUndefined();
  });

  test('every key is in canonical form, nested keys under a listed mount', () => {
    for (const key of TRADE_MODE_ROUTE_CLASSES.keys()) {
      // Leading slash, no empty / query segments: the lookup builds keys
      // that way, so any other spelling would never match
      expect(key).toMatch(/^(\/[^/?#]+)+$/);
      // The mount point of a split prefix is itself classified, so the
      // api's top-level coverage test still sees it
      expect(TRADE_MODE_ROUTE_CLASSES.has(apiRoutePrefix(key))).toBe(true);
    }
  });
});
