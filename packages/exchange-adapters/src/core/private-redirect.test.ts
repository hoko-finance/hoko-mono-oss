import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getAdapter } from './registry';
import type { PlaceConditionalOrderRequest } from './requests';
import '../index';

/**
 * Private requests carrying signature headers don't follow redirects
 * (Issue #677).
 *
 * With the default `redirect: 'follow'`, Bun (tested on 1.4.2) strips only
 * `Authorization` when following a cross-origin 3xx, and sends OKX's
 * `OK-ACCESS-*` and Bitget's `ACCESS-*` to the new host unchanged — apiKey
 * and passphrase in plaintext plus a replayable signature; a POST is also
 * turned into a GET by the 302 and resent.
 *
 * Peers: origin answers pre-reads normally, and the request under test gets
 * a 302 pointing at a target on another port; the criterion is **the target
 * receives not a single request**, and the caller gets a failure. A
 * source-text check additionally ensures every fetch with signature headers
 * in this package carries `redirect: 'error'` — it guards the exits that
 * can't be tested (the attached TP/SL state query). The hosted-only exits
 * moved into src/cloud/ (#897), and the same check has its own copy there.
 */

const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
});

function redirectPair(gets: Record<string, unknown>, redirectGets: boolean) {
  const leaked: string[] = [];
  const seen: string[] = [];
  const target = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const key =
        req.headers.get('ok-access-key') ?? req.headers.get('access-key');
      leaked.push(`${req.method} ${new URL(req.url).pathname} key=${key}`);
      return Response.json({ code: '0', msg: '', data: [] });
    },
  });
  // localhost rather than 127.0.0.1: a cross-origin (different host)
  // redirect is the case where Bun strips Authorization yet still forwards
  // custom headers
  const to = `http://localhost:${target.port}/elsewhere`;
  const origin = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push(`${req.method} ${path}`);
      if (req.method === 'GET' && !redirectGets && gets[path]) {
        return Response.json(gets[path]);
      }
      return new Response(null, { status: 302, headers: { location: to } });
    },
  });
  servers.push(target, origin);
  return { base: `http://127.0.0.1:${origin.port}`, leaked, seen };
}

const OKX_GET: Record<string, unknown> = {
  '/api/v5/public/instruments': {
    code: '0',
    msg: '',
    data: [
      {
        instId: 'BTC-USDT-SWAP',
        ctVal: '0.01',
        ctMult: '1',
        ctType: 'linear',
        lotSz: '0.01',
        minSz: '0.01',
        tickSz: '0.1',
      },
    ],
  },
  '/api/v5/account/config': {
    code: '0',
    msg: '',
    data: [
      {
        uid: '1',
        mainUid: '1',
        perm: 'read_only,trade',
        ip: '',
        acctLv: '2',
        // Hedge mode: under OKX net mode a reduce-only plan order is rejected
        // before it leaves (#718, 51205); these tests exercise the write
        // exit's transport behavior, so the request must actually go out
        posMode: 'long_short_mode',
      },
    ],
  },
};
const BITGET_GET: Record<string, unknown> = {
  '/api/v3/market/instruments': {
    code: '00000',
    msg: 'success',
    data: [
      {
        symbol: 'BTCUSDT',
        pricePrecision: '1',
        quantityPrecision: '4',
        minOrderQty: '0.0001',
        maxOrderQty: '1000',
        maxMarketOrderQty: '1000',
        minOrderAmount: '5',
      },
    ],
  },
  '/api/v3/account/settings': {
    code: '00000',
    msg: 'success',
    data: { accountMode: 'unified', holdMode: 'one_way_mode' },
  },
};

let seq = 0;
const client = (exchange: 'okx' | 'bitget', base: string) => {
  seq += 1;
  return getAdapter(exchange).createPrivateClient(
    {
      exchange,
      // A fresh key per test: the adapter's account-mode cache is bucketed by
      // apiKey, so tests don't bleed into each other
      apiKey: `k677-${exchange}-${seq}-${Date.now()}`,
      apiSecret: 's',
      passphrase: 'p',
      simulated: true,
    },
    { endpoints: { rest: base } },
  );
};

const planReq = (exchange: 'okx' | 'bitget'): PlaceConditionalOrderRequest => ({
  ref: { exchange, marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'sell',
  quantity: '0.01',
  trigger: { source: 'mark', price: '90000', direction: 'fallsTo' },
  execution: { type: 'market' },
  marginMode: 'cross',
  reduceOnly: true,
  clientOrderId: `hk677t${seq}`,
});

describe('private requests do not follow redirects (#677)', () => {
  for (const [exchange, gets] of [
    ['okx', OKX_GET],
    ['bitget', BITGET_GET],
  ] as const) {
    test(`${exchange} read (GET) gets 302: the call fails and the redirect target receives no request`, async () => {
      const peer = redirectPair(gets, true);
      await expect(client(exchange, peer.base).getBalances()).rejects.toThrow();
      expect(peer.seen.length).toBeGreaterThan(0);
      expect(peer.leaked).toEqual([]);
    });

    test(`${exchange} write (POST) gets 302: the call fails and the redirect target receives no request`, async () => {
      const peer = redirectPair(gets, false);
      await expect(
        client(exchange, peer.base).placeConditionalOrder(planReq(exchange)),
      ).rejects.toThrow();
      // It really reached the write call (otherwise this test proves nothing)
      expect(peer.seen.some((s) => s.startsWith('POST '))).toBe(true);
      expect(peer.leaked).toEqual([]);
    });
  }

  test('source check: every fetch in OKX / Bitget private REST carries redirect: error', () => {
    for (const [file, min] of [
      // The hosted-only call moved into cloud/ with #897, so 4 drops to 3 here
      ['../adapters/okx/rest-private.ts', 3],
      ['../adapters/bitget/rest-private.ts', 2],
    ] as const) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      // Each segment = one `fetch(` up to its catch (the call's argument
      // block)
      const calls = src
        .split(/\bawait fetch\(/)
        .slice(1)
        .map((s) => s.slice(0, s.indexOf('} catch (')));
      expect(calls.length).toBeGreaterThanOrEqual(min);
      for (const call of calls) expect(call).toContain("redirect: 'error'");
    }
  });
});
