import { describe, expect, test } from 'bun:test';
import { optionChain } from '@hoko/schemas';
import { bsGreeks, DeribitPublicMarketClient, optionRefPrices } from './rest';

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

/**
 * Fetch shape of `public/get_instruments` (2026-09-09).
 *
 * This endpoint has a **dedicated rate limit: 1 req/10s, burst 5** (called
 * out separately in the official spec's endpoint body; see
 * references/market-data.md#public-get-instruments). So two things must be
 * pinned: one `currency=any` request for all margin currencies, and
 * concurrent calls sharing one request while the cache is empty — on cold
 * start getOptionChain / getOptionExpiries / watchOptionQuotes arrive
 * together, when the result cache is still empty and only in-flight dedupe
 * can stop them.
 */
describe('Deribit getInstruments request shape', () => {
  const INSTRUMENT = {
    instrument_name: 'BTC-26DEC25-100000-C',
    base_currency: 'BTC',
    quote_currency: 'BTC',
    settlement_currency: 'BTC',
    is_active: true,
    expiration_timestamp: 1_766_736_000_000,
    strike: 100_000,
    option_type: 'call',
    tick_size: 0.0001,
    contract_size: 1,
    min_trade_amount: 0.1,
  };

  /**
   * Stub fetch: records request URLs; `delayMs` makes two concurrent calls
   * genuinely overlap.
   *
   * **Only deribit requests go into `urls`.** The stub sits on
   * `globalThis.fetch`, and while installed, in-flight requests leaking from
   * other modules land here too and get counted as this path's own — this
   * really happened on CI on 2026-09-20: after a test pinned the telemetry
   * config to enabled, a PostHog batch flush drifted into this window, "one
   * request" became "two", and it never reproduced locally (see the
   * "switch: when not to report" block of
   * packages/telemetry/src/telemetry.test.ts).
   * The rate-limit check is unchanged; it just separates "who sent it":
   * foreign requests are recorded separately in `foreign`, which tests
   * assert is empty, so the next leak reports exactly which endpoint leaked
   * instead of a 1 != 2.
   */
  function stub(rows: unknown[], delayMs = 0) {
    const urls: URL[] = [];
    const foreign: string[] = [];
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      if (hostOf(input) !== 'www.deribit.com') {
        foreign.push(String(input));
        return json({});
      }
      urls.push(new URL(String(input)));
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return json({ result: rows });
    }) as unknown as typeof fetch;
    return {
      urls,
      foreign,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('one currency=any call fetches all margin types, no longer fanning out three for BTC/ETH/USDC', async () => {
    const h = stub([INSTRUMENT]);
    try {
      const c = new DeribitPublicMarketClient({});
      const metas = await c.getInstruments('option');
      expect(h.urls.length).toBe(1);
      expect(h.urls[0]?.searchParams.get('currency')).toBe('any');
      expect(h.urls[0]?.searchParams.get('kind')).toBe('option');
      expect(h.urls[0]?.searchParams.get('expired')).toBe('false');
      expect(metas.length).toBe(1);
      expect(metas[0]?.rawSymbol).toBe('BTC-26DEC25-100000-C');
      expect(h.foreign).toEqual([]);
    } finally {
      h.restore();
    }
  });

  test('USDC bucket lets SOL/XRP/HYPE through per the list; unlisted AVAX still filtered (#753)', async () => {
    const usdc = {
      ...INSTRUMENT,
      quote_currency: 'USDC',
      settlement_currency: 'USDC',
    };
    const h = stub([
      INSTRUMENT,
      {
        ...usdc,
        instrument_name: 'SOL_USDC-26DEC25-200-C',
        base_currency: 'SOL',
        contract_size: 10,
        min_trade_amount: 10,
      },
      {
        ...usdc,
        instrument_name: 'XRP_USDC-26DEC25-1d3-P',
        base_currency: 'XRP',
        strike: 1.3,
        option_type: 'put',
        contract_size: 1000,
        min_trade_amount: 1000,
      },
      {
        ...usdc,
        instrument_name: 'HYPE_USDC-26DEC25-74-C',
        base_currency: 'HYPE',
      },
      {
        ...usdc,
        instrument_name: 'AVAX_USDC-26DEC25-9d2-C',
        base_currency: 'AVAX',
      },
    ]);
    try {
      const c = new DeribitPublicMarketClient({});
      const metas = await c.getInstruments('option');
      expect(metas.map((m) => m.base)).toEqual(['BTC', 'SOL', 'XRP', 'HYPE']);
      const xrp = metas.find((m) => m.base === 'XRP');
      // The unified symbol writes the strike with `.`; the native name keeps
      // `d` for subscriptions
      expect(xrp?.ref.symbol).toBe('XRP_USDC-26DEC25-1.3-P');
      expect(xrp?.rawSymbol).toBe('XRP_USDC-26DEC25-1d3-P');
      expect(xrp?.contractMultiplier).toBe('1000');
      expect(xrp?.minTradeSize).toBe('1000');
      expect(xrp?.option).toMatchObject({ underlying: 'XRP', settle: 'usd' });
      expect(h.foreign).toEqual([]);
    } finally {
      h.restore();
    }
  });

  test('concurrent calls on an empty cache share one request (rate limit 1/10s; fanning out would blow the burst)', async () => {
    const h = stub([INSTRUMENT], 20);
    try {
      const c = new DeribitPublicMarketClient({});
      const [a, b, d] = await Promise.all([
        c.getInstruments('option'),
        c.getInstruments('option'),
        c.getInstruments('option'),
      ]);
      expect(h.urls.length).toBe(1);
      expect(a).toEqual(b);
      expect(b).toEqual(d);
      // If the extra request leaked in from elsewhere, its URL is reported
      // right here
      expect(h.foreign).toEqual([]);
    } finally {
      h.restore();
    }
  });

  test('a failed request does not pin the key forever: the next call issues a new one', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: string | URL) => {
      // Same as above: only count deribit requests; in-flight requests from
      // other modules leaking into this window don't count
      if (hostOf(input) !== 'www.deribit.com') {
        return new Response('{}', { status: 200 });
      }
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return new Response(JSON.stringify({ result: [INSTRUMENT] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    try {
      const c = new DeribitPublicMarketClient({});
      await expect(c.getInstruments('option')).rejects.toThrow();
      // The in-flight record was cleared, so it can retry
      const metas = await c.getInstruments('option');
      expect(metas.length).toBe(1);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});

/**
 * `Ticker.lastTradePrice` (Discussion #294): engine's `premium_last` trigger
 * source reads **only** this cell, so this division of labor on Deribit
 * must be pinned.
 *
 * The `last` cell is `last_price ?? mark_price` — right for the market panel
 * (never-traded illiquid strikes still have a number to show), wrong for
 * trigger evaluation: a leg promising "judge by the option's own trade
 * price" reading a mark price is a silent track switch. The check wants
 * exactly "two cells giving different answers **from the same payload**".
 */
describe('Deribit getTicker: real trade price kept separate from the last fallback', () => {
  function stubTicker(result: Record<string, unknown>) {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }
  const REF = {
    exchange: 'deribit',
    marketType: 'option',
    symbol: 'BTC-26DEC25-100000-C',
  } as const;

  test('never-traded instrument: last falls back to mark price, lastTradePrice omitted', async () => {
    const restore = stubTicker({
      instrument_name: 'BTC-26DEC25-100000-C',
      best_bid_price: 0.01,
      best_ask_price: 0.02,
      last_price: null,
      mark_price: 0.015,
      timestamp: 1_750_000_000_000,
    });
    try {
      const t = await new DeribitPublicMarketClient({}).getTicker(REF);
      expect(t.last).toBe('0.015'); // the market panel's cell: unchanged
      // The trigger evaluation cell: honestly says "none"
      expect(t.lastTradePrice).toBeUndefined();
      expect(t.markPrice).toBe('0.015');
    } finally {
      restore();
    }
  });

  test('traded instrument: the two fields are trade price and mark price (never merged however far apart)', async () => {
    const restore = stubTicker({
      instrument_name: 'BTC-26DEC25-100000-C',
      best_bid_price: 0.01,
      best_ask_price: 0.02,
      last_price: 0.05,
      mark_price: 0.015,
      timestamp: 1_750_000_000_000,
    });
    try {
      const t = await new DeribitPublicMarketClient({}).getTicker(REF);
      expect(t.lastTradePrice).toBe('0.05');
      expect(t.markPrice).toBe('0.015');
    } finally {
      restore();
    }
  });
});

/**
 * #216: spot and forward separated in option quotes. `underlying_price` is
 * the (synthetic) futures price of that expiry, measured 4–5% above the
 * index for one year out; the frontend's `underlyingPrice` wants the index,
 * while `bsGreeks` (Black-76 without a rate term) wants the forward.
 */
describe('Deribit option chain: underlyingPrice from the index, greeks use the forward price (#216)', () => {
  // Expiry set in 2050: the test doesn't expire with the calendar (greeks
  // stop being computed once past expiry)
  const EXPIRY = Date.UTC(2050, 11, 30, 8);
  const INDEX = 80_000;
  // 5% above the index, same order as the one-year measurement
  const FORWARD = 84_000;
  const STRIKE = 90_000;
  const IV = 50; // mark_iv is a percentage

  function stubChain(summary: Record<string, unknown>) {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname;
      const result = path.endsWith('/get_instruments')
        ? [
            {
              instrument_name: 'BTC-30DEC50-90000-C',
              base_currency: 'BTC',
              quote_currency: 'BTC',
              settlement_currency: 'BTC',
              is_active: true,
              expiration_timestamp: EXPIRY,
              strike: STRIKE,
              option_type: 'call',
              tick_size: 0.0001,
              contract_size: 1,
              min_trade_amount: 0.1,
            },
          ]
        : path.endsWith('/get_book_summary_by_currency')
          ? [
              {
                instrument_name: 'BTC-30DEC50-90000-C',
                bid_price: 0.1,
                ask_price: 0.11,
                mark_price: 0.105,
                mark_iv: IV,
                open_interest: 1,
                volume: 1,
                creation_timestamp: 1_750_000_000_000,
                ...summary,
              },
            ]
          : { index_price: INDEX };
      return new Response(JSON.stringify({ result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  test('underlyingPrice is the index; delta is computed from the forward price (not the index)', async () => {
    const restore = stubChain({ underlying_price: FORWARD });
    try {
      const chain = await new DeribitPublicMarketClient({}).getOptionChain(
        'BTC',
        EXPIRY,
      );
      const q = chain.quotes[0];
      expect(q?.underlyingPrice).toBe('80000');
      const years = (EXPIRY - Date.now()) / (365 * 86_400_000);
      const byForward = bsGreeks(FORWARD, STRIKE, IV / 100, years, 'call');
      const byIndex = bsGreeks(INDEX, STRIKE, IV / 100, years, 'call');
      // The deltas from the two inputs really differ, otherwise the assertion
      // below can't prove which one was used
      expect(byForward?.delta).not.toBe(byIndex?.delta);
      // Date.now() moved a few ms between computing greeks and asserting:
      // compare to 4 decimals
      expect(Number(q?.greeks?.delta)).toBeCloseTo(Number(byForward?.delta), 4);
    } finally {
      restore();
    }
  });

  test('book summary has no size: bid/ask carry price only, size left unset rather than 0 (#215)', async () => {
    const restore = stubChain({ underlying_price: FORWARD });
    try {
      const chain = await new DeribitPublicMarketClient({}).getOptionChain(
        'BTC',
        EXPIRY,
      );
      const q = chain.quotes[0];
      expect(q?.bid).toEqual({ price: '0.1' });
      expect(q?.ask).toEqual({ price: '0.11' });
      // Quotes without size are still a valid contract (web's use-market-ws
      // validates pushes with it)
      expect(optionChain.safeParse(chain).success).toBe(true);
    } finally {
      restore();
    }
  });

  test('book summary missing underlying_price: greeks fall back to the index, not empty', async () => {
    const restore = stubChain({});
    try {
      const chain = await new DeribitPublicMarketClient({}).getOptionChain(
        'BTC',
        EXPIRY,
      );
      expect(chain.quotes[0]?.underlyingPrice).toBe('80000');
      expect(chain.quotes[0]?.greeks).toBeDefined();
    } finally {
      restore();
    }
  });

  test('optionRefPrices: each backs up the other when one is missing; 0 only when both are missing', () => {
    expect(optionRefPrices(INDEX, FORWARD)).toEqual({
      spot: INDEX,
      forward: FORWARD,
    });
    expect(optionRefPrices(undefined, FORWARD)).toEqual({
      spot: FORWARD,
      forward: FORWARD,
    });
    expect(optionRefPrices(INDEX, null)).toEqual({
      spot: INDEX,
      forward: INDEX,
    });
    // 0 and negatives count as missing: a ticker occasionally pushing 0 must
    // not set spot to 0
    expect(optionRefPrices(0, FORWARD).spot).toBe(FORWARD);
    expect(optionRefPrices(undefined, undefined)).toEqual({
      spot: 0,
      forward: 0,
    });
  });
});

/**
 * Index price at the moment of a historical fill (#775 backfill). Public
 * fills of expired contracts can't be found on the main domain and need
 * history.deribit.com (measured 2026-09-30); the Test environment has no
 * history domain.
 */
describe('Deribit getFillIndexPrice', () => {
  const trade = (id: string, idx: number) => ({
    trade_id: id,
    index_price: idx,
  });
  function stub(byHost: Record<string, unknown[]>) {
    const original = globalThis.fetch;
    const calls: URL[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url);
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          result: { trades: byHost[url.host] ?? [], has_more: false },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const args = {
    symbol: 'BTC-04SEP26-78000-C',
    fillId: '264312961',
    ts: 1788176834328,
  };

  test('primary domain hit: fetched by trade_id, request uses the native Deribit instrument name and a ±2s window', async () => {
    const h = stub({
      'www.deribit.com': [trade('1', 1), trade('264312961', 78182.07)],
    });
    try {
      expect(
        await new DeribitPublicMarketClient({}).getFillIndexPrice(args),
      ).toBe('78182.07');
      expect(h.calls).toHaveLength(1);
      const q = h.calls[0]?.searchParams;
      expect(q?.get('instrument_name')).toBe('BTC-4SEP26-78000-C');
      expect(q?.get('start_timestamp')).toBe(String(args.ts - 2_000));
      expect(q?.get('end_timestamp')).toBe(String(args.ts + 2_000));
    } finally {
      h.restore();
    }
  });

  test('not found on the primary domain (expired instrument) → falls back to history.deribit.com', async () => {
    const h = stub({ 'history.deribit.com': [trade('264312961', 77969.25)] });
    try {
      expect(
        await new DeribitPublicMarketClient({}).getFillIndexPrice(args),
      ).toBe('77969.25');
      expect(h.calls.map((u) => u.host)).toEqual([
        'www.deribit.com',
        'history.deribit.com',
      ]);
    } finally {
      h.restore();
    }
  });

  test('Test environment does not fall back to the history domain; neither has it → undefined, no other price substituted', async () => {
    const h = stub({ 'history.deribit.com': [trade('264312961', 1)] });
    try {
      const c = new DeribitPublicMarketClient({
        endpoints: { rest: 'https://test.deribit.com' },
      });
      expect(await c.getFillIndexPrice(args)).toBeUndefined();
      expect(h.calls.map((u) => u.host)).toEqual(['test.deribit.com']);
      expect(
        await new DeribitPublicMarketClient({}).getFillIndexPrice({
          ...args,
          fillId: 'other',
        }),
      ).toBeUndefined();
    } finally {
      h.restore();
    }
  });
});
