import { describe, expect, test } from 'bun:test';

/**
 * Three invariants of the private push wiring (Issue #353), lockable only on
 * source text:
 * 1. The panel's condition for subscribing to pushes is **the same** as for
 *    the 3s fast tier (staying on the positions tab) — two separately written
 *    conditions drift sooner or later, subscribing to pushes on one side while
 *    not polling on the other;
 * 2. The frontend only knows the `acct:me:*` aliases, and the hub translates
 *    them (under the dev fallback the frontend has no DID); the positions
 *    channel is subscribed per selected account as
 *    `acct:me:positions:{accountId}` (#837);
 * 3. An arriving push only invalidates `perp-positions`; frames are never
 *    stored as data.
 */
const read = (p: string) =>
  Bun.file(new URL(`../${p}`, import.meta.url)).text();

describe('position private push wiring', () => {
  test('panel: subscribing to push uses the same condition as the fast tier', async () => {
    const panel = await read(
      'apps/web/src/components/perp-positions-panel.tsx',
    );
    expect(panel).toContain("positionsFast: tab === 'positions'");
    expect(panel).toContain("useAccountPositionsStream(tab === 'positions')");
  });

  test('hook: alias channel + only invalidates queries', async () => {
    const hook = await read('apps/web/src/hooks/use-account-stream.ts');
    expect(hook).toContain("'acct:me:positions:'");
    // Subscribed per selected account (#837), no longer the old per-user
    // channel (which would make engine open every account)
    expect(hook).not.toContain("'acct:me:positions'");
    // …the perps page's venue, or the one a 「行情」 window names (#2519)
    expect(hook).toContain('const perpsExchange = usePerpExchange();');
    expect(hook).toContain('useTradeAccountId(exchange ?? perpsExchange)');
    expect(hook).toContain("queryKey: ['perp-positions']");
  });

  test('WS client: acct frames are dispatched and returned before entering the merge buffer', async () => {
    const ws = await read('apps/web/src/hooks/use-market-ws.ts');
    const dispatch = ws.slice(ws.indexOf('private dispatch('));
    const acct = dispatch.indexOf("channel.startsWith('acct:')");
    const buffer = dispatch.indexOf('pendingTickers.set');
    expect(acct).toBeGreaterThan(-1);
    expect(buffer).toBeGreaterThan(-1);
    // The acct branch comes first and returns in its body (never falling into
    // the env check and buffering below)
    expect(acct).toBeLessThan(buffer);
    expect(dispatch.slice(acct, buffer)).toMatch(/return;/);
  });

  test('hub: translates the me alias on subscribe and back on fanout; acct:* subscriptions register demand keys', async () => {
    const hub = await read('apps/api/src/ws/hub.ts');
    expect(hub).toContain('resolveAlias(msg.channel, conn.userId)');
    // Subscribed via subscribeWithRetry (#1099: even if Redis is unreachable
    // at startup, it must subscribe once Redis recovers)
    expect(hub).toContain("kind: 'psubscribe'");
    expect(hub).toContain("channels: ['md:*', 'acct:*']");
    expect(hub).toContain("'acct:demand:positions:'");
    // Fanned-out frames use the alias as the channel name
    expect(hub).toMatch(/channel\.startsWith\('acct:'\) \? aliasOf\(channel\)/);
  });

  test('engine and api use the same internal channel name', async () => {
    const engine = await read('apps/engine/src/account-stream/manager.ts');
    const api = await read('apps/api/src/lib/perp-positions-stream.ts');
    const name = /POSITIONS_CHANGED_CHANNEL = '([^']+)'/;
    expect(name.exec(engine)?.[1]).toBeDefined();
    expect(name.exec(api)?.[1]).toBe(name.exec(engine)?.[1]);
    // engine and the hub must also agree on the demand key prefix
    const hub = await read('apps/api/src/ws/hub.ts');
    const prefix = /DEMAND_KEY_PREFIX = '([^']+)'/.exec(engine)?.[1];
    expect(prefix).toBeDefined();
    expect(hub).toContain(`'${prefix}'`);
    // The per-account demand key prefix (#837) must agree on both sides too
    const acctPrefix = /ACCOUNT_DEMAND_KEY_PREFIX = '([^']+)'/.exec(
      engine,
    )?.[1];
    expect(acctPrefix).toBe('acct:demand:positions-acct:');
    expect(hub).toContain(`'${acctPrefix}'`);
  });
});
