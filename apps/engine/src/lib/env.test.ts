import { describe, expect, test } from 'bun:test';
import { hokoEditionEnv } from '@hoko/schemas';
import { envSchema } from './env';

/**
 * engine and api read the same master-key variables; a misconfiguration must
 * likewise be rejected at startup (#675). The rule's cases live in
 * @hoko/credential-crypto; this only pins that engine's side is wired up.
 */
describe('engine env: master keyring startup validation (#675)', () => {
  const base = { ...process.env };
  const k = (n: number) => Buffer.alloc(32, n).toString('base64');

  test('malformed retired-key table → refuses to start', () => {
    const r = envSchema.safeParse({ ...base, CREDENTIALS_RETIRED_KEYS: k(1) });
    expect(r.success).toBe(false);
  });

  test('allows a valid rotation config', () => {
    const r = envSchema.safeParse({
      ...base,
      KMS_KEY_ID: 'mk-new',
      CREDENTIALS_MASTER_KEY: k(2),
      CREDENTIALS_RETIRED_KEYS: `local-dev:${k(1)}`,
    });
    expect(r.success).toBe(true);
  });
});

describe('engine env: refuses to start when BUN_CONFIG_VERBOSE_FETCH is on (#682)', () => {
  const base = { ...process.env };
  test('curl → refused; 0 → allowed', () => {
    expect(
      envSchema.safeParse({ ...base, BUN_CONFIG_VERBOSE_FETCH: 'curl' })
        .success,
    ).toBe(false);
    expect(
      envSchema.safeParse({ ...base, BUN_CONFIG_VERBOSE_FETCH: '0' }).success,
    ).toBe(true);
  });
});

/**
 * Broker code tri-state (#892): same cases as apps/api/src/lib/env.test.ts —
 * the default comes from one place, @hoko/exchange-adapters; if either side
 * isn't wired up, half of one user's orders carry the code and half don't.
 * The base process.env already has the local .env values loaded by
 * loadRootDotenv, so "unset" has to delete them first.
 */
describe('engine env: BROKER_CODE_* unset / empty falls back to the default, a set value overrides (#892)', () => {
  const {
    BROKER_CODE_OKX: _o,
    BROKER_CODE_BITGET: _b,
    BROKER_CODE_DERIBIT: _d,
    ...unset
  } = process.env;

  test('unset → Hoko default code (Deribit has no default code)', () => {
    const e = envSchema.parse(unset);
    expect(e.BROKER_CODE_OKX).toBe('3ff944e01c2bBCDE');
    expect(e.BROKER_CODE_BITGET).toBe('eer21');
    expect(e.BROKER_CODE_DERIBIT).toBe('');
  });

  test('set to empty / whitespace → also falls back to the Hoko default code (changed 2026-10-14: empty no longer turns attribution off)', () => {
    const e = envSchema.parse({
      ...unset,
      BROKER_CODE_OKX: '',
      BROKER_CODE_BITGET: '  ',
      BROKER_CODE_DERIBIT: '',
    });
    expect(e.BROKER_CODE_OKX).toBe('3ff944e01c2bBCDE');
    expect(e.BROKER_CODE_BITGET).toBe('eer21');
    expect(e.BROKER_CODE_DERIBIT).toBe('');
  });

  test('set value → overrides; an OKX code that breaks the tag rules refuses to start', () => {
    const e = envSchema.parse({
      ...unset,
      BROKER_CODE_OKX: 'mine123',
      BROKER_CODE_BITGET: 'bg1',
      BROKER_CODE_DERIBIT: 'drb',
    });
    expect(e.BROKER_CODE_OKX).toBe('mine123');
    expect(e.BROKER_CODE_BITGET).toBe('bg1');
    expect(e.BROKER_CODE_DERIBIT).toBe('drb');
    expect(
      envSchema.safeParse({ ...unset, BROKER_CODE_OKX: 'bad-code' }).success,
    ).toBe(false);
  });
});

/**
 * Build edition (#893): same cases as apps/api/src/lib/env.test.ts. Unset /
 * empty falls back to the seam default (cloud in the private repo); explicit
 * oss / cloud take effect; anything else refuses to start — if a one-letter
 * typo silently fell back to the default, open-source edition orders would go
 * out under the hosted edition's prefix.
 */
describe('engine env: HOKO_EDITION (#893)', () => {
  const { HOKO_EDITION: _e, ...unset } = process.env;

  // Default comes from the seam (cloud in the private repo, oss in the
  // exported public edition; both run this since #903), not hard-coded
  const seamDefault = hokoEditionEnv().parse(undefined);

  test('unset / empty string → seam default', () => {
    expect(['cloud', 'oss']).toContain(seamDefault);
    expect(envSchema.parse(unset).HOKO_EDITION).toBe(seamDefault);
    expect(envSchema.parse({ ...unset, HOKO_EDITION: '' }).HOKO_EDITION).toBe(
      seamDefault,
    );
  });

  test('explicit oss / cloud takes effect; unknown values refuse to start', () => {
    expect(
      envSchema.parse({ ...unset, HOKO_EDITION: 'oss' }).HOKO_EDITION,
    ).toBe('oss');
    expect(
      envSchema.parse({ ...unset, HOKO_EDITION: 'cloud' }).HOKO_EDITION,
    ).toBe('cloud');
    expect(
      envSchema.safeParse({ ...unset, HOKO_EDITION: 'cluod' }).success,
    ).toBe(false);
  });
});
