import { describe, expect, test } from 'bun:test';
import {
  canonicalJson,
  perpCloseDigestInput,
  perpOrderDigestInput,
  perpPlanOrderDigestInput,
  perpTrailOrderDigestInput,
  proOrderDigestInput,
} from './idempotency';
import type { ProOrderRequest } from './option-match';

const base = {
  exchange: 'okx',
  underlying: 'BTC',
  settle: 'coin',
  expiryTs: 1_800_000_000_000,
  symbol: 'BTC-USD-250101-100000-C',
  quantity: '1',
  priceOption: 'ask',
} as unknown as ProOrderRequest;

const digest = (patch: Partial<ProOrderRequest> = {}) =>
  proOrderDigestInput({ ...base, ...patch } as ProOrderRequest);

describe('idempotency digest input (server defaults applied first, then canonical)', () => {
  test('market: omitted ttl and explicit 3 give the same digest (otherwise legitimate retries are wrongly 409)', () => {
    const a = digest({ orderType: 'market', priceOption: undefined });
    const b = digest({
      orderType: 'market',
      priceOption: undefined,
      ttlMinutes: 3,
    });
    expect(a).toBe(b);
  });

  test('explicit null (explicitly no expiry) must be distinguishable from omitted', () => {
    const a = digest({ orderType: 'market', priceOption: undefined });
    const b = digest({
      orderType: 'market',
      priceOption: undefined,
      ttlMinutes: null,
    });
    expect(a).not.toBe(b);
  });

  test('fields that change order semantics always enter the digest', () => {
    const ref = digest();
    expect(digest({ templateId: crypto.randomUUID() })).not.toBe(ref);
    expect(digest({ closeAt: 1_790_000_000_000 })).not.toBe(ref);
    expect(digest({ quantity: '2' })).not.toBe(ref);
    expect(digest({ cancelConflicts: true })).not.toBe(ref);
    expect(
      digest({
        priceOption: undefined,
        entryTrigger: { source: 'index', price: '100000' },
      }),
    ).not.toBe(ref);
  });

  test('entryTrigger.price changed → digest must differ (same key with a new trigger price = a different order)', () => {
    const a = digest({
      priceOption: undefined,
      entryTrigger: { source: 'index', price: '100000' },
    });
    const b = digest({
      priceOption: undefined,
      entryTrigger: { source: 'index', price: '100001' },
    });
    expect(a).not.toBe(b);
  });

  /**
   * Removing `basis` and `source:'mark'` (#308) **must not touch existing
   * idempotency keys**: once the digest of an Idempotency-Key changes, a user
   * retrying an in-flight order is no longer recognized as a replay but gets
   * 409 (or worse, retrying with a new key = opening twice at the price).
   *
   * The digest only ever consumed the normalized `source` (`basis` never
   * entered the plaintext), so what's pinned here is a **byte-identical**
   * golden string, not the now-meaningless relation "the two forms are
   * equal". The string was run on both origin/main and this branch before and
   * after removal and compared byte for byte.
   *
   * The only **intentional** string change: #792 added a 30-minute server
   * default TTL to plan orders with limit execution, adding
   * `"ttlMinutes":30` to the string. This doesn't contradict the above — the
   * same request before and after deployment produces two different orders
   * (one GTC until expiry, one canceled after 30 minutes), so the digests
   * should differ; a cross-deployment retry getting 409 rather than being
   * recognized as replaying the old order is exactly what "apply defaults
   * first, then canonicalize" intends.
   */
  test('digest plaintext for the four existing sources is byte-for-byte unchanged (dropping a field must not change existing request digests)', () => {
    const golden = (source: string) =>
      `{"cancelConflicts":false,"entryTrigger":{"execution":"limit","price":"100000","source":"${source}"},"exchange":"okx","expiryTs":1800000000000,"orderType":"limit","priceOption":"ask","quantity":"1","settle":"coin","symbol":"BTC-USD-250101-100000-C","ttlMinutes":30,"underlying":"BTC"}`;
    for (const source of ['index', 'last', 'premium', 'premium_last']) {
      expect(
        digest({
          priceOption: 'ask',
          entryTrigger: { source, price: '100000' },
        } as Partial<ProOrderRequest>),
        source,
      ).toBe(golden(source));
    }
  });

  test('defaults made explicit: omitted orderType and limit give the same digest', () => {
    expect(digest()).toBe(digest({ orderType: 'limit', timeInForce: 'gtc' }));
  });

  test('numeric representation normalized: 1.50 and 1.5 give the same digest', () => {
    expect(digest({ priceOption: 'custom', customPrice: '1.50' })).toBe(
      digest({ priceOption: 'custom', customPrice: '1.5' }),
    );
  });
});

describe('canonicalJson', () => {
  test('key order irrelevant, undefined dropped, null kept', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  });
});

