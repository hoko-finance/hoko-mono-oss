import { describe, expect, test } from 'bun:test';
import { hasBlockedPermissions, isIpRejection } from '@hoko/schemas';
import {
  ExchangeUnavailableError,
  InvalidOrderError,
  NetworkError,
} from '../../core/errors';
import type { PlaceOrderRequest } from '../../core/requests';
import {
  DeribitPrivateTradingClient,
  dec,
  deribitClientSignature,
  mapScopeToCheck,
} from './rest-private';

/**
 * Which host the request goes to. Returns undefined if unparsable — stray
 * in-flight requests may be relative paths (another module's stub isn't
 * installed right now), and throwing here would hide even "one request
 * leaked".
 */
function hostOf(input: unknown): string | undefined {
  try {
    return new URL(String(input)).hostname;
  } catch {
    return undefined;
  }
}

describe('mapScopeToCheck', () => {
  test('main-account key: account/trade read-write, no withdrawal', () => {
    const check = mapScopeToCheck(
      'connection mainaccount account:read_write trade:read_write wallet:read',
    );
    expect(check).toEqual({
      valid: true,
      permissions: { read: true, trade: true, withdraw: false },
      ipWhitelisted: 'unknown',
      accountKind: 'master',
      brokerAffiliation: 'unknown',
    });
  });

  test('wallet:read_write → withdraw=true (upper layer blocks binding)', () => {
    expect(
      mapScopeToCheck('account:read wallet:read_write').permissions.withdraw,
    ).toBe(true);
  });

  test('trade:read only reads orders and is not trade permission', () => {
    const check = mapScopeToCheck('account:read trade:read');
    expect(check.permissions).toEqual({
      read: true,
      trade: false,
      withdraw: false,
    });
  });

  test('no mainaccount → sub-account; ip: present → whitelist bound', () => {
    const check = mapScopeToCheck(
      'account:read trade:read_write ip:52.74.112.8',
    );
    expect(check.accountKind).toBe('sub');
    expect(check.ipWhitelisted).toBe(true);
  });

  test('account:none → not readable', () => {
    expect(
      mapScopeToCheck('trade:read_write wallet:none').permissions.read,
    ).toBe(false);
  });

  // Audit L9: same basis as Bitget — unknown scopes fail closed and block, not
  // silently ignored
  test('unknown scope → counted in unknownScopes and blocked (fail-closed, never silently allowed)', () => {
    const check = mapScopeToCheck(
      'account:read trade:read_write custody:read_write',
    );
    expect(check.unknownScopes).toEqual(['custody:read_write']);
    expect(hasBlockedPermissions(check)).toBe(true);
  });

  test('non-capability modifier tokens (connection/session/expires/ip/mainaccount/name) are all exempt, no false block', () => {
    const check = mapScopeToCheck(
      'connection mainaccount session:hoko expires:2592000 ip:52.74.112.8 ' +
        'name:testing_key account:read_write trade:read_write wallet:read ' +
        'block_trade:read block_rfq:read trading:read_write',
    );
    expect(check.unknownScopes).toBeUndefined();
    expect(hasBlockedPermissions(check)).toBe(false);
  });

  // Measured: Deribit attaches name:LABEL to keys given a name at creation;
  // without the exemption every such key reports withdraw_permission and
  // can't bind (with no visible cause on the user side). The name is an
  // arbitrary user-chosen string, but it only goes through the name: prefix
  // and takes no part in any permissions check — naming it wallet grants
  // nothing.
  test('name:LABEL (the key name) is not an unknown capability scope', () => {
    const check = mapScopeToCheck(
      'name:wallet account:read trade:read_write wallet:none',
    );
    expect(check.unknownScopes).toBeUndefined();
    expect(check.permissions.withdraw).toBe(false);
    expect(hasBlockedPermissions(check)).toBe(false);
  });
});

describe('DeribitPrivateTradingClient environment routing', () => {
  // scope lacks account:read* → verifyCredentials returns right after
  // validation, sending only one auth request
  const authOk = JSON.stringify({
    result: { access_token: 't', scope: 'trade:read_write' },
  });

  async function firstRequestUrl(credentials: {
    exchange: 'deribit';
    apiKey: string;
    apiSecret: string;
    simulated?: boolean;
  }): Promise<string> {
    const urls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      // Only collect deribit requests: the stub sits on globalThis, and while
      // installed, in-flight requests leaking from other modules would push
      // out urls[0] (see the comment on the "token 过期" (token expiry) block
      // further down this file)
      if (!hostOf(url)?.endsWith('deribit.com')) {
        return new Response('{}');
      }
      urls.push(String(url));
      return new Response(authOk);
    }) as typeof fetch;
    try {
      await new DeribitPrivateTradingClient(credentials).verifyCredentials();
    } finally {
      globalThis.fetch = origFetch;
    }
    return urls[0] ?? '';
  }

  test('defaults to live www.deribit.com', async () => {
    const url = await firstRequestUrl({
      exchange: 'deribit',
      apiKey: 'k',
      apiSecret: 's',
    });
    expect(url.startsWith('https://www.deribit.com/api/v2/public/auth')).toBe(
      true,
    );
  });

  test('simulated=true → Test environment test.deribit.com', async () => {
    const url = await firstRequestUrl({
      exchange: 'deribit',
      apiKey: 'k',
      apiSecret: 's',
      simulated: true,
    });
    expect(url.startsWith('https://test.deribit.com/api/v2/public/auth')).toBe(
      true,
    );
  });
});

/**
 * #676: exchanging a token must not send client_secret out. `call()` uses
 * GET with parameters in the query string, and the old client_credentials
 * put the secret in the URL — into access logs, and on network failure it
 * also hung on Bun fetch error's `path` and got printed wholesale to stdout.
 */
