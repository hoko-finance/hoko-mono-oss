import { describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
  buildKeyring,
  decryptCredentials,
  encryptCredentials,
  keyringConfigIssues,
  type MasterKeyring,
  parseMasterKey,
  parseRetiredKeys,
  retiredKeySecretForms,
  rewrapDek,
  UnknownMasterKeyError,
} from './index';

// Test-only fake keys, unrelated to any environment
const K_OLD = Buffer.alloc(32, 7);
const K_NEW = Buffer.alloc(32, 9);
const b64 = (b: Buffer) => b.toString('base64');

const creds = {
  exchange: 'okx',
  apiKey: 'legacy-key',
  apiSecret: 'legacy-secret',
  passphrase: 'Legacy-pass!1',
  simulated: true,
};

const ringOld = buildKeyring({ currentId: 'local-dev', current: K_OLD });
const ringRotating = buildKeyring({
  currentId: 'mk-2026-10',
  current: K_NEW,
  retired: new Map([['local-dev', K_OLD]]),
});
const ringNewOnly = buildKeyring({ currentId: 'mk-2026-10', current: K_NEW });

/**
 * Compatibility sample: ciphertext actually produced by AAD v4 (the write
 * format since #828) with K_OLD above and kmsKeyId = 'local-dev'. Every
 * production row has had this shape since 2026-10-13 (#856); whenever the
 * encryption code changes, this sample must still decrypt as-is — it pins the
 * AAD string itself (the `v4` in the string is part of the ciphertext
 * binding).
 */
const SAMPLE_V4 = {
  credentialsCiphertext:
    'BwwEy9e4RgoslskI:QBzBhlk+MKhCsgZvxcnYBg==:pKXj8C4CZEml06W+UI9UnFVZwirzvQABJPz5F1k4oa/5AfyNPM2kRBaXtAsi39rBoOthgz7RLb70O6utH3msBWRLjLXptGk/oQ8U+rF9frMYTriVgG5nrV6n9oBGhJAhgArEporcRCSPCzaUcL4GPyJY',
  dekCiphertext:
    'UcgZ+mvLDrzkA+xp:in+yD2o1LOw1EQt4Lkrz7A==:8XvkuB+3wU2yG79d3z7UFsTEyW7plJbsLebTHTQ5y8o=',
  kmsKeyId: 'local-dev',
  userId: 'u-legacy',
  exchange: 'okx',
  id: 'acct-legacy',
};

/**
 * Retired old-version samples (since #689 removed the decryption fallback,
 * they must **fail to decrypt**): v3 / v2 ciphertexts actually produced with
 * K_OLD by the pre-#675 `apps/api/src/lib/crypto.ts` (main@a199d3cb).
 */
const LEGACY_V3 = {
  credentialsCiphertext:
    'El9NDybOeaJrngFc:N3c2KlwVyxCrCAJPpCy1Qw==:Mfzztyg+tmdH17l/ZfA4M6XzDCvusTnu7jAOQ6TnNKxqPwA3O8je3llSgA4DNb6AMoGLKyBtZuMtBBC0RqO7Qx6Q4L9kky7c5+AO6mTbvHPLCDAqN4PamgNzDck+Bp+Du+8IaCPVOhQArf1GbHX7EO0u',
  dekCiphertext:
    'NzNbgraxoCUVEBRb:5E7A2Eh8u0EkqIaCjfwrcQ==:ix0uIHkGp/Y9iamFMrCRlqK1mISX2efshxwV7BzrcmY=',
  kmsKeyId: 'local-dev',
  userId: 'u-legacy',
  exchange: 'okx',
  id: 'acct-legacy',
};
const LEGACY_V2 = {
  credentialsCiphertext:
    '4ByeH37ViG9Nn970:qtujXlyFAbHD2/yXe/8sCw==:3wqQ8Sp4wpwcZpaecKfrIRr42Ab4KqMzLvskX2FbKpZUpgNC6xCPh3t6kQTMNjxCt8CBNd+xPSjhAriywOMoQruSeqBhFaeGknFCbT1qug1bZJzAckUqmO5p8Svp9JQ0hf/Xk9olN6Pjqp/+XXZIivRu',
  dekCiphertext:
    'Xqfm11VhZOx45ifa:OTl8izl6rf8u3haGDi3syQ==:7vV4HvPbG6SBQwBB+fMJNUd034WJr+XaOIJE9hgzgbc=',
  kmsKeyId: 'local-dev',
  userId: 'u-legacy',
  exchange: 'okx',
  id: 'acct-legacy',
};