describe('decimal normalization: must not fold distinct valid values into one digest', () => {
  const custom = (customPrice: string) =>
    proOrderDigestInput({
      ...base,
      priceOption: 'custom',
      customPrice,
    } as ProOrderRequest);

  test('two prices still differing past 12 digits must give two digests (the old toFixed(12) erased the difference)', () => {
    expect(custom('1.0000000000001')).not.toBe(custom('1.0000000000002'));
  });

  test('stripped zeros / padded zeros / plus sign still normalize to the same digest', () => {
    expect(custom('01.5000')).toBe(custom('1.5'));
    expect(custom('+2')).toBe(custom('2'));
    expect(custom('0.000')).toBe(custom('0'));
    expect(custom('.5')).toBe(custom('0.5'));
  });
});

describe('perp digest (same key with a new payload must 409; legitimate retries must not be killed)', () => {
  const order = {
    exchange: 'okx',
    symbol: 'BTC-USDT-PERP',
    side: 'buy',
    type: 'limit',
    price: '120000',
    quantity: '0.5',
    marginMode: 'cross',
    leverage: 10,
  };

  test('fields that change order semantics always go into the digest', () => {
    const ref = perpOrderDigestInput(order);
    expect(
      perpOrderDigestInput({ ...order, symbol: 'ETH-USDT-PERP' }),
    ).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, side: 'sell' })).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, quantity: '1' })).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, leverage: 20 })).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, marginMode: 'isolated' })).not.toBe(
      ref,
    );
    expect(perpOrderDigestInput({ ...order, price: '119000' })).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, templateId: 'abc' })).not.toBe(ref);
  });

  test('decimal spelling differences do not count as a new payload ("0.50" and "0.5" are the same order)', () => {
    expect(perpOrderDigestInput({ ...order, quantity: '0.50' })).toBe(
      perpOrderDigestInput(order),
    );
  });

  test('omitted timeInForce equals explicit gtc; reduceOnly defaults to false', () => {
    expect(perpOrderDigestInput({ ...order, timeInForce: 'gtc' })).toBe(
      perpOrderDigestInput(order),
    );
    expect(perpOrderDigestInput({ ...order, reduceOnly: false })).toBe(
      perpOrderDigestInput(order),
    );
  });

  test('market orders ignore price; an ignored price does not make it another order', () => {
    const market = { ...order, type: 'market', price: undefined };
    expect(perpOrderDigestInput({ ...market, price: '120000' })).toBe(
      perpOrderDigestInput(market),
    );
  });

  test('market orders likewise ignore timeInForce (only limit orders send it to the exchange)', () => {
    // The schema allows market + ioc, but the order chain only passes
    // timeInForce through on the limit branch: they're the same order, and
    // different digests would misjudge legitimate retries as 409
    const market = { ...order, type: 'market', price: undefined };
    expect(perpOrderDigestInput({ ...market, timeInForce: 'ioc' })).toBe(
      perpOrderDigestInput(market),
    );
    // Limit orders the other way round: ioc and gtc are **different** orders
    // and must be distinguishable
    expect(perpOrderDigestInput({ ...order, timeInForce: 'ioc' })).not.toBe(
      perpOrderDigestInput(order),
    );
  });

  test('order TTL enters the digest: same key with a new TTL must count as another order', () => {
    const ref = perpOrderDigestInput(order);
    expect(perpOrderDigestInput({ ...order, ttlMinutes: 30 })).not.toBe(ref);
    expect(perpOrderDigestInput({ ...order, ttlMinutes: 60 })).not.toBe(
      perpOrderDigestInput({ ...order, ttlMinutes: 30 }),
    );
    // "60 minutes" and "1 hour" are two ways to fill it in the frontend but
    // the same value in the request: the same key must give the same digest,
    // otherwise timeout retries are misjudged as 409 (the frontend signature
    // also carries the converted minutes)
    expect(perpOrderDigestInput({ ...order, ttlMinutes: 60 })).toBe(
      perpOrderDigestInput({ ...order, ttlMinutes: 1 * 60 }),
    );
  });

  test('plan orders: the TTL enters the digest, omitted leaves it as before', () => {
    const plan = {
      ...order,
      triggerPrice: '1',
      triggerSource: 'mark',
      execution: 'market',
    };
    expect(perpPlanOrderDigestInput({ ...plan, ttlMinutes: 15 })).not.toBe(
      perpPlanOrderDigestInput(plan),
    );
    expect(perpPlanOrderDigestInput(plan)).not.toContain('ttlMinutes');
  });

  test('market orders ignore ttlMinutes (same pass-through rule as price / timeInForce)', () => {
    // The schema's refine already rejects market + ttl, but the digest must
    // follow the **pass-through basis**: missing this, `market` and
    // `market+ttl` differ in digest but behave the same, killing legitimate
    // retries
    const market = { ...order, type: 'market', price: undefined };
    expect(perpOrderDigestInput({ ...market, ttlMinutes: 30 })).toBe(
      perpOrderDigestInput(market),
    );
  });

  test('digests of the three flows do not cross over (kind prefix)', () => {
    const close = {
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      execution: 'market',
    };
    expect(perpCloseDigestInput(close)).not.toBe(
      perpPlanOrderDigestInput({
        ...order,
        triggerPrice: '1',
        triggerSource: 'mark',
        execution: 'market',
      }),
    );
  });

  test('close: omitted size (full close) must be distinguishable from an explicit size', () => {
    const close = {
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      execution: 'market' as const,
    };
    expect(perpCloseDigestInput({ ...close, quantity: '0.1' })).not.toBe(
      perpCloseDigestInput(close),
    );
  });
});