describe('Deribit auth does not send client_secret (#676)', () => {
  const SECRET = 'FAKE-SECRET-676-do-not-leak';

  test('signature algorithm matches the doc sample (both newlines kept even when data is empty)', () => {
    expect(
      deribitClientSignature('AMANDASECRECT', 1576074319000, '1iqt2wls', ''),
    ).toBe('56590594f97921b09b18f166befe0d1319b198bbcdad7ca73382de2f88fe9aa1');
  });

  test('public/auth uses client_signature, no secret in the URL, signature reproducible', async () => {
    const urls: URL[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (!hostOf(input)?.endsWith('deribit.com')) return new Response('{}');
      urls.push(new URL(String(input)));
      return new Response(
        JSON.stringify({
          result: { access_token: 't', scope: 'trade:read_write' },
        }),
      );
    }) as typeof fetch;
    try {
      await new DeribitPrivateTradingClient({
        exchange: 'deribit',
        apiKey: 'client-id-676',
        apiSecret: SECRET,
      }).verifyCredentials();
    } finally {
      globalThis.fetch = origFetch;
    }
    const auth = urls.find((u) => u.pathname.endsWith('/public/auth'));
    expect(auth).toBeDefined();
    const q = auth?.searchParams ?? new URLSearchParams();
    expect(auth?.href.includes(SECRET)).toBe(false);
    expect(q.has('client_secret')).toBe(false);
    expect(q.get('grant_type')).toBe('client_signature');
    expect(q.get('client_id')).toBe('client-id-676');
    expect(q.get('signature')).toBe(
      deribitClientSignature(
        SECRET,
        Number(q.get('timestamp')),
        q.get('nonce') ?? '',
        q.get('data') ?? '',
      ),
    );
  });

  test('a printed NetworkError from a network failure does not include the request URL', async () => {
    // Real fetch to a port that's guaranteed to refuse the connection: what's
    // being verified is exactly that the `path` field on Bun's native error
    // object isn't printed by Bun.inspect / console along the cause chain
    const err = await new DeribitPrivateTradingClient(
      { exchange: 'deribit', apiKey: 'client-id-676', apiSecret: SECRET },
      { endpoints: { rest: 'http://127.0.0.1:1' } },
    )
      .verifyCredentials()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(NetworkError);
    const printed = Bun.inspect(err);
    expect(printed.includes('127.0.0.1:1/api')).toBe(false);
    expect(printed.includes('signature=')).toBe(false);
    expect(printed.includes(SECRET)).toBe(false);
  });
});