/**
 * No code can write v1 (static AAD) anymore; hand-seal one in the original
 * format
 */
function sealV1(key: Buffer, plaintext: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(
    Buffer.from('hoko:exchange-credentials:v1'),
  );
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join(':');
}
function legacyV1Row(key: Buffer, userId: string) {
  const dek = randomBytes(32);
  return {
    credentialsCiphertext: sealV1(dek, Buffer.from(JSON.stringify(creds))),
    dekCiphertext: sealV1(key, dek),
    kmsKeyId: 'local-dev',
    userId,
    exchange: 'okx',
    id: 'acct-legacy',
  };
}

const owner = (userId: string, accountId = 'acct-1') => ({
  userId,
  exchange: 'okx',
  accountId,
});
const row = (
  enc: ReturnType<typeof encryptCredentials>,
  userId: string,
  id = 'acct-1',
) => ({
  ...enc,
  userId,
  exchange: 'okx',
  id,
});

describe('stored format compatibility', () => {
  test('a v4 sample decrypts unchanged', () => {
    expect(decryptCredentials<typeof creds>(ringOld, SAMPLE_V4)).toEqual(creds);
  });

  test('after the old key retires, stored rows find the retired key via kmsKeyId and decrypt', () => {
    expect(decryptCredentials<typeof creds>(ringRotating, SAMPLE_V4)).toEqual(
      creds,
    );
  });
});

describe('legacy AAD no longer falls back (#689)', () => {
  test('v3 / v2 / v1 rows throw on decrypt — the fallback is gone, they never silently decrypt again', () => {
    for (const legacy of [
      LEGACY_V3,
      LEGACY_V2,
      legacyV1Row(K_OLD, 'u-legacy'),
    ]) {
      expect(() => decryptCredentials(ringOld, legacy)).toThrow();
    }
  });

  test('rewrapDek throws on legacy-version rows too: they are never rewrapped into a row that "looks normal"', () => {
    expect(() => rewrapDek(ringRotating, LEGACY_V3)).toThrow();
    expect(() => rewrapDek(ringRotating, LEGACY_V2)).toThrow();
  });
});

describe('key selection by kmsKeyId', () => {
  test('new writes use the current key and record the current id in kmsKeyId', () => {
    const enc = encryptCredentials(ringRotating, creds, owner('u1'));
    expect(enc.kmsKeyId).toBe('mk-2026-10');
    expect(
      decryptCredentials<typeof creds>(ringNewOnly, row(enc, 'u1')),
    ).toEqual(creds);
  });

  test('kmsKeyId not in the keyring: throws UnknownMasterKeyError, never tries other keys at random', () => {
    expect(() =>
      decryptCredentials<typeof creds>(ringNewOnly, SAMPLE_V4),
    ).toThrow(UnknownMasterKeyError);
  });

  test('kmsKeyId changed to the id of another key: GCM authentication fails', () => {
    const enc = encryptCredentials(ringRotating, creds, owner('u1'));
    expect(() =>
      decryptCredentials<typeof creds>(ringRotating, {
        ...row(enc, 'u1'),
        kmsKeyId: 'local-dev',
      }),
    ).toThrow();
  });
});