describe('standalone trailing order digest', () => {
  const trailBase = {
    exchange: 'okx',
    symbol: 'ETH-USDT-PERP',
    positionSide: 'long',
    triggerSource: 'mark',
    callback: { type: 'pct', value: '3' },
    execution: 'market',
  };
  const trail = (patch: Record<string, unknown> = {}) =>
    perpTrailOrderDigestInput({ ...trailBase, ...patch } as Parameters<
      typeof perpTrailOrderDigestInput
    >[0]);

  test('a TP leg and an SL leg are two orders (same key with a new kind must 409, not replay)', () => {
    expect(trail({ kind: 'tp' })).not.toBe(trail({ kind: 'sl' }));
  });

  test('digests from old callers without kind are unchanged (in-flight idempotency keys at release must not all 409)', () => {
    // canonicalJson drops undefined: this pins "adding a field didn't change
    // anyone else's"
    expect(trail()).toBe(
      perpTrailOrderDigestInput({
        exchange: 'okx',
        symbol: 'ETH-USDT-PERP',
        positionSide: 'long',
        triggerSource: 'mark',
        callback: { type: 'pct', value: '3' },
        execution: 'market',
      }),
    );
    expect(trail()).not.toContain('legKind');
  });

  test('leg kind does not collide with the type discriminator of the digest (when both are named kind one is silently dropped)', () => {
    expect(trail({ kind: 'tp' })).toContain('"kind":"perp.trail"');
    expect(trail({ kind: 'tp' })).toContain('"legKind":"tp"');
  });

  test('fields that change the semantics of this leg always enter the digest', () => {
    expect(trail({ activationPrice: '2600' })).not.toBe(trail());
    expect(trail({ quantity: '0.01' })).not.toBe(trail());
    expect(trail({ triggerSource: 'last' })).not.toBe(trail());
    expect(trail({ callback: { type: 'abs', value: '3' } })).not.toBe(trail());
    expect(trail({ positionSide: 'short' })).not.toBe(trail());
    // #225: the same key changing only the hard stop line must 409, otherwise
    // the replay returns the previous leg's ack and the floor never gets set
    expect(trail({ hardStopPrice: '2300' })).not.toBe(trail());
    expect(trail({ hardStopPrice: '2300' })).not.toBe(
      trail({ hardStopPrice: '2250' }),
    );
  });

  test('digests from old callers without a hard stop line are unchanged (the #225 field addition affected no one else)', () => {
    expect(trail()).not.toContain('hardStopPrice');
  });
});

describe('account enters the digest (#829: the same Idempotency-Key on another account is two orders)', () => {
  const A = '00000000-0000-4000-8000-00000000829a';
  const B = '00000000-0000-4000-8000-00000000829b';
  const perp = {
    exchange: 'okx',
    symbol: 'BTC-USDT-PERP',
    side: 'buy',
    type: 'market',
    quantity: '0.5',
    marginMode: 'cross',
  };

  test('two accounts with the same params: all four perp flows and the pro digest differ', () => {
    const plan = {
      ...perp,
      triggerPrice: '100000',
      triggerSource: 'last',
      execution: 'market',
    };
    const close = {
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      execution: 'market',
    };
    const trail = {
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      triggerSource: 'last',
      callback: { type: 'ratio', value: '0.01' },
      execution: 'market',
    };
    const pairs: Array<[string, string]> = [
      [
        perpOrderDigestInput({ ...perp, accountId: A }),
        perpOrderDigestInput({ ...perp, accountId: B }),
      ],
      [
        perpPlanOrderDigestInput({ ...plan, accountId: A }),
        perpPlanOrderDigestInput({ ...plan, accountId: B }),
      ],
      [
        perpCloseDigestInput({ ...close, accountId: A }),
        perpCloseDigestInput({ ...close, accountId: B }),
      ],
      [
        perpTrailOrderDigestInput({ ...trail, accountId: A }),
        perpTrailOrderDigestInput({ ...trail, accountId: B }),
      ],
      [digest({ accountId: A }), digest({ accountId: B })],
    ];
    for (const [a, b] of pairs) expect(a).not.toBe(b);
  });

  test('digests of old requests without accountId are byte-for-byte unchanged (in-flight keys at release do not all 409)', () => {
    expect(perpOrderDigestInput({ ...perp, accountId: undefined })).toBe(
      perpOrderDigestInput(perp),
    );
    expect(perpOrderDigestInput(perp)).not.toContain('accountId');
    // Native attach calls plan orders with a server-derived idempotency key
    // (perp-position-tpsl): digests of existing ledger rows lack accountId,
    // and must still match when the same lot is re-placed
    const plan = {
      ...perp,
      triggerPrice: '100000',
      triggerSource: 'last',
      execution: 'market',
    };
    expect(perpPlanOrderDigestInput({ ...plan, accountId: undefined })).toBe(
      perpPlanOrderDigestInput(plan),
    );
    expect(digest()).not.toContain('accountId');
  });
});
