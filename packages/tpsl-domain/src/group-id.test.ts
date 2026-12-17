import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  optionPositionProtectionGroupId,
  positionProtectionGroupId,
} from './group-id';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scope = {
  accountId: '11111111-1111-4111-8111-111111111111',
  symbol: 'BTC-USDT-PERP',
  positionSide: 'long' as const,
  marginMode: 'cross' as const,
  idempotencyKey: 'k1',
};

describe('positionProtectionGroupId', () => {
  test('derives the same id twice for one position, uuid-shaped (group_id is a uuid column)', () => {
    expect(positionProtectionGroupId(scope)).toBe(
      positionProtectionGroupId({ ...scope }),
    );
    expect(positionProtectionGroupId(scope)).toMatch(UUID);
  });

  test('differs on side / margin mode / contract / account', () => {
    const id = positionProtectionGroupId(scope);
    expect(
      positionProtectionGroupId({ ...scope, positionSide: 'short' }),
    ).not.toBe(id);
    expect(
      positionProtectionGroupId({ ...scope, marginMode: 'isolated' }),
    ).not.toBe(id);
    expect(
      positionProtectionGroupId({ ...scope, symbol: 'ETH-USDT-PERP' }),
    ).not.toBe(id);
    expect(
      positionProtectionGroupId({
        ...scope,
        accountId: '33333333-3333-4333-8333-333333333333',
      }),
    ).not.toBe(id);
  });

  test('a new submission (different idempotency key) is a new group: a position closed and reopened never lands in the old group', () => {
    expect(
      positionProtectionGroupId({ ...scope, idempotencyKey: 'k2' }),
    ).not.toBe(positionProtectionGroupId(scope));
  });

  test('net position (side omitted) and an explicit side are two groups; the omitted form itself is stable', () => {
    const net = { ...scope, positionSide: undefined };
    expect(positionProtectionGroupId(net)).toBe(positionProtectionGroupId(net));
    expect(positionProtectionGroupId(net)).not.toBe(
      positionProtectionGroupId(scope),
    );
  });

  test('no derivation reuses the retired per-lot `oco:` prefix (#1489)', () => {
    // The per-lot attach is gone, but rows it wrote keep their
    // `oco:{lot}:{template}:{version}` group ids and engine still groups
    // siblings by them: a new derivation on that prefix could land a new
    // group on an old one
    const src = readFileSync(new URL('./group-id.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/uuidShapedSha256\(\s*`oco:/);
    expect(src).toMatch(/uuidShapedSha256\(\s*`pos:/);
  });
});

describe('optionPositionProtectionGroupId (#1492)', () => {
  const opt = {
    accountId: scope.accountId,
    symbol: 'BTC-USD-261225-100000-C',
    idempotencyKey: 'k1',
  };

  test('stable and uuid-shaped; a new key is a new group', () => {
    expect(optionPositionProtectionGroupId(opt)).toBe(
      optionPositionProtectionGroupId({ ...opt }),
    );
    expect(optionPositionProtectionGroupId(opt)).toMatch(UUID);
    expect(
      optionPositionProtectionGroupId({ ...opt, idempotencyKey: 'k2' }),
    ).not.toBe(optionPositionProtectionGroupId(opt));
  });

  test('never equals the perp derivation for the same (account, symbol, key)', () => {
    // A perp net-mode submission without margin mode on a same-named symbol
    // is the closest the perp derivation can get
    expect(optionPositionProtectionGroupId(opt)).not.toBe(
      positionProtectionGroupId({
        ...opt,
        positionSide: undefined,
        marginMode: undefined,
      }),
    );
    const src = readFileSync(new URL('./group-id.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/uuidShapedSha256\(\s*`opos:/);
  });
});