describe('AAD binding unchanged', () => {
  test('ciphertext moved to another user / exchange row cannot be decrypted', () => {
    const enc = encryptCredentials(ringNewOnly, creds, owner('u1'));
    expect(() =>
      decryptCredentials<typeof creds>(ringNewOnly, {
        ...row(enc, 'u2'),
      }),
    ).toThrow();
    expect(() =>
      decryptCredentials<typeof creds>(ringNewOnly, {
        ...row(enc, 'u1'),
        exchange: 'bitget',
      }),
    ).toThrow();
  });

  test('ciphertext moved to another row of the same user and exchange cannot be decrypted (#828, multi-key prerequisite)', () => {
    const enc = encryptCredentials(ringNewOnly, creds, owner('u1', 'acct-A'));
    expect(
      decryptCredentials<typeof creds>(ringNewOnly, row(enc, 'u1', 'acct-A')),
    ).toEqual(creds);
    expect(() =>
      decryptCredentials<typeof creds>(ringNewOnly, row(enc, 'u1', 'acct-B')),
    ).toThrow();
  });
});

describe('rewrapDek (rotation step two)', () => {
  test('rewraps an old-key row to the current key: only DEK and kmsKeyId change, the credential ciphertext stays, decryptable after the old key is removed', () => {
    for (const legacy of [
      SAMPLE_V4,
      row(
        encryptCredentials(ringOld, creds, owner('u2', 'acct-2')),
        'u2',
        'acct-2',
      ),
    ]) {
      const next = rewrapDek(ringRotating, legacy);
      expect(next?.kmsKeyId).toBe('mk-2026-10');
      const moved = { ...legacy, ...next };
      expect(moved.credentialsCiphertext).toBe(legacy.credentialsCiphertext);
      expect(decryptCredentials<typeof creds>(ringNewOnly, moved)).toEqual(
        creds,
      );
    }
  });

  test('already on the current key: returns null (idempotent)', () => {
    const enc = encryptCredentials(ringRotating, creds, owner('u1'));
    expect(rewrapDek(ringRotating, row(enc, 'u1'))).toBe(null);
  });

  test('DEK decrypts but the credential ciphertext is corrupt: throws, never "fixes" the bad row by writing back the outer layer', () => {
    // Swap in another row's credentials ciphertext: the DEK is this row's and
    // unwraps, but the credentials layer doesn't match
    const broken = {
      ...SAMPLE_V4,
      credentialsCiphertext: encryptCredentials(ringOld, creds, owner('x'))
        .credentialsCiphertext,
    };
    expect(() => rewrapDek(ringRotating, broken)).toThrow();
  });

  test('ciphertext moved to a row of another user: throws', () => {
    expect(() =>
      rewrapDek(ringRotating, { ...SAMPLE_V4, userId: 'someone-else' }),
    ).toThrow();
  });
});

describe('keyring configuration', () => {
  test('parseMasterKey accepts only 32 bytes', () => {
    expect(parseMasterKey(b64(K_NEW), 'K')).toEqual(K_NEW);
    expect(() => parseMasterKey(b64(Buffer.alloc(16)), 'K')).toThrow('32 字节');
  });

  test('parseRetiredKeys: empty string = none; format id:base64, comma-separated', () => {
    expect(parseRetiredKeys('').size).toBe(0);
    const m = parseRetiredKeys(` local-dev:${b64(K_OLD)} , mk.1:${b64(K_NEW)}`);
    expect([...m.keys()]).toEqual(['local-dev', 'mk.1']);
    expect(m.get('local-dev')).toEqual(K_OLD);
  });

  test('parseRetiredKeys rejects: missing id, invalid id, duplicate id, wrong length', () => {
    expect(() => parseRetiredKeys(b64(K_OLD))).toThrow();
    expect(() => parseRetiredKeys(`a b:${b64(K_OLD)}`)).toThrow();
    expect(() => parseRetiredKeys(`a:${b64(K_OLD)},a:${b64(K_NEW)}`)).toThrow(
      '重复',
    );
    expect(() => parseRetiredKeys(`a:${b64(Buffer.alloc(8))}`)).toThrow();
  });

  test('buildKeyring: current id also in the retired list → rejected', () => {
    expect(() =>
      buildKeyring({
        currentId: 'local-dev',
        current: K_NEW,
        retired: new Map([['local-dev', K_OLD]]),
      }),
    ).toThrow();
  });

  test('the keyring type exposes only ids, no extra fields', () => {
    const r: MasterKeyring = ringRotating;
    expect(Object.keys(r).sort()).toEqual(['current', 'currentId', 'retired']);
  });
});