describe('Deribit binding check: IP not whitelisted (#407)', () => {
  /**
   * 13009 is a shared code, and "IP not allowlisted" lives only in
   * data.reason. verifyCredentials used to keep only code/message, so the
   * upper layer could only report it as an invalid key — this pins that the
   * rejection reason is passed through.
   */
  async function verifyWith(error: unknown) {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      if (!hostOf(url)?.endsWith('deribit.com')) return new Response('{}');
      return new Response(JSON.stringify({ jsonrpc: '2.0', error }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      return await new DeribitPrivateTradingClient({
        exchange: 'deribit',
        apiKey: 'k',
        apiSecret: 's',
      }).verifyCredentials();
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  test('bad_ip surfaced via reason.detail and recognized as an IP rejection by the shared check', async () => {
    const check = await verifyWith({
      code: 13009,
      message: 'unauthorized',
      data: { reason: 'bad_ip' },
    });
    expect(check.valid).toBe(false);
    expect(check.reason).toEqual({
      code: '13009',
      message: 'unauthorized',
      detail: 'bad_ip',
    });
    expect(
      isIpRejection('deribit', check.reason?.code, check.reason?.detail),
    ).toBe(true);
  });

  test('13009 without a reason carries no detail and is not recognized as an IP rejection', async () => {
    const check = await verifyWith({ code: 13009, message: 'unauthorized' });
    expect(check.valid).toBe(false);
    expect(check.reason?.detail).toBeUndefined();
    expect(
      isIpRejection('deribit', check.reason?.code, check.reason?.detail),
    ).toBe(false);
  });
});

describe('dec', () => {
  test('JSON number → decimal string, no scientific notation, no trailing zeros', () => {
    expect(dec(0.1)).toBe('0.1');
    expect(dec(12.5)).toBe('12.5');
    expect(dec(1e-8)).toBe('0.00000001');
    expect(dec(0)).toBe('0');
    expect(dec(-0)).toBe('0');
    expect(dec(42)).toBe('42');
    expect(dec(-3.14)).toBe('-3.14');
  });
});

/**
 * Re-authentication after token expiry (2026-09-03).
 *
 * The token used to be "fetched once, used until the client closes", with
 * the premise written in a comment — "lifetime within a route is short".
 * Once the premise fails (a batch job running a dozen-plus minutes, a long
 * engine execution), after Deribit judges the token expired **every single
 * request** gets 13009, and the caller sees "auth failed", which gets
 * investigated as a broken key or missing permissions.
 *
 * The checks pin the **boundaries** of the retry: only one retry for a
 * cached token, no retry for invalid credentials, no loop.
 * Counting always looks at **auth count** (how many `public/auth` requests)
 * — the number of business calls varies by method (getFills decides one or
 * two rounds by window), and pinning on it would tie the check to an
 * unrelated implementation detail.
 */
describe('Deribit re-auth after token expiry', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  /**
   * Stub fetch: public/auth issues a new token; business calls succeed or
   * fail per `reply`.
   *
   * **Non-deribit requests are never counted.** The stub sits on
   * `globalThis.fetch`, and while installed, in-flight requests leaking from
   * other modules come in too and get counted as a business call — this
   * really happened on CI on 2026-09-20: after a test pinned the telemetry
   * config to enabled, a PostHog batch flush drifted into this window, and
   * `{auths:1,calls:1}` received `{auths:1,calls:2}`, looking as if the "no
   * retry" check had broken, when not a single extra request was made (see
   * the "switch: when not to report" block of
   * packages/telemetry/src/telemetry.test.ts).
   */
  function stub(reply: (n: number, token: string | null) => unknown) {
    let auths = 0;
    let calls = 0;
    const foreign: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (!hostOf(url)?.endsWith('deribit.com')) {
        foreign.push(String(url));
        return json({});
      }
      if (String(url).includes('public/auth')) {
        auths += 1;
        return json({
          result: { access_token: `tok${auths}`, scope: 'account:read' },
        });
      }
      calls += 1;
      const auth = new Headers(init?.headers).get('Authorization');
      return json(reply(calls, auth ? auth.replace('Bearer ', '') : null));
    }) as unknown as typeof fetch;
    const c = new DeribitPrivateTradingClient(
      {
        exchange: 'deribit' as const,
        apiKey: 'k',
        apiSecret: 's',
        simulated: true,
      },
      {},
    );
    return {
      c,
      stats: () => ({ auths, calls }),
      foreign,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('cached token judged expired → re-auth once and retry with the new token', async () => {
    const seen: (string | null)[] = [];
    const h = stub((n, token) => {
      seen.push(token);
      // Request 1 establishes the token cache; request 2 (using the cache) is
      // judged expired; request 3 is the retry
      return n === 2
        ? { error: { code: 13009, message: 'unauthorized' } }
        : { result: { summaries: [] } };
    });
    try {
      await h.c.getBalances();
      expect(h.stats().auths).toBe(1);
      // Second call: cached token rejected → re-authenticate → retry with the
      // new token succeeds
      await h.c.getBalances();
      expect(h.stats().auths).toBe(2);
      expect(seen).toEqual(['tok1', 'tok1', 'tok2']);
    } finally {
      h.restore();
    }
  });

  test('invalid credentials (13004) are not retried: a retry would only be rejected again and waste an auth call', async () => {
    const h = stub(() => ({ error: { code: 13004, message: 'invalid' } }));
    try {
      await expect(h.c.getBalances()).rejects.toThrow();
      // Authenticates only once; 13004 doesn't trigger a retry
      expect(h.stats().auths).toBe(1);
    } finally {
      h.restore();
    }
  });

  test('freshly obtained token rejected → no further retry (otherwise it loops)', async () => {
    const h = stub(() => ({ error: { code: 13009, message: 'unauthorized' } }));
    try {
      await expect(h.c.getBalances()).rejects.toThrow();
      // The first request uses the freshly fetched token, which isn't a
      // "cached token" → no retry
      expect(h.stats()).toEqual({ auths: 1, calls: 1 });
      // If an extra request leaked in from elsewhere, its URL is reported
      // right here
      expect(h.foreign).toEqual([]);
    } finally {
      h.restore();
    }
  });
});

describe('order rejected vs outcome unknown (only the place-order exit closes out unmapped codes)', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const INSTRUMENT = {
    result: {
      tick_size: 0.0005,
      tick_size_steps: [],
      min_trade_amount: 0.1,
    },
  };

  const REQ: PlaceOrderRequest = {
    ref: {
      exchange: 'deribit',
      marketType: 'option',
      symbol: 'BTC-08AUG25-100000-C',
    },
    clientOrderId: 'hk-1',
    side: 'buy',
    type: 'limit',
    price: '0.01',
    quantity: '0.1',
  };

  /**
   * Stub fetch: auth and public/get_instrument always succeed; private
   * business calls return `error`
   */
  function stub(error: { code: number; message: string }) {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('public/auth')) {
        return json({
          result: { access_token: 'tok', scope: 'trade:read_write' },
        });
      }
      if (u.includes('public/get_instrument')) return json(INSTRUMENT);
      return json({ error });
    }) as unknown as typeof fetch;
    const c = new DeribitPrivateTradingClient(
      {
        exchange: 'deribit' as const,
        apiKey: 'k',
        apiSecret: 's',
        simulated: true,
      },
      {},
    );
    return {
      c,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  async function caught(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    throw new Error('expected rejection');
  }

  test('placing an order hits an unmapped business code → InvalidOrderError(UNKNOWN), not ack_unknown', async () => {
    // 10003 order_overlap: a self-trade prevention rejection, a deterministic
    // business rejection not registered in the reason table
    const h = stub({ code: 10003, message: 'order_overlap' });
    try {
      const err = await caught(() => h.c.placeOrder(REQ));
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect(err).not.toBeInstanceOf(ExchangeUnavailableError);
      expect((err as InvalidOrderError).reason).toBe('UNKNOWN');
      expect((err as InvalidOrderError).raw?.code).toBe('10003');
    } finally {
      h.restore();
    }
  });

  test('the same code on a position query → still ExchangeUnavailable (an unknown query error is not "order rejected")', async () => {
    const h = stub({ code: 10003, message: 'order_overlap' });
    try {
      const err = await caught(() => h.c.getPositions('option'));
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(InvalidOrderError);
    } finally {
      h.restore();
    }
  });

  test('placing an order hits an "outcome uncertain" code (13888 timed_out) → stays ExchangeUnavailable', async () => {
    const h = stub({ code: 13888, message: 'timed_out' });
    try {
      const err = await caught(() => h.c.placeOrder(REQ));
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(InvalidOrderError);
    } finally {
      h.restore();
    }
  });
});

