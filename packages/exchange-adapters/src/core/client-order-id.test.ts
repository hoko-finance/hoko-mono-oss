import { afterEach, describe, expect, test } from 'bun:test';
import { DEFAULT_EDITION, HOKO_EDITIONS } from '@hoko/schemas';
import { DEFAULT_BROKER_CODES } from './broker-code';
import {
  attemptClientOrderId,
  attemptClientOrderIdAliases,
  CLIENT_ORDER_ID_MAX,
  CLIENT_ORDER_ID_PREFIXES,
  clientOrderIdPrefix,
  derivedClientOrderId,
  generateClientOrderId,
  setClientOrderIdEdition,
} from './client-order-id';

/**
 * OKX clOrdId: case-sensitive alphanumeric, 1-32 chars (trade-rest.md),
 * broker code prefix included
 */
const OKX_CL_ORD_ID = /^[A-Za-z0-9]{1,32}$/;
/** Deribit label is capped at 64 chars (private/buy parameter table) */
const DERIBIT_LABEL_MAX = 64;

describe('clientOrderId prefix by edition (#893)', () => {
  // The prefix is module-level state, and a full bun test run shares one
  // module across files: it must be restored after use, or later tests get
  // the oss prefix and those asserting `hk…` go mysteriously red
  afterEach(() => setClientOrderIdEdition(DEFAULT_EDITION));

  test('hosted edition hk, open-source edition ho: two chars, distinct, both lowercase letters', () => {
    expect(CLIENT_ORDER_ID_PREFIXES.cloud).toBe('hk');
    expect(CLIENT_ORDER_ID_PREFIXES.oss).toBe('ho');
    const all = HOKO_EDITIONS.map((e) => CLIENT_ORDER_ID_PREFIXES[e]);
    expect(new Set(all).size).toBe(HOKO_EDITIONS.length);
    for (const p of all) expect(p).toMatch(/^[a-z]{2}$/);
  });

  test('without injection, takes the prefix of the seam default edition', () => {
    expect(clientOrderIdPrefix()).toBe(
      CLIENT_ORDER_ID_PREFIXES[DEFAULT_EDITION],
    );
  });

  for (const edition of HOKO_EDITIONS) {
    test(`${edition}: both id kinds start with this edition's prefix, are 14 chars, and use the exchange-valid charset`, () => {
      setClientOrderIdEdition(edition);
      const prefix = CLIENT_ORDER_ID_PREFIXES[edition];
      const ids = [
        generateClientOrderId(),
        derivedClientOrderId('user-1', 'idem-key-1'),
      ];
      for (const id of ids) {
        expect(id.startsWith(prefix)).toBe(true);
        expect(id).toHaveLength(14);
        // OKX: with the default broker code prepended (16 chars, the longest)
        // still ≤ 32 and alphanumeric only
        expect(`${DEFAULT_BROKER_CODES.okx}${id}`).toMatch(OKX_CL_ORD_ID);
        // Deribit: the label is the business id itself
        expect(id.length).toBeLessThanOrEqual(DERIBIT_LABEL_MAX);
        expect(id).toMatch(/^[a-z0-9]+$/);
      }
    });
  }

  test('ids of the two editions differ only in the prefix: same length, same digest segment for derived ids', () => {
    setClientOrderIdEdition('cloud');
    const cloudDerived = derivedClientOrderId('u', 'k');
    const cloudRandom = generateClientOrderId();
    setClientOrderIdEdition('oss');
    const ossDerived = derivedClientOrderId('u', 'k');
    const ossRandom = generateClientOrderId();
    expect(ossDerived.length).toBe(cloudDerived.length);
    expect(ossRandom.length).toBe(cloudRandom.length);
    expect(ossDerived.slice(2)).toBe(cloudDerived.slice(2));
    expect(ossDerived).not.toBe(cloudDerived);
  });

  /**
   * The hosted edition's derived id must be byte-identical to the
   * pre-consolidation one: it's an idempotency key, and if a request sent
   * before a deploy is replayed after it and computes a different id, the
   * unique constraint can't stop it and it becomes a second real order
   * (audit M1).
   */
  test('hosted edition derived ids are byte-identical to the implementation before consolidation', () => {
    setClientOrderIdEdition('cloud');
    const legacy = `hk${new Bun.CryptoHasher('sha256')
      .update('idem-key-1:user-1')
      .digest('hex')
      .slice(0, 12)}`;
    expect(derivedClientOrderId('user-1', 'idem-key-1')).toBe(legacy);
  });
});

