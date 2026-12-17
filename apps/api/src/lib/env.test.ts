import { describe, expect, test } from 'bun:test';
import { hokoEditionEnv } from '@hoko/schemas';
import { envSchema } from './env';

/**
 * Combination guard: combinations whose fields are each valid but which
 * together silently disable a feature must make the schema refuse to start.
 * process.env is the base because the schema has other required fields; only
 * the two under test are changed.
 */
describe('env: combination of WS_MAX_MD_CHANNELS_PER_USER and WS_MAX_SUBSCRIPTIONS (#631 / #654 review)', () => {
  const base = { ...process.env };

  test('per-user market data quota below the per-connection limit → refuses to start, issue on the quota field', () => {
    const r = envSchema.safeParse({
      ...base,
      WS_MAX_SUBSCRIPTIONS: '32',
      WS_MAX_MD_CHANNELS_PER_USER: '16',
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    const issue = r.error.issues.find(
      (i) => i.path[0] === 'WS_MAX_MD_CHANNELS_PER_USER',
    );
    expect(issue?.message).toContain('不能低于');
  });

  test('equal to the per-connection limit is allowed (one fully subscribed tab uses exactly all of it)', () => {
    const r = envSchema.safeParse({
      ...base,
      WS_MAX_SUBSCRIPTIONS: '32',
      WS_MAX_MD_CHANNELS_PER_USER: '32',
    });
    expect(r.success).toBe(true);
  });

  test('both at defaults (32 / 64) is allowed: the defaults themselves must not trip this check', () => {
    const {
      WS_MAX_SUBSCRIPTIONS: _a,
      WS_MAX_MD_CHANNELS_PER_USER: _b,
      ...rest
    } = base;
    const r = envSchema.safeParse(rest);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.WS_MAX_MD_CHANNELS_PER_USER).toBe(64);
      expect(r.data.WS_MAX_SUBSCRIPTIONS).toBe(32);
    }
  });
});

/**
 * A misconfigured master key ring must blow up at startup (#675): api used to
 * validate only on the first encrypt/decrypt, by which time the process was
 * long since serving. The rule's own tests are in @hoko/credential-crypto;
 * this only pins the wiring.
 */