/**
 * Converging the per-currency fan-out, and the "only the last 24h of fills"
 * hole (2026-09-09).
 *
 * The checks are all pinned on **the requests sent** (method name + query),
 * because these three changes are about the requests themselves: fewer
 * requests, and the `historical` that defaults to recent data only when
 * omitted.
 */
describe('Deribit private query request shapes', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  /**
   * Stub fetch: records the URL of every business request; auth passes
   * automatically
   */
  function stub(result: (method: string, url: URL) => unknown) {
    const urls: URL[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('public/auth')) {
        return json({ result: { access_token: 't', scope: 'account:read' } });
      }
      urls.push(url);
      const method = url.pathname.replace('/api/v2/', '');
      const out = result(method, url);
      // If the return value carries error, send it as a business error
      // envelope as is; otherwise wrap it as result
      return json(
        out && typeof out === 'object' && 'error' in out
          ? out
          : { result: out },
      );
    }) as unknown as typeof fetch;
    const c = new DeribitPrivateTradingClient(
      {
        exchange: 'deribit' as const,
        apiKey: 'k',
        apiSecret: 's',
        simulated: true,
      },
      {},
    );
    const of = (m: string) => urls.filter((u) => u.pathname.endsWith(m));
    return {
      c,
      urls,
      of,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  /**
   * Audit 2026-09-09 H1: `get_order_state` only returns orders **closed
   * within 30 minutes** (the docs say it doesn't support the historical
   * flag). Throwing OrderGoneError directly on a miss would make the api
   * layer settle the row as "canceled" — while it may be a real fill
   * (triggered by downtime / rate limiting over 30 minutes). A miss must
   * check history first.
   */
  test('getOrder not found → first searches get_order_history_by_instrument (historical=true)', async () => {
    const filled = {
      order_id: 'ord-1',
      instrument_name: 'BTC-8AUG25-100000-C',
      label: 'hkabc123',
      direction: 'buy',
      price: 0.0234,
      amount: 0.2,
      filled_amount: 0.2,
      average_price: 0.0234,
      order_state: 'filled',
      order_type: 'limit',
      creation_timestamp: 1_754_000_000_000,
      last_update_timestamp: 1_754_000_100_000,
    };
    const h = stub((method) => {
      if (method === 'private/get_order_state') {
        return { error: { code: 10004, message: 'order_not_found' } };
      }
      if (method === 'private/get_order_history_by_instrument') {
        return [filled];
      }
      return [];
    });
    try {
      const order = await h.c.getOrder(
        {
          exchange: 'deribit',
          marketType: 'option',
          symbol: 'BTC-08AUG25-100000-C',
        },
        { orderId: 'ord-1' },
      );
      // The fill is read back faithfully instead of being settled as canceled
      expect(order.status).toBe('filled');
      expect(order.filledQuantity).toBe('0.2');
      const hist = h.of('private/get_order_history_by_instrument');
      expect(hist.length).toBe(1);
      expect(hist[0]?.searchParams.get('historical')).toBe('true');
      expect(hist[0]?.searchParams.get('include_old')).toBe('true');
      // include_unfilled and historical can't both be true (measured -32602 on
      // Test); with both this fallback would fail every time, and the failure
      // is swallowed — a dud
      expect(hist[0]?.searchParams.get('include_unfilled')).toBeNull();
      // Take the documented max: the target order being pushed off this page
      // would likewise be misjudged as no such order (#541)
      expect(hist[0]?.searchParams.get('count')).toBe('1000');
    } finally {
      h.restore();
    }
  });

  /**
   * #541: when the history request **fails**, it must not be folded into
   * OrderGoneError. Looked up by label (the only way for rows without a
   * local order id), orders older than 30 minutes **always** come back empty
   * (measured, filled ones included), so history is the only evidence; if
   * history wasn't answered, say "not answered" and let the caller keep it
   * live and try next round.
   */
  test.each([
    ['按单号', { orderId: 'ord-1' }],
    ['按 label', { clientOrderId: 'hkabc123' }],
  ] as const)(
    '%s: primary lookup not found + history lookup fails → throws the history error, not OrderGoneError',
    async (_how, id) => {
      const { OrderGoneError } = await import('../../core/errors');
      const h = stub((method) => {
        if (method === 'private/get_order_state') {
          return { error: { code: 10004, message: 'order_not_found' } };
        }
        if (method === 'private/get_order_state_by_label') return [];
        if (method === 'private/get_order_history_by_instrument') {
          return { error: { code: 13888, message: 'timed_out' } };
        }
        return [];
      });
      try {
        const err = await h.c
          .getOrder(
            {
              exchange: 'deribit',
              marketType: 'option',
              symbol: 'BTC-08AUG25-100000-C',
            },
            id,
          )
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(OrderGoneError);
        expect((err as { raw?: { code?: string } }).raw?.code).toBe('13888');
      } finally {
        h.restore();
      }
    },
  );

  test('by label: history lookup succeeds and genuinely finds nothing → OrderGoneError', async () => {
    const { OrderGoneError } = await import('../../core/errors');
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') return [];
      return [];
    });
    try {
      await expect(
        h.c.getOrder(
          {
            exchange: 'deribit',
            marketType: 'option',
            symbol: 'BTC-08AUG25-100000-C',
          },
          { clientOrderId: 'hkabc123' },
        ),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(h.of('private/get_order_history_by_instrument').length).toBe(1);
    } finally {
      h.restore();
    }
  });

  /**
   * Logic Audit L14 (#223): by_label returns rows across contracts by
   * (currency, label). When nothing on this contract matches, rows[0] must
   * not be taken — it's an order on another contract.
   */
  const otherLeg = {
    order_id: 'ord-other',
    instrument_name: 'BTC-8AUG25-90000-P',
    label: 'hkabc123',
    direction: 'sell',
    price: 0.05,
    amount: 1,
    filled_amount: 1,
    average_price: 0.05,
    order_state: 'filled',
    order_type: 'limit',
    creation_timestamp: 1,
    last_update_timestamp: 1,
  };
  const ownLeg = {
    ...otherLeg,
    order_id: 'ord-own',
    instrument_name: 'BTC-8AUG25-100000-C',
    direction: 'buy',
    filled_amount: 0,
    order_state: 'open',
  };
  const labelRef = {
    exchange: 'deribit',
    marketType: 'option',
    symbol: 'BTC-08AUG25-100000-C',
  } as const;

  test('by label: the same label only on another instrument → no wrong order picked; OrderGone after searching history', async () => {
    const { OrderGoneError } = await import('../../core/errors');
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') return [otherLeg];
      return [];
    });
    try {
      await expect(
        h.c.getOrder(labelRef, { clientOrderId: 'hkabc123' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(h.of('private/get_order_history_by_instrument').length).toBe(1);
    } finally {
      h.restore();
    }
  });

  test('by label: with the same label on several instruments, picks the row of this instrument (regardless of order)', async () => {
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') {
        return [otherLeg, ownLeg];
      }
      return [];
    });
    try {
      const order = await h.c.getOrder(labelRef, { clientOrderId: 'hkabc123' });
      expect(order.orderId).toBe('ord-own');
      expect(order.status).toBe('open');
    } finally {
      h.restore();
    }
  });

  test('amendOrder without order id: label only matches another instrument → no private/edit sent', async () => {
    const { OrderGoneError } = await import('../../core/errors');
    const h = stub((method) => {
      if (method === 'public/get_instrument') {
        return { tick_size: 0.0001, min_trade_amount: 0.1, is_active: true };
      }
      if (method === 'private/get_order_state_by_label') return [otherLeg];
      return [];
    });
    try {
      await expect(
        h.c.amendOrder({
          ref: labelRef,
          clientOrderId: 'hkabc123',
          newPrice: '0.03',
        }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(h.of('private/edit').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  /**
   * #667: cancel without an order id no longer goes through cancel_by_label
   * (which cancels every resting order by currency+label, regardless of
   * contract); it now looks up this contract's order_id and then calls
   * private/cancel.
   */
  test('cancelOrder without order id: same label on several instruments → cancels only by the order id of this instrument', async () => {
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') {
        return [otherLeg, ownLeg];
      }
      if (method === 'private/cancel') return ownLeg;
      return [];
    });
    try {
      await h.c.cancelOrder(labelRef, { clientOrderId: 'hkabc123' });
      const cancels = h.of('private/cancel');
      expect(cancels.length).toBe(1);
      expect(cancels[0]?.searchParams.get('order_id')).toBe('ord-own');
      expect(h.of('private/cancel_by_label').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  test('cancelOrder without order id: label only matches another instrument → OrderGone, no cancel sent', async () => {
    const { OrderGoneError } = await import('../../core/errors');
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') return [otherLeg];
      return [];
    });
    try {
      await expect(
        h.c.cancelOrder(labelRef, { clientOrderId: 'hkabc123' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(h.of('private/cancel').length).toBe(0);
      expect(h.of('private/cancel_by_label').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  test.each(['filled', 'cancelled', 'rejected'])(
    'cancelOrder without order id: the order on this instrument is already %s → OrderGone, no cancel sent',
    async (state) => {
      const { OrderGoneError } = await import('../../core/errors');
      const h = stub((method) => {
        if (method === 'private/get_order_state_by_label') {
          return [{ ...ownLeg, order_state: state }];
        }
        return [];
      });
      try {
        await expect(
          h.c.cancelOrder(labelRef, { clientOrderId: 'hkabc123' }),
        ).rejects.toBeInstanceOf(OrderGoneError);
        expect(h.of('private/cancel').length).toBe(0);
      } finally {
        h.restore();
      }
    },
  );

  test('cancelOrder without order id: non-terminal (untriggered) is still canceled, the exchange decides', async () => {
    const h = stub((method) => {
      if (method === 'private/get_order_state_by_label') {
        return [{ ...ownLeg, order_state: 'untriggered' }];
      }
      if (method === 'private/cancel') return ownLeg;
      return [];
    });
    try {
      await h.c.cancelOrder(labelRef, { clientOrderId: 'hkabc123' });
      expect(h.of('private/cancel')[0]?.searchParams.get('order_id')).toBe(
        'ord-own',
      );
    } finally {
      h.restore();
    }
  });

  test('throws OrderGoneError only when history also finds nothing', async () => {
    const { OrderGoneError } = await import('../../core/errors');
    const h = stub((method) => {
      if (method === 'private/get_order_state') {
        return { error: { code: 10004, message: 'order_not_found' } };
      }
      return [];
    });
    try {
      await expect(
        h.c.getOrder(
          {
            exchange: 'deribit',
            marketType: 'option',
            symbol: 'BTC-08AUG25-100000-C',
          },
          { orderId: 'ord-1' },
        ),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(h.of('private/get_order_history_by_instrument').length).toBe(1);
    } finally {
      h.restore();
    }
  });

  /**
   * Regression lock (measured on Test 2026-09-09): omitting `reduce_only` in
   * `private/edit` does **not** reset it to false (open → place a
   * reduce_only=true close order → send only {order_id, amount, price} →
   * reads back still true). So amending only the quantity shouldn't make an
   * extra read-back to send it back — this test locks in "don't add that
   * read-back again".
   */
  test('amendOrder changing only quantity does not read back the original order (omitted means kept; observed)', async () => {
    const open = {
      order_id: 'ord-1',
      instrument_name: 'BTC-8AUG25-100000-C',
      direction: 'sell',
      price: 0.0234,
      amount: 0.2,
      order_state: 'open',
      order_type: 'limit',
      reduce_only: true,
      creation_timestamp: 1,
      last_update_timestamp: 1,
    };
    const h = stub((method) => {
      if (method === 'public/get_instrument') {
        return { tick_size: 0.0001, min_trade_amount: 0.1, is_active: true };
      }
      if (method === 'private/get_order_state') return open;
      if (method === 'private/edit') return { order: open };
      return [];
    });
    try {
      await h.c.amendOrder({
        ref: {
          exchange: 'deribit',
          marketType: 'option',
          symbol: 'BTC-08AUG25-100000-C',
        },
        orderId: 'ord-1',
        newQuantity: '0.3',
      });
      expect(h.of('private/get_order_state').length).toBe(0);
      const edit = h.of('private/edit')[0];
      expect(edit?.searchParams.get('amount')).toBe('0.3');
      expect(edit?.searchParams.get('reduce_only')).toBeNull();
    } finally {
      h.restore();
    }
  });

  /**
   * Audit 2026-09-09 M-D5: expired contracts on Deribit are
   * `state=archivized`, and `public/get_instrument` still returns full data;
   * without checking is_active/state the rejection lands on the place
   * request as a `-32602` that normalizes to nothing but UNKNOWN.
   */
  test('expired instruments (is_active=false) are stopped in instMeta as INSTRUMENT_SUSPENDED', async () => {
    // Use a contract name not seen elsewhere: instMeta is a module-level
    // cache, and the same name would hit the previous test's entry
    const h = stub((method) => {
      if (method === 'public/get_instrument') {
        return {
          tick_size: 0.0001,
          min_trade_amount: 0.1,
          is_active: false,
          state: 'archivized',
        };
      }
      return [];
    });
    try {
      await expect(
        h.c.placeOrder({
          ref: {
            exchange: 'deribit',
            marketType: 'option',
            symbol: 'BTC-09AUG25-123000-P',
          },
          side: 'buy',
          type: 'limit',
          quantity: '0.2',
          price: '0.0234',
          clientOrderId: 'hkabc123',
        }),
      ).rejects.toMatchObject({ reason: 'INSTRUMENT_SUSPENDED' });
      // Not a single place request should go out
      expect(h.of('private/buy').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  /**
   * Transient failures must not fold into "no such instrument": that's a
   * deterministic 422, and callers stop retrying on it
   */
  test('get_instrument transient failure (11094) → ExchangeUnavailable as is, not INSTRUMENT_NOT_FOUND', async () => {
    const h = stub((method) => {
      if (method === 'public/get_instrument') {
        return { error: { code: 11094, message: 'internal_server_error' } };
      }
      return [];
    });
    try {
      const err = await h.c
        .placeOrder({
          ref: {
            exchange: 'deribit',
            marketType: 'option',
            symbol: 'BTC-11AUG25-322000-C',
          },
          side: 'buy',
          type: 'limit',
          quantity: '0.2',
          price: '0.0234',
          clientOrderId: 'hkabc125',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(h.of('private/buy').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  /**
   * No such instrument (name doesn't exist / not in the Test environment) ≠
   * trading suspended: #221
   */
  test('get_instrument business failure (no such instrument) → INSTRUMENT_NOT_FOUND', async () => {
    const h = stub((method) => {
      if (method === 'public/get_instrument') {
        return { error: { code: 13020, message: 'not_found' } };
      }
      return [];
    });
    try {
      await expect(
        h.c.placeOrder({
          ref: {
            exchange: 'deribit',
            marketType: 'option',
            symbol: 'BTC-10AUG25-321000-C',
          },
          side: 'buy',
          type: 'limit',
          quantity: '0.2',
          price: '0.0234',
          clientOrderId: 'hkabc124',
        }),
      ).rejects.toMatchObject({ reason: 'INSTRUMENT_NOT_FOUND' });
      expect(h.of('private/buy').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  test('getPositions fetches all margin types in one call (currency=any), no longer fanning out three per currency', async () => {
    const h = stub(() => []);
    try {
      await h.c.getPositions('option');
      const calls = h.of('private/get_positions');
      expect(calls.length).toBe(1);
      expect(calls[0]?.searchParams.get('currency')).toBe('any');
      expect(calls[0]?.searchParams.get('kind')).toBe('option');
    } finally {
      h.restore();
    }
  });

  test('getPositions converts to contracts by contract_size, lets SOL/XRP through and filters out unlisted AVAX (#753)', async () => {
    const pos = (instrument_name: string, size: number) => ({
      instrument_name,
      kind: 'option',
      direction: size > 0 ? 'buy' : 'sell',
      size,
      average_price: 1,
      mark_price: 1,
      floating_profit_loss: 0,
    });
    const sizes: Record<string, number> = {
      'SOL_USDC-30SEP26-102-C': 10,
      'XRP_USDC-30SEP26-1d3-P': 1000,
      'AVAX_USDC-30SEP26-9d2-C': 100,
    };
    const h = stub((method, url) => {
      if (method === 'private/get_positions') {
        return [
          pos('SOL_USDC-30SEP26-102-C', 30),
          pos('XRP_USDC-30SEP26-1d3-P', -2000),
          pos('AVAX_USDC-30SEP26-9d2-C', 100),
        ];
      }
      if (method === 'public/get_contract_size') {
        const name = url.searchParams.get('instrument_name') ?? '';
        return { contract_size: sizes[name] };
      }
      return [];
    });
    try {
      const ps = await h.c.getPositions('option');
      expect(ps.map((p) => [p.ref.symbol, p.quantity, p.contracts])).toEqual([
        ['SOL_USDC-30SEP26-102-C', '30', '3'],
        ['XRP_USDC-30SEP26-1.3-P', '2000', '2'],
      ]);
      // The second call uses the module-level cache, no per-contract
      // multiplier lookups
      const before = h.of('public/get_contract_size').length;
      await h.c.getPositions('option');
      expect(h.of('public/get_contract_size').length).toBe(before);
    } finally {
      h.restore();
    }
  });

  test('a failed contract_size lookup only leaves that row without contracts, not the whole position list', async () => {
    const h = stub((method) => {
      if (method === 'private/get_positions') {
        return [
          {
            instrument_name: 'HYPE_USDC-30SEP26-74-C',
            kind: 'option',
            direction: 'buy',
            size: 20,
          },
        ];
      }
      if (method === 'public/get_contract_size') {
        return { error: { code: 11094, message: 'internal_server_error' } };
      }
      return [];
    });
    try {
      const [p] = await h.c.getPositions('option');
      expect(p?.quantity).toBe('20');
      expect(p?.contracts).toBeUndefined();
    } finally {
      h.restore();
    }
  });

  test('cold-cache contract_size lookups go out in batches: ≤ 4 in flight at once, not one per position in parallel', async () => {
    const names = Array.from(
      { length: 11 },
      (_, i) => `SOL_USDC-30SEP26-${200 + i}-C`,
    );
    let inFlight = 0;
    let peak = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('public/auth')) {
        return json({ result: { access_token: 't', scope: 'account:read' } });
      }
      if (url.pathname.endsWith('private/get_positions')) {
        return json({
          result: names.map((instrument_name) => ({
            instrument_name,
            kind: 'option',
            direction: 'buy',
            size: 20,
          })),
        });
      }
      if (url.pathname.endsWith('public/get_contract_size')) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // Keep the request genuinely in flight for a moment, otherwise serial
        // execution couldn't reveal concurrency
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return json({ result: { contract_size: 10 } });
      }
      return json({ result: [] });
    }) as unknown as typeof fetch;
    const c = new DeribitPrivateTradingClient(
      {
        exchange: 'deribit' as const,
        apiKey: 'k',
        apiSecret: 's',
        simulated: true,
      },
      {},
    );
    try {
      const ps = await c.getPositions('option');
      expect(ps).toHaveLength(11);
      expect(ps.every((p) => p.contracts === '2')).toBe(true);
      expect(peak).toBeLessThanOrEqual(4);
      expect(peak).toBeGreaterThan(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test('instruments already looked up via get_instrument before placing an order skip a separate contract_size lookup when fetching positions', async () => {
    const name = 'XRP_USDC-30SEP26-1d3-C';
    const h = stub((method, url) => {
      if (method === 'public/get_instrument') {
        return {
          tick_size: 0.0001,
          tick_size_steps: [],
          min_trade_amount: 1000,
          contract_size: 1000,
          is_active: true,
          state: 'open',
        };
      }
      if (method === 'private/buy') {
        return {
          order: {
            order_id: 'o1',
            instrument_name: url.searchParams.get('instrument_name'),
            direction: 'buy',
            amount: 1000,
            filled_amount: 0,
            price: 0.01,
            order_state: 'open',
            order_type: 'limit',
            creation_timestamp: 1,
            last_update_timestamp: 1,
          },
          trades: [],
        };
      }
      if (method === 'private/get_positions') {
        return [
          {
            instrument_name: name,
            kind: 'option',
            direction: 'buy',
            size: 3000,
          },
        ];
      }
      if (method === 'public/get_contract_size') {
        throw new Error('should have been served from instMeta seed');
      }
      return [];
    });
    try {
      await h.c.placeOrder({
        ref: {
          exchange: 'deribit',
          marketType: 'option',
          symbol: 'XRP_USDC-30SEP26-1.3-C',
        },
        side: 'buy',
        type: 'limit',
        quantity: '1000',
        price: '0.01',
        timeInForce: 'gtc',
        clientOrderId: 'cid-seed',
      });
      const [p] = await h.c.getPositions('option');
      expect(p?.contracts).toBe('3');
      expect(h.of('public/get_contract_size')).toHaveLength(0);
    } finally {
      h.restore();
    }
  });

  test('getOpenOrders uses the cross-currency get_open_orders, not the by_currency variant', async () => {
    const h = stub(() => []);
    try {
      await h.c.getOpenOrders('option');
      expect(h.of('private/get_open_orders').length).toBe(1);
      // Not a single by_currency variant request (otherwise it's back to the
      // three-request fan-out)
      expect(h.of('private/get_open_orders_by_currency').length).toBe(0);
    } finally {
      h.restore();
    }
  });

  /**
   * Without `historical`, upstream returns only the **last 24h** of fills,
   * while has_more is still false — the loop judges "done" and exits
   * normally, and ledger backfill silently loses data whenever it crosses a
   * day.
   */
  test('getFills always passes historical explicitly; both rounds page when since crosses the recent window', async () => {
    const h = stub(() => ({ trades: [], has_more: false }));
    try {
      await h.c.getFills({ since: Date.now() - 30 * 24 * 60 * 60_000 });
      const calls = h.of('private/get_user_trades_by_currency_and_time');
      const flags = calls.map((u) => u.searchParams.get('historical'));
      // Three currencies × two rounds (recent + archive)
      expect(calls.length).toBe(6);
      expect(flags.filter((f) => f === 'false').length).toBe(3);
      expect(flags.filter((f) => f === 'true').length).toBe(3);
    } finally {
      h.restore();
    }
  });

  test('when getFills since falls within the recent window only the recent round pages; no extra call for it', async () => {
    const h = stub(() => ({ trades: [], has_more: false }));
    try {
      await h.c.getFills({ since: Date.now() - 60_000 });
      const calls = h.of('private/get_user_trades_by_currency_and_time');
      expect(calls.length).toBe(3); // only three currencies, no archive round
      expect(
        calls.every((u) => u.searchParams.get('historical') === 'false'),
      ).toBe(true);
    } finally {
      h.restore();
    }
  });

  /**
   * Only BTC/ETH have the `<ccy>_usd` index; everything else is
   * `<ccy>_usdc`. This used to always build `_usd`, so USDC balances (the
   * settlement currency of USD-margined options) could never be converted to
   * USD.
   */
  test('USD conversion picks the right index per currency: BTC uses _usd, SOL uses _usdc, USDC is 1 with no request', async () => {
    const h = stub((method) =>
      method === 'private/get_account_summaries'
        ? {
            id: 1,
            summaries: [
              { currency: 'BTC', equity: 2, available_funds: 2 },
              { currency: 'SOL', equity: 10, available_funds: 10 },
              { currency: 'USDC', equity: 50, available_funds: 50 },
            ],
          }
        : { index_price: 100 },
    );
    try {
      const balances = await h.c.getBalances();
      const names = h
        .of('public/get_index_price')
        .map((u) => u.searchParams.get('index_name'))
        .sort();
      expect(names).toEqual(['btc_usd', 'sol_usdc']);
      const usd = Object.fromEntries(
        balances.map((b) => [b.currency, b.usdValue]),
      );
      expect(usd.BTC).toBe('200.00');
      expect(usd.SOL).toBe('1000.00');
      // Stablecoins count as 1, no detour through an index
      expect(usd.USDC).toBe('50.00');
    } finally {
      h.restore();
    }
  });

  test('currencies without an index (not in the enum) → usdValue omitted, no 0 filled in', async () => {
    // ETHW has no entry at all in the index_name enum; upstream returns a
    // business error
    const h = stub((method) =>
      method === 'private/get_account_summaries'
        ? {
            id: 1,
            summaries: [{ currency: 'ETHW', equity: 5, available_funds: 5 }],
          }
        : { error: { code: 11029, message: 'invalid_arguments' } },
    );
    try {
      const [balance] = await h.c.getBalances();
      expect(balance?.currency).toBe('ETHW');
      expect(balance?.usdValue).toBeUndefined();
      // Not being convertible is a normal result and mustn't take down the
      // whole getBalances
      expect(balance?.total).toBe('5');
    } finally {
      h.restore();
    }
  });
});

/**
 * The two paging boundaries of getFills (2026-09-09).
 *
 * `end_timestamp` is pulled in as a closed interval, so consecutive pages
 * necessarily overlap by a few rows; the infinite-loop guard must be "did
 * the window narrow", not "did this page bring a new trade_id" — `seen` is
 * shared across the recent and archive rounds, and the archive round's first
 * page may well be entirely rows the recent round already collected;
 * exiting on that would swallow the whole archive round, which is exactly
 * the hole being fixed here.
 */
describe('Deribit getFills pagination boundaries', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const trade = (id: string, ts: number) => ({
    trade_id: id,
    order_id: 'o1',
    instrument_name: 'BTC-26DEC25-100000-C',
    direction: 'buy' as const,
    amount: 0.1,
    price: 0.01,
    fee: 0.00003,
    fee_currency: 'BTC',
    liquidity: 'T',
    timestamp: ts,
  });

  function stub(pages: (url: URL) => unknown) {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('public/auth')) {
        return json({ result: { access_token: 't', scope: 'trade:read' } });
      }
      return json({ result: pages(url) });
    }) as unknown as typeof fetch;
    const c = new DeribitPrivateTradingClient(
      {
        exchange: 'deribit' as const,
        apiKey: 'k',
        apiSecret: 's',
        simulated: true,
      },
      {},
    );
    return {
      c,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('archive round whose first page is all records already seen in the recent round → keeps paging, does not stop early', async () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60_000;
    const h = stub((url) => {
      if (!url.pathname.endsWith('get_user_trades_by_currency_and_time'))
        return [];
      if (url.searchParams.get('currency') !== 'BTC')
        return { trades: [], has_more: false };
      const historical = url.searchParams.get('historical') === 'true';
      const endTs = Number(url.searchParams.get('end_timestamp'));
      if (!historical) return { trades: [trade('dup', old)], has_more: false };
      // The archive round's first page has only the duplicate (older, so the
      // window can narrow); the second page is the real old data
      return endTs > old
        ? { trades: [trade('dup', old)], has_more: true }
        : { trades: [trade('archived', old - 1000)], has_more: false };
    });
    try {
      const fills = await h.c.getFills({ since: old - 60_000 });
      // Key point: archived must be fetched. If the guard were "stop when the
      // page brings no new trade_id", the archive round's first page is all
      // dup, it would break right there, and archived would never be fetched
      expect(fills.map((f) => f.fillId).sort()).toEqual(['archived', 'dup']);
    } finally {
      h.restore();
    }
  });

  test('a whole page within one millisecond (window cannot shrink) → stops, no infinite loop', async () => {
    const now = Date.now();
    let calls = 0;
    const h = stub((url) => {
      if (!url.pathname.endsWith('get_user_trades_by_currency_and_time'))
        return [];
      calls += 1;
      // Always returns the same batch at the same millisecond, always claiming
      // there's older data
      return { trades: [trade(`t${calls}`, now - 1000)], has_more: true };
    });
    try {
      await h.c.getFills({ since: now - 60_000 });
      // Three currencies × at most two pages (stops once the second page's
      // window can't shrink), far below the MAX_PAGES=10 backstop
      expect(calls).toBeLessThanOrEqual(6);
    } finally {
      h.restore();
    }
  });
});