/**
 * #1545: the generation counter is monotonic for a leg's whole life, and the
 * old decimal suffix pushed generation 10 to 33 chars on OKX — rejected
 * locally, stop leg written `failed`.
 */
describe('per-attempt clientOrderId stays within every exchange limit (#1545)', () => {
  const okxPrefix = DEFAULT_BROKER_CODES.okx;
  // Bases the generator and the idempotency path produce, plus both editions
  const bases = () => [
    generateClientOrderId(),
    derivedClientOrderId('user-1', 'idem-key-1'),
  ];

  test('the OKX broker prefix leaves exactly CLIENT_ORDER_ID_MAX chars', () => {
    expect(okxPrefix.length + CLIENT_ORDER_ID_MAX).toBe(32);
  });

  test('generations 0–5000 and some far beyond: OKX clOrdId valid, Deribit label within 64', () => {
    const gens = [
      ...Array.from({ length: 5001 }, (_, n) => n),
      46_655,
      46_656,
      1_000_000,
    ];
    for (const edition of HOKO_EDITIONS) {
      setClientOrderIdEdition(edition);
      for (const base of bases()) {
        for (const n of gens) {
          const id = attemptClientOrderId(base, n);
          expect(id.length).toBeLessThanOrEqual(CLIENT_ORDER_ID_MAX);
          expect(`${okxPrefix}${id}`).toMatch(OKX_CL_ORD_ID);
          expect(id.length).toBeLessThanOrEqual(DERIBIT_LABEL_MAX);
        }
      }
    }
    setClientOrderIdEdition(DEFAULT_EDITION);
  });

  test('every generation of one leg gets a distinct id (unique constraint on orders.client_order_id)', () => {
    const base = generateClientOrderId();
    const seen = new Set<string>();
    for (let n = 0; n <= 5000; n++) seen.add(attemptClientOrderId(base, n));
    expect(seen.size).toBe(5001);
  });

  test('generations 0–9 are byte-identical to the old decimal form (orders already on exchanges keep matching)', () => {
    const base = generateClientOrderId();
    expect(attemptClientOrderId(base, 0)).toBe(base);
    for (let n = 1; n <= 9; n++) {
      expect(attemptClientOrderId(base, n)).toBe(`${base}r${n}`);
    }
  });

  test('generations 10–35 use one base36 char after r and keep the whole base (lineage LIKE base||r% still holds)', () => {
    const base = generateClientOrderId();
    expect(attemptClientOrderId(base, 10)).toBe(`${base}ra`);
    expect(attemptClientOrderId(base, 35)).toBe(`${base}rz`);
    // #1572: past 35 the cut takes the timestamp's high char right after the
    // prefix, not the random tail
    expect(attemptClientOrderId(base, 36)).toBe(
      `${base.slice(0, 2)}${base.slice(3)}r10`,
    );
  });

  test('two legs created in the same millisecond never share a generation id (#1572)', () => {
    // Same prefix and timestamp; random tails equal in their first 3 chars —
    // the pair the old right-hand cut made collide at generation 36
    const a = 'hk0123abcdf00a';
    const b = 'hk0123abcdf00b';
    for (const n of [36, 100, 1295, 1296, 46_656, 1_000_000]) {
      expect(attemptClientOrderId(a, n)).not.toBe(attemptClientOrderId(b, n));
      expect(attemptClientOrderId(a, n).startsWith('hk')).toBe(true);
    }
  });

  test('aliases: the current form first, plus the pre-#1545 decimal form once they differ', () => {
    const base = generateClientOrderId();
    expect(attemptClientOrderIdAliases(base, 0)).toEqual([base]);
    expect(attemptClientOrderIdAliases(base, 9)).toEqual([`${base}r9`]);
    expect(attemptClientOrderIdAliases(base, 10)).toEqual([
      `${base}ra`,
      `${base}r10`,
    ]);
    expect(attemptClientOrderIdAliases(base, 36)).toEqual([
      `${base.slice(0, 2)}${base.slice(3)}r10`,
      // The #1545 cut (random tail), for orders placed before #1572
      `${base.slice(0, 13)}r10`,
      `${base}r36`,
    ]);
  });
});