describe('env: master key ring startup validation (#675)', () => {
  const base = { ...process.env };
  const k = (n: number) => Buffer.alloc(32, n).toString('base64');

  test('malformed retired table → refuses to start, issue on CREDENTIALS_RETIRED_KEYS', () => {
    const r = envSchema.safeParse({ ...base, CREDENTIALS_RETIRED_KEYS: k(1) });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.map((i) => i.path[0])).toContain(
      'CREDENTIALS_RETIRED_KEYS',
    );
  });

  test('current id also in the retired table → refuses to start', () => {
    const r = envSchema.safeParse({
      ...base,
      KMS_KEY_ID: 'mk-a',
      CREDENTIALS_RETIRED_KEYS: `mk-a:${k(1)}`,
    });
    expect(r.success).toBe(false);
  });

  test('wrong master key length → refuses to start (in every environment)', () => {
    const r = envSchema.safeParse({
      ...base,
      CREDENTIALS_MASTER_KEY: Buffer.alloc(16).toString('base64'),
    });
    expect(r.success).toBe(false);
  });

  test('error text contains no key material', () => {
    const secret = Buffer.alloc(8, 5).toString('base64');
    const r = envSchema.safeParse({
      ...base,
      CREDENTIALS_RETIRED_KEYS: `old:${secret}`,
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(JSON.stringify(r.error.issues)).not.toContain(secret);
  });

  test('a valid rotation config is allowed', () => {
    const r = envSchema.safeParse({
      ...base,
      KMS_KEY_ID: 'mk-new',
      CREDENTIALS_MASTER_KEY: k(2),
      CREDENTIALS_RETIRED_KEYS: `local-dev:${k(1)}`,
    });
    expect(r.success).toBe(true);
  });
});

describe('env: refuses to start when BUN_CONFIG_VERBOSE_FETCH is on (#682)', () => {
  const base = { ...process.env };
  test.each(['1', 'true', 'curl'])('value %s → rejected', (v) => {
    const r = envSchema.safeParse({ ...base, BUN_CONFIG_VERBOSE_FETCH: v });
    expect(r.success).toBe(false);
  });
  test.each(['', '0', 'false'])('value "%s" → allowed', (v) => {
    const r = envSchema.safeParse({ ...base, BUN_CONFIG_VERBOSE_FETCH: v });
    expect(r.success).toBe(true);
  });
});

describe('env: binding limits for multiple accounts on one exchange (#832)', () => {
  const {
    MAX_ACCOUNTS_PER_EXCHANGE: _a,
    MAX_ACCOUNTS_PER_USER: _b,
    ...base
  } = process.env;

  test('unset and empty both default to 5 / 10 (a key without a value in .env must not fail startup)', () => {
    for (const v of [undefined, '']) {
      const r = envSchema.safeParse({
        ...base,
        MAX_ACCOUNTS_PER_EXCHANGE: v,
        MAX_ACCOUNTS_PER_USER: v,
      });
      expect(r.success).toBe(true);
      if (r.success) {
        expect(r.data.MAX_ACCOUNTS_PER_EXCHANGE).toBe(5);
        expect(r.data.MAX_ACCOUNTS_PER_USER).toBe(10);
      }
    }
  });

  test('given values are used; 0 / negative / fractional refuse to start', () => {
    const r = envSchema.safeParse({
      ...base,
      MAX_ACCOUNTS_PER_EXCHANGE: '3',
      MAX_ACCOUNTS_PER_USER: '20',
    });
    expect(
      r.success && [
        r.data.MAX_ACCOUNTS_PER_EXCHANGE,
        r.data.MAX_ACCOUNTS_PER_USER,
      ],
    ).toEqual([3, 20]);
    for (const bad of ['0', '-1', '2.5']) {
      expect(
        envSchema.safeParse({ ...base, MAX_ACCOUNTS_PER_EXCHANGE: bad })
          .success,
      ).toBe(false);
    }
  });
});

/**
 * AUTH_MODE=local (#895) and the H-1 it must not relax (production
 * fail-closed).
 *
 * The base strips keys from the dev machine's .env that would interfere
 * (the local .env has Privy and the master key configured): each test gives
 * only the keys it tests explicitly; everything else starts "clean".
 */
describe('env: AUTH_MODE (#895) and H-1 production requirements', () => {
  const {
    AUTH_MODE: _m,
    PRIVY_APP_ID: _p1,
    PRIVY_APP_SECRET: _p2,
    PRIVY_VERIFICATION_KEY: _p3,
    VITE_PRIVY_APP_ID: _p4,
    ALLOW_DEV_FALLBACKS: _d,
    TRUST_PROXY: _t,
    HOST: _h,
    NODE_ENV: _n,
    CREDENTIALS_MASTER_KEY: _k,
    KMS_KEY_ID: _kid,
    CREDENTIALS_RETIRED_KEYS: _rk,
    ...clean
  } = process.env;
  const masterKey = Buffer.alloc(32, 7).toString('base64');
  const local = {
    ...clean,
    AUTH_MODE: 'local',
    CREDENTIALS_MASTER_KEY: masterKey,
  };
  const issuesOf = (input: Record<string, string | undefined>) => {
    const r = envSchema.safeParse(input);
    return r.success ? [] : r.error.issues;
  };

  test('defaults to privy; tolerant of case and whitespace; empty means default', () => {
    for (const [v, want] of [
      [undefined, 'privy'],
      ['', 'privy'],
      [' Local ', 'local'],
      ['PRIVY', 'privy'],
    ] as const) {
      const r = envSchema.safeParse({ ...local, AUTH_MODE: v });
      expect(r.success && r.data.AUTH_MODE).toBe(want);
    }
  });

  test('a misspelled value refuses to start instead of silently falling back to privy', () => {
    expect(
      issuesOf({ ...local, AUTH_MODE: 'locl' }).map((i) => i.path[0]),
    ).toContain('AUTH_MODE');
  });

  test('local + loopback → passes; production does not require Privy either', () => {
    for (const HOST of [undefined, '', '127.0.0.1', '::1', 'localhost']) {
      for (const NODE_ENV of ['development', 'production']) {
        const r = envSchema.safeParse({ ...local, HOST, NODE_ENV });
        expect(r.success).toBe(true);
      }
    }
  });

  test('local + non-loopback HOST → refuses to start (same in dev and production)', () => {
    for (const HOST of ['0.0.0.0', '::', '192.168.1.10', 'hoko.example']) {
      for (const NODE_ENV of ['development', 'production']) {
        const issue = issuesOf({ ...local, HOST, NODE_ENV }).find(
          (i) => i.path[0] === 'AUTH_MODE',
        );
        expect(issue?.message).toContain('仅允许环回监听');
      }
    }
  });

  test.each([
    'PRIVY_APP_ID',
    'PRIVY_APP_SECRET',
    'PRIVY_VERIFICATION_KEY',
    'VITE_PRIVY_APP_ID',
  ])(
    'local with %s also set → refuses to start (looks like Privy is in use but nothing is verified)',
    (key) => {
      expect(
        issuesOf({ ...local, [key]: 'x' }).map((i) => i.path[0]),
      ).toContain(key);
    },
  );

  test('local cannot be combined with ALLOW_DEV_FALLBACKS (the other two downgrades must not open with it)', () => {
    const msgs = issuesOf({ ...local, ALLOW_DEV_FALLBACKS: '1' }).map(
      (i) => i.message,
    );
    expect(
      msgs.some((m) =>
        m.includes('AUTH_MODE=local 不可与 ALLOW_DEV_FALLBACKS'),
      ),
    ).toBe(true);
  });

  test('local cannot be combined with TRUST_PROXY (a reverse proxy in front = all public traffic is the owner)', () => {
    const msgs = issuesOf({ ...local, TRUST_PROXY: '1' }).map((i) => i.message);
    expect(
      msgs.some((m) => m.includes('AUTH_MODE=local 不可与 TRUST_PROXY')),
    ).toBe(true);
  });

  test('local without a master key → refuses to start, regardless of NODE_ENV', () => {
    for (const NODE_ENV of ['development', 'production']) {
      expect(
        issuesOf({ ...local, NODE_ENV, CREDENTIALS_MASTER_KEY: '' }).map(
          (i) => i.path[0],
        ),
      ).toContain('CREDENTIALS_MASTER_KEY');
    }
  });

  test('H-1 unchanged: privy mode in production missing Privy / master key → each of the three rejected', () => {
    for (const AUTH_MODE of [undefined, 'privy']) {
      const paths = issuesOf({
        ...clean,
        NODE_ENV: 'production',
        AUTH_MODE,
      }).map((i) => i.path[0]);
      expect(paths).toEqual(
        expect.arrayContaining([
          'PRIVY_APP_ID',
          'PRIVY_APP_SECRET',
          'CREDENTIALS_MASTER_KEY',
        ]),
      );
    }
  });

  test('H-1 unchanged: privy mode in production fully configured → passes; ALLOW_DEV_FALLBACKS on → rejected', () => {
    const prod = {
      ...clean,
      NODE_ENV: 'production',
      PRIVY_APP_ID: 'app',
      PRIVY_APP_SECRET: 'secret',
      CREDENTIALS_MASTER_KEY: masterKey,
    };
    expect(envSchema.safeParse(prod).success).toBe(true);
    expect(
      issuesOf({ ...prod, ALLOW_DEV_FALLBACKS: '1' }).map((i) => i.message),
    ).toContain('生产环境禁止开启 ALLOW_DEV_FALLBACKS');
  });

  test('in privy mode, existing HOST / TRUST_PROXY / Privy key combinations are unaffected by the local rules', () => {
    const r = envSchema.safeParse({
      ...clean,
      HOST: '0.0.0.0',
      TRUST_PROXY: '1',
      PRIVY_APP_ID: 'app',
      VITE_PRIVY_APP_ID: 'app',
    });
    expect(r.success).toBe(true);
  });
});

/**
 * Broker codes (#892): same test set as apps/engine/src/lib/env.test.ts — the
 * defaults come from one place in @hoko/exchange-adapters; if either side
 * isn't wired up, the same user's orders end up half with the code and half
 * without. The base process.env already has the local .env values injected by
 * loadRootDotenv, so "unset" must delete them first.
 */
describe('env: BROKER_CODE_* unset / empty falls back to the default, a set value overrides (#892)', () => {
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

  test('set to empty / whitespace → also falls back to the Hoko default code (changed 2026-10-14: empty no longer disables attribution)', () => {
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

  test('set → overrides; an OKX code violating the tag rules refuses to start', () => {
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
 * Build edition (#893): same test set as apps/engine/src/lib/env.test.ts.
 * Unset / empty string falls back to the seam default (cloud in the private
 * repo), explicit oss / cloud takes effect, any other value refuses to start
 * — if a one-letter typo silently fell back to the default, open-source
 * edition orders would go out under the hosted edition's prefix.
 */
describe('env: HOKO_EDITION (#893)', () => {
  const { HOKO_EDITION: _e, ...unset } = process.env;

  // The default comes from the seam (cloud in the private repo, oss in the
  // exported public edition; both run this since #903), not hardcoded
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

/**
 * A dedicated MCP host without the web origin would send every OAuth user
 * to the dev default http://localhost:5173/oauth/consent (#2212 review)
 */
describe('env: PUBLIC_MCP_ORIGIN needs PUBLIC_WEB_ORIGIN (#2187)', () => {
  const { PUBLIC_WEB_ORIGIN: _w, PUBLIC_MCP_ORIGIN: _m, ...base } = process.env;

  test('MCP host set, web origin unset → refuses to start, issue on PUBLIC_WEB_ORIGIN', () => {
    const r = envSchema.safeParse({
      ...base,
      PUBLIC_MCP_ORIGIN: 'https://mcp.hoko.finance',
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.some((i) => i.path[0] === 'PUBLIC_WEB_ORIGIN')).toBe(
      true,
    );
  });

  test('both set → ok, trailing slashes trimmed', () => {
    const r = envSchema.safeParse({
      ...base,
      PUBLIC_MCP_ORIGIN: 'https://mcp.hoko.finance/',
      PUBLIC_WEB_ORIGIN: 'https://app.hoko.finance/',
    });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.PUBLIC_MCP_ORIGIN).toBe('https://mcp.hoko.finance');
    expect(r.data.PUBLIC_WEB_ORIGIN).toBe('https://app.hoko.finance');
  });

  test('neither set → ok (same-host layout on the dev web)', () => {
    const r = envSchema.safeParse(base);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.PUBLIC_WEB_ORIGIN).toBe('');
    expect(r.data.PUBLIC_MCP_ORIGIN).toBe('');
  });
});
