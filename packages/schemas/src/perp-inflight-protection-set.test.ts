import { describe, expect, test } from 'bun:test';
import {
  type PerpInflightLeg,
  perpInflightProtectionSetRequest,
  perpInflightTargetCarrier,
} from './perp-inflight-protection-set';
import { protectionIdempotencyKey } from './perp-protection-set';

const leg = (p: Partial<PerpInflightLeg> = {}): PerpInflightLeg => ({
  ref: 'l',
  side: 'tp',
  kind: 'fixed',
  trigger: '2200',
  ratioPct: '100',
  exec: { type: 'market' },
  src: 'last',
  origin: { type: 'new' },
  ...p,
});

describe('perpInflightTargetCarrier (#1666)', () => {
  const base = {
    breakeven: false,
    nativeAvailable: true,
    currentPlatform: false,
  };

  test('one whole-order TP + SL, fixed, no breakeven → native', () => {
    expect(
      perpInflightTargetCarrier({
        ...base,
        legs: [leg(), leg({ ref: 's', side: 'sl', trigger: '1800' })],
      }),
    ).toBe('native');
  });

  test('a tier (ratio < 100) or two legs on a side → platform', () => {
    expect(
      perpInflightTargetCarrier({ ...base, legs: [leg({ ratioPct: '50' })] }),
    ).toBe('platform');
    expect(
      perpInflightTargetCarrier({
        ...base,
        legs: [leg({ ratioPct: '50' }), leg({ ref: 'b', ratioPct: '50' })],
      }),
    ).toBe('platform');
  });

  test('breakeven, trailing, a source without native, or any current platform leg → platform', () => {
    expect(
      perpInflightTargetCarrier({ ...base, breakeven: true, legs: [leg()] }),
    ).toBe('platform');
    expect(
      perpInflightTargetCarrier({
        ...base,
        legs: [
          leg({ kind: 'trailing', callback: { type: 'pct', value: '1' } }),
        ],
      }),
    ).toBe('platform');
    expect(
      perpInflightTargetCarrier({
        ...base,
        nativeAvailable: false,
        legs: [leg()],
      }),
    ).toBe('platform');
    // Only native → platform: a set that has platform legs stays there even
    // when it would fit the native form again
    expect(
      perpInflightTargetCarrier({
        ...base,
        currentPlatform: true,
        legs: [leg()],
      }),
    ).toBe('platform');
  });

  test('removals only: nothing placed, the capability is not consulted', () => {
    expect(
      perpInflightTargetCarrier({ ...base, nativeAvailable: false, legs: [] }),
    ).toBe('native');
  });
});

describe('perpInflightProtectionSetRequest', () => {
  const req = (legs: unknown[], remove: unknown[] = []) =>
    perpInflightProtectionSetRequest.safeParse({
      exchange: 'okx',
      accountId: '00000000-0000-4000-8000-000000000001',
      symbol: 'ETH-USDT-PERP',
      source: { type: 'order', orderId: '1' },
      legs,
      remove,
      breakeven: false,
    });

  test('idempotencyKey (#1674): optional during the rollout, same format as the position set', () => {
    const base = {
      exchange: 'okx',
      accountId: '00000000-0000-4000-8000-000000000001',
      symbol: 'ETH-USDT-PERP',
      source: { type: 'order', orderId: '1' },
      legs: [leg()],
      breakeven: false,
    };
    const parse = (idempotencyKey?: unknown) =>
      perpInflightProtectionSetRequest.safeParse({
        ...base,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
    expect(parse().success).toBe(true);
    const ok = parse('ip-abc_123');
    expect(ok.success && ok.data.idempotencyKey).toBe('ip-abc_123');
    for (const bad of ['', 'has space', 'x'.repeat(65), 'a/b']) {
      expect(parse(bad).success).toBe(false);
      expect(protectionIdempotencyKey.safeParse(bad).success).toBe(false);
    }
  });

  test("a side's ratios may not sum past 100", () => {
    expect(
      req([leg({ ratioPct: '60' }), leg({ ref: 'b', ratioPct: '50' })]).success,
    ).toBe(false);
    expect(
      req([leg({ ratioPct: '50' }), leg({ ref: 'b', ratioPct: '50' })]).success,
    ).toBe(true);
  });

  test('the same native leg named twice (kept and removed) is refused', () => {
    const origin = {
      type: 'existing',
      carrier: 'native',
      seen: { triggerPrice: '2200' },
    };
    expect(
      req(
        [leg({ origin: origin as PerpInflightLeg['origin'] })],
        [{ ref: 'r', side: 'tp', origin }],
      ).success,
    ).toBe(false);
  });

  test('fixed / trailing shape rules are the position set ones', () => {
    expect(req([leg({ trigger: undefined })]).success).toBe(false);
    expect(req([leg({ ratioPct: '101' })]).success).toBe(false);
  });
});
