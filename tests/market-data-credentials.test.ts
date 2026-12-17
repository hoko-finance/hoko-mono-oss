/**
 * Users' own market-data source keys (#2282): **real-database integration**
 * for api's storage — save → read back (never the key) → load for a vendor
 * call → replace → delete, the per-class choice, ownership, and the
 * ciphertext's binding to its row. The DB group skips when the database is
 * unreachable; red outright under `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: the save rests on the (user, provider) unique index
 * and on sealing for the id of the row it finally lands in — a fake store
 * would test neither.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { putMarketDataCredentials } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'market-data-credentials',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '行情数据源 Key（#2282）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000002282';
const OTHER = '00000000-0000-4000-8000-000000012282';

type Lib = typeof import('../apps/api/src/lib/market-data/credentials');
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER]) {
    // Cascades take both tables with the user
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

const alpacaKey = {
  keyId: 'PKTEST00002282ABCD',
  secretKey: 'sEcReT2282sEcReT2282',
};
const massiveKey = { apiKey: 'mAsSiVe2282KeyWXYZ' };
const alpaca = putMarketDataCredentials.parse({
  provider: 'alpaca',
  credentials: alpacaKey,
});
const massive = putMarketDataCredentials.parse({
  provider: 'massive',
  credentials: massiveKey,
});

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:market-data-2282' },
      { id: OTHER, privyDid: 'test:market-data-2282-other' },
    ),
  );
  lib = await import('../apps/api/src/lib/market-data/credentials');
});

afterAll(async () => {
  await cleanup();
});

describe.skipIf(!DB_UP)('market-data credentials (#2282)', () => {
  test('nothing stored: both providers unconfigured, no routing', async () => {
    expect(await lib.readMarketDataSettings(USER)).toEqual({
      providers: [
        {
          provider: 'alpaca',
          configured: false,
          keyHint: null,
          verifiedAt: null,
          entitlements: {},
        },
        {
          provider: 'massive',
          configured: false,
          keyHint: null,
          verifiedAt: null,
          entitlements: {},
        },
      ],
      routing: {},
      yahoo: { enabled: false },
    });
    expect(await lib.loadMarketDataCredentials(USER, 'alpaca')).toBeNull();
  });

  test('Yahoo switch (#2318): off by default, on and off again, routing kept', async () => {
    await lib.saveMarketDataRouting(USER, { index: 'yahoo' });
    expect((await lib.readMarketDataSettings(USER)).yahoo).toEqual({
      enabled: false,
    });
    await lib.saveMarketDataYahoo(USER, true);
    const on = await lib.readMarketDataSettings(USER);
    expect(on.yahoo).toEqual({ enabled: true });
    expect(on.routing).toEqual({ index: 'yahoo' });
    // A routing save doesn't touch the switch, nor the switch the routing
    await lib.saveMarketDataRouting(USER, { forex: 'yahoo' });
    expect((await lib.readMarketDataSettings(USER)).yahoo.enabled).toBe(true);
    await lib.saveMarketDataYahoo(USER, false);
    const off = await lib.readMarketDataSettings(USER);
    expect(off.yahoo).toEqual({ enabled: false });
    expect(off.routing).toEqual({ forex: 'yahoo' });
    await lib.saveMarketDataRouting(USER, {});
  });

  test('save → settings show the hint only; load returns the plaintext', async () => {
    const at = new Date('2026-12-15T08:00:00.000Z');
    await lib.saveMarketDataCredentials(USER, alpaca, at, {
      stock: true,
      etf: true,
    });
    const settings = await lib.readMarketDataSettings(USER);
    expect(settings.providers[0]).toEqual({
      provider: 'alpaca',
      configured: true,
      keyHint: 'ABCD',
      verifiedAt: at.toISOString(),
      entitlements: { stock: true, etf: true },
    });
    // Neither half of the key anywhere in what the settings page reads
    const text = JSON.stringify(settings);
    expect(text).not.toContain(alpacaKey.keyId);
    expect(text).not.toContain('sEcReT2282');

    expect(await lib.loadMarketDataCredentials(USER, 'alpaca')).toEqual(
      alpacaKey,
    );
    // Stored as ciphertext, not plaintext
    const [row] = await conn().execute<{ c: string }>(
      sql`select credentials_ciphertext as c from hoko.market_data_credentials
           where user_id = ${USER} and provider = 'alpaca'`,
    );
    expect(row?.c).not.toContain('sEcReT2282');
  });

  test('saving again replaces the key in the same row', async () => {
    const before = await conn().execute<{ id: string }>(
      sql`select id from hoko.market_data_credentials
           where user_id = ${USER} and provider = 'alpaca'`,
    );
    const nextKey = {
      keyId: 'PKTEST00002282EFGH',
      secretKey: 'another2282secret',
    };
    await lib.saveMarketDataCredentials(
      USER,
      putMarketDataCredentials.parse({
        provider: 'alpaca',
        credentials: nextKey,
      }),
    );
    const after = await conn().execute<{ id: string }>(
      sql`select id from hoko.market_data_credentials
           where user_id = ${USER} and provider = 'alpaca'`,
    );
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(await lib.loadMarketDataCredentials(USER, 'alpaca')).toEqual(
      nextKey,
    );
    expect((await lib.readMarketDataSettings(USER)).providers[0]?.keyHint).toBe(
      'EFGH',
    );
  });

  test('concurrent first saves: one row, and it decrypts', async () => {
    await Promise.all([
      lib.saveMarketDataCredentials(OTHER, massive),
      lib.saveMarketDataCredentials(OTHER, massive),
      lib.saveMarketDataCredentials(OTHER, massive),
    ]);
    const rows = await conn().execute<{ n: number }>(
      sql`select count(*)::int as n from hoko.market_data_credentials
           where user_id = ${OTHER} and provider = 'massive'`,
    );
    expect(rows[0]?.n).toBe(1);
    expect(await lib.loadMarketDataCredentials(OTHER, 'massive')).toEqual(
      massiveKey,
    );
  });

  test("a user never reads another's key", async () => {
    expect(await lib.loadMarketDataCredentials(USER, 'massive')).toBeNull();
    expect(
      (await lib.readMarketDataSettings(USER)).providers[1]?.configured,
    ).toBe(false);
  });

  test('ciphertext moved to another user does not decrypt', async () => {
    // Copy OTHER's sealed Massive key onto a Massive row of USER's
    await conn().execute(
      sql`insert into hoko.market_data_credentials
            (id, user_id, provider, credentials_ciphertext, dek_ciphertext,
             kms_key_id, key_hint, verified_at)
          select gen_random_uuid(), ${USER}, provider, credentials_ciphertext,
                 dek_ciphertext, kms_key_id, key_hint, verified_at
            from hoko.market_data_credentials
           where user_id = ${OTHER} and provider = 'massive'`,
    );
    await expect(
      lib.loadMarketDataCredentials(USER, 'massive'),
    ).rejects.toThrow();
    expect(await lib.deleteMarketDataCredentials(USER, 'massive')).toBe(true);
  });

  test('routing: saved, read back, replaced; delete clears only the key', async () => {
    await lib.saveMarketDataRouting(USER, { stock: 'massive' });
    expect((await lib.readMarketDataSettings(USER)).routing).toEqual({
      stock: 'massive',
    });
    await lib.saveMarketDataRouting(USER, { etf: 'alpaca' });
    expect((await lib.readMarketDataSettings(USER)).routing).toEqual({
      etf: 'alpaca',
    });

    expect(await lib.deleteMarketDataCredentials(USER, 'alpaca')).toBe(true);
    expect(await lib.deleteMarketDataCredentials(USER, 'alpaca')).toBe(false);
    const after = await lib.readMarketDataSettings(USER);
    expect(after.providers[0]?.configured).toBe(false);
    expect(after.routing).toEqual({ etf: 'alpaca' });
  });

  test('entitlements (#2311): saved with the key, noted per class, replaced by a re-save', async () => {
    const plan = async () =>
      (await lib.readMarketDataSettings(USER)).providers.find(
        (p) => p.provider === 'massive',
      )?.entitlements;
    const first = new Date('2026-12-15T08:00:00.000Z');
    await lib.saveMarketDataCredentials(USER, massive, first, {
      forex: true,
    });
    expect(await plan()).toEqual({ forex: true });
    // A 403 on indices, then a first futures success: each its own key,
    // the other classes untouched
    await lib.noteMarketDataEntitlement(USER, 'massive', 'index', false, first);
    await lib.noteMarketDataEntitlement(
      USER,
      'massive',
      'futures',
      true,
      first,
    );
    expect(await plan()).toEqual({ forex: true, index: false, futures: true });
    await lib.noteMarketDataEntitlement(USER, 'massive', 'index', true, first);
    expect(await plan()).toEqual({ forex: true, index: true, futures: true });
    // A new key: a new plan, nothing carried over from the old one
    const second = new Date('2026-12-15T08:00:05.000Z');
    await lib.saveMarketDataCredentials(USER, massive, second, {
      index: false,
    });
    expect(await plan()).toEqual({ index: false });
    // No row (key deleted meanwhile): noting is a no-op, not an insert
    const nobody = '00000000-0000-4000-8000-000000022282';
    await lib.noteMarketDataEntitlement(
      nobody,
      'massive',
      'index',
      false,
      second,
    );
    const rows = await conn().execute<{ n: number }>(
      sql`select count(*)::int as n from hoko.market_data_credentials
           where user_id = ${nobody}`,
    );
    expect(rows[0]?.n).toBe(0);
  });

  test('per-ticker entitlements (#2311): an index noted alone, the class derived, other keys kept', async () => {
    const plan = async () =>
      (await lib.readMarketDataSettings(USER)).providers.find(
        (p) => p.provider === 'massive',
      )?.entitlements;
    const { indexClassFlag } = await import(
      '../apps/api/src/lib/market-data/entitlements'
    );
    const savedAt = new Date('2026-12-15T09:00:00.000Z');
    await lib.saveMarketDataCredentials(USER, massive, savedAt, {
      forex: true,
      tickers: { 'index:SPX': false },
    });
    // SPX refused alone: the class stays unknown (others not asked yet)
    expect((await plan())?.index).toBeUndefined();
    await lib.noteMarketDataTickerEntitlement(
      USER,
      'massive',
      'index',
      'NDX',
      true,
      indexClassFlag,
      savedAt,
    );
    expect(await plan()).toEqual({
      forex: true,
      index: true,
      tickers: { 'index:SPX': false, 'index:NDX': true },
    });
    // NDX later refused, everything else too: the class is refused
    for (const t of ['NDX', 'COMP', 'DJI', 'RUT', 'VIX']) {
      await lib.noteMarketDataTickerEntitlement(
        USER,
        'massive',
        'index',
        t,
        false,
        indexClassFlag,
        savedAt,
      );
    }
    expect((await plan())?.index).toBe(false);
    expect((await plan())?.forex).toBe(true);
  });

  test("a note earned by a replaced key is dropped (#2315 review): the old key's refusal never lands on the new one", async () => {
    const plan = async () =>
      (await lib.readMarketDataSettings(USER)).providers.find(
        (p) => p.provider === 'massive',
      );
    const { indexClassFlag } = await import(
      '../apps/api/src/lib/market-data/entitlements'
    );
    const oldKeyAt = new Date('2026-12-15T10:00:00.000Z');
    await lib.saveMarketDataCredentials(USER, massive, oldKeyAt, {});
    // What a request reads before its vendor call: the key's version, as
    // the settings give it (the round trip through the ISO string is the
    // one `service.ts` makes)
    const asRead = new Date((await plan())?.verifiedAt ?? '');
    expect(asRead).toEqual(oldKeyAt);

    // The user saves a paid key while that call is still out…
    const newKeyAt = new Date('2026-12-15T10:00:07.000Z');
    await lib.saveMarketDataCredentials(USER, massive, newKeyAt, {
      forex: true,
      index: true,
    });
    // …then the old key's 403s come back
    await lib.noteMarketDataEntitlement(
      USER,
      'massive',
      'forex',
      false,
      asRead,
    );
    await lib.noteMarketDataTickerEntitlement(
      USER,
      'massive',
      'index',
      'SPX',
      false,
      indexClassFlag,
      asRead,
    );
    expect((await plan())?.entitlements).toEqual({ forex: true, index: true });

    // The same answers about the key now in place do land
    await lib.noteMarketDataEntitlement(
      USER,
      'massive',
      'forex',
      false,
      newKeyAt,
    );
    await lib.noteMarketDataTickerEntitlement(
      USER,
      'massive',
      'index',
      'SPX',
      false,
      indexClassFlag,
      newKeyAt,
    );
    // (the index flag follows its tickers: SPX refused alone = unknown)
    expect((await plan())?.entitlements).toEqual({
      forex: false,
      tickers: { 'index:SPX': false },
    });
  });

  test('a stray entitlements value reads as unknown', async () => {
    await lib.saveMarketDataCredentials(USER, massive, new Date());
    await conn().execute(
      sql`update hoko.market_data_credentials set entitlements = '{"index":"no"}'
           where user_id = ${USER} and provider = 'massive'`,
    );
    const p = (await lib.readMarketDataSettings(USER)).providers.find(
      (x) => x.provider === 'massive',
    );
    expect(p?.entitlements).toEqual({});
  });

  test('a stored routing that no longer validates reads as none', async () => {
    await conn().execute(
      sql`update hoko.market_data_settings
             set routing = '{"forex":"alpaca"}'::jsonb
           where user_id = ${USER}`,
    );
    expect((await lib.readMarketDataSettings(USER)).routing).toEqual({});
  });
});
