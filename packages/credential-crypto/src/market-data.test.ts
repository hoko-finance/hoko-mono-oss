import { describe, expect, test } from 'bun:test';
import {
  buildKeyring,
  decryptCredentials,
  decryptMarketDataCredentials,
  encryptCredentials,
  encryptMarketDataCredentials,
  rewrapMarketDataDek,
} from './index';

// Test-only fake keys, unrelated to any environment
const K_OLD = Buffer.alloc(32, 7);
const K_NEW = Buffer.alloc(32, 9);
const ringOld = buildKeyring({ currentId: 'local-dev', current: K_OLD });
const ringRotating = buildKeyring({
  currentId: 'mk-2026-12',
  current: K_NEW,
  retired: new Map([['local-dev', K_OLD]]),
});
const ringNewOnly = buildKeyring({ currentId: 'mk-2026-12', current: K_NEW });

const creds = { keyId: 'PKTESTKEYID0000', secretKey: 'test-secret-value' };

const sealFor = (
  ring = ringNewOnly,
  userId = 'u1',
  provider = 'alpaca',
  rowId = 'row-1',
) => ({
  ...encryptMarketDataCredentials(ring, creds, { userId, provider, rowId }),
  userId,
  provider,
  id: rowId,
});

describe('market-data credentials (#2282)', () => {
  test('round-trips on the row it was sealed for', () => {
    expect(decryptMarketDataCredentials(ringNewOnly, sealFor())).toEqual(creds);
  });

  test('moved to another user, provider or row: does not decrypt', () => {
    const row = sealFor();
    for (const moved of [
      { ...row, userId: 'u2' },
      { ...row, provider: 'massive' },
      { ...row, id: 'row-2' },
    ]) {
      expect(() => decryptMarketDataCredentials(ringNewOnly, moved)).toThrow();
    }
  });

  test('never decrypts as exchange credentials, nor the other way round', () => {
    const row = sealFor(ringNewOnly, 'u1', 'okx', 'row-1');
    expect(() =>
      decryptCredentials(ringNewOnly, { ...row, exchange: 'okx' }),
    ).toThrow();
    const exchangeRow = {
      ...encryptCredentials(ringNewOnly, creds, {
        userId: 'u1',
        exchange: 'alpaca',
        accountId: 'row-1',
      }),
      userId: 'u1',
      provider: 'alpaca',
      id: 'row-1',
    };
    expect(() =>
      decryptMarketDataCredentials(ringNewOnly, exchangeRow),
    ).toThrow();
  });

  test('rewrap: an old-key row moves to the current key and still decrypts once the old key is gone', () => {
    const legacy = sealFor(ringOld);
    const next = rewrapMarketDataDek(ringRotating, legacy);
    expect(next?.kmsKeyId).toBe('mk-2026-12');
    const moved = { ...legacy, ...next };
    expect(moved.credentialsCiphertext).toBe(legacy.credentialsCiphertext);
    expect(decryptMarketDataCredentials(ringNewOnly, moved)).toEqual(creds);
  });

  test('rewrap: already current → null; corrupted credentials layer → throws', () => {
    expect(rewrapMarketDataDek(ringRotating, sealFor(ringRotating))).toBe(null);
    const legacy = sealFor(ringOld);
    const broken = {
      ...legacy,
      credentialsCiphertext: sealFor(ringOld, 'x').credentialsCiphertext,
    };
    expect(() => rewrapMarketDataDek(ringRotating, broken)).toThrow();
  });
});