describe('keyringConfigIssues (startup validation)', () => {
  const ok = {
    CREDENTIALS_MASTER_KEY: b64(K_NEW),
    KMS_KEY_ID: 'mk-new',
    CREDENTIALS_RETIRED_KEYS: `local-dev:${b64(K_OLD)}`,
  };

  test('valid config has no issues; all-empty (dev derived-key case) has none either', () => {
    expect(keyringConfigIssues(ok)).toEqual([]);
    expect(
      keyringConfigIssues({
        CREDENTIALS_MASTER_KEY: '',
        KMS_KEY_ID: '',
        CREDENTIALS_RETIRED_KEYS: '',
      }),
    ).toEqual([]);
  });

  test('each kind of error lands on its own field', () => {
    const paths = (cfg: typeof ok) =>
      keyringConfigIssues(cfg).map((i) => i.path);
    expect(paths({ ...ok, CREDENTIALS_MASTER_KEY: 'AAAA' })).toEqual([
      'CREDENTIALS_MASTER_KEY',
    ]);
    expect(paths({ ...ok, CREDENTIALS_RETIRED_KEYS: 'nope' })).toEqual([
      'CREDENTIALS_RETIRED_KEYS',
    ]);
    expect(paths({ ...ok, KMS_KEY_ID: 'local-dev' })).toEqual(['KMS_KEY_ID']);
    expect(paths({ ...ok, KMS_KEY_ID: 'has space' })).toEqual(['KMS_KEY_ID']);
  });
});

describe('GCM auth tag fixed at 16 bytes (#680)', () => {
  test('rejects ciphertext with a truncated tag, even when the truncated prefix itself is correct', () => {
    const enc = encryptCredentials(ringNewOnly, creds, owner('u1'));
    const [iv, tag, ct] = enc.credentialsCiphertext.split(':');
    const short = Buffer.from(tag as string, 'base64')
      .subarray(0, 12)
      .toString('base64');
    expect(() =>
      decryptCredentials<typeof creds>(ringNewOnly, {
        ...row(enc, 'u1'),
        credentialsCiphertext: [iv, short, ct].join(':'),
      }),
    ).toThrow('iv / tag length');
  });
});

describe('retiredKeySecretForms (#701)', () => {
  test('unpadded / base64url spellings: both the original literal and the canonical form are present, deduplicated', () => {
    const canonical = b64(K_OLD); // ends with '='
    const unpadded = canonical.replace(/=+$/, '');
    const urlSafe = b64(Buffer.alloc(32, 0xfb))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const forms = retiredKeySecretForms(
      `a:${unpadded}, b:${urlSafe} ,c:${canonical}`,
    );
    expect(forms).toContain(unpadded);
    expect(forms).toContain(canonical);
    expect(forms).toContain(urlSafe);
    expect(forms).toContain(b64(Buffer.alloc(32, 0xfb)));
    expect(new Set(forms).size).toBe(forms.length);
  });

  test('empty string / invalid format: returns an empty array (startup validation rejects separately)', () => {
    expect(retiredKeySecretForms('')).toEqual([]);
    expect(retiredKeySecretForms('no-colon-here')).toEqual([]);
  });
});
