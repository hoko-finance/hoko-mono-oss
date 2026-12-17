import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import type {
  PositionHistoryRecord,
  PrivateTradingClient,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Storage semantics of exchange_position_history (#1284), on a real DB.
 *
 * The one thing that must hold: a record **changes after it first appears**
 * (OKX lists a still-open position as type=1 on its first partial close and
 * rewrites the same posId+cTime to type=2 on the last, with fee / funding
 * still moving), so the write is an upsert where the exchange's update time
 * decides — newer or equal overwrites, older never does. insert-ignore (the
 * funding_payments way) would freeze the first reading forever.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'exchange-position-history',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '交易所历史仓位落库的真库用例',
});

const USER = '00000000-0000-4000-8000-000000128401';
const ACC = '00000000-0000-4000-8000-000000128402';
const KEY = '4048594264708730881:1793159911493';

type Lib = {
  eph: typeof import('../apps/api/src/lib/exchange-position-history');
  crypto: typeof import('../apps/api/src/lib/crypto');
  schema: typeof import('../packages/db/src/schema');
};
let lib: Lib;

function conn(): NonNullable<typeof db> {
  if (!db) throw new Error('db unavailable');
  return db;
}

const base: PositionHistoryRecord = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'EPH1284-USDT-PERP' },
  recordKey: KEY,
  side: 'long',
  marginMode: 'cross',
  closed: false,
  openedAt: 1793159911493,
  updatedAt: 1793159920000,
  openQuantity: '0.002',
  closedQuantity: '0.001',
  pnl: '-0.0005',
  fee: '-0.002',
  funding: '0',
  currency: 'USDT',
};

const account = {
  id: ACC,
  userId: USER,
  exchange: 'okx' as const,
  simulated: true,
};
const row = (r: PositionHistoryRecord) => {
  const out = lib.eph.positionHistoryRow(account, r);
  if (!out) throw new Error('unmappable fixture');
  return out;
};

async function stored() {
  const rows = await conn().execute<{
    closed: boolean;
    funding: string;
    fee: string;
    closed_quantity: string | null;
    exchange_updated_at: Date;
  }>(sql`
    select closed, funding::text, fee::text, closed_quantity::text,
           exchange_updated_at
      from hoko.exchange_position_history
     where exchange_account_id = ${ACC} and record_key = ${KEY}`);
  return [...rows];
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.exchange_position_history where exchange_account_id = ${ACC}`,
  );
  await db.execute(sql`delete from hoko.exchange_accounts where id = ${ACC}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

describe.skipIf(!DB_UP)('exchange_position_history upsert (#1284)', () => {
  beforeAll(async () => {
    lib = {
      eph: await import('../apps/api/src/lib/exchange-position-history'),
      crypto: await import('../apps/api/src/lib/crypto'),
      schema: await import('../packages/db/src/schema'),
    };
    await cleanup();
    const enc = lib.crypto.encryptCredentials(
      { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
      { userId: USER, exchange: 'okx', accountId: ACC },
    );
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:exchange-position-history',
        termsVersion: '2026-08-10',
      }),
    );
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id)
      values (${ACC}, ${USER}, 'okx', 'active', true,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId})
    `);
  });
  afterAll(cleanup);

  test('sync stores what the client returns, full retention first, then throttled', async () => {
    const calls: number[] = [];
    const client = {
      getPositionHistory: async ({ since }: { since: number }) => {
        calls.push(since);
        return [base];
      },
    } as unknown as PrivateTradingClient;
    const [acct] = await conn()
      .select()
      .from(lib.schema.exchangeAccounts)
      .where(sql`id = ${ACC}`);
    if (!acct) throw new Error('fixture account missing');
    const t0 = Date.now();
    await lib.eph.syncExchangePositionHistory(acct, client);
    await lib.eph.syncExchangePositionHistory(acct, client);
    expect(calls).toHaveLength(1);
    expect(t0 - (calls[0] as number)).toBeGreaterThanOrEqual(89 * 86_400_000);
    const [r] = await stored();
    expect(r?.closed).toBe(false);
    expect(r?.closed_quantity).toBe('0.001');
  });

  test('type=1 → type=2: the later reading overwrites the same row', async () => {
    await lib.eph.upsertPositionHistory([
      row({
        ...base,
        closed: true,
        updatedAt: base.updatedAt + 5_000,
        closedQuantity: '0.002',
        fee: '-0.004',
        funding: '-0.0123',
      }),
    ]);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      closed: true,
      closed_quantity: '0.002',
      fee: '-0.004',
      funding: '-0.0123',
    });
  });

  test('an older reading never overwrites a newer one', async () => {
    await lib.eph.upsertPositionHistory([row(base)]);
    const [r] = await stored();
    expect(r?.closed).toBe(true);
    expect(r?.funding).toBe('-0.0123');
  });

  test('an equal update time does overwrite (a fixed mapping heals stored rows)', async () => {
    await lib.eph.upsertPositionHistory([
      row({
        ...base,
        closed: true,
        updatedAt: base.updatedAt + 5_000,
        closedQuantity: '0.002',
        fee: '-0.004',
        funding: '-0.0124',
      }),
    ]);
    const [r] = await stored();
    expect(r?.funding).toBe('-0.0124');
  });

  test('a batch read with the old Key is dropped once the account was rebound', async () => {
    const [acct] = await conn()
      .select()
      .from(lib.schema.exchangeAccounts)
      .where(sql`id = ${ACC}`);
    if (!acct) throw new Error('fixture account missing');
    // The rebind lands while the pull is in flight
    await conn().execute(sql`
      update hoko.exchange_accounts
         set credentials_ciphertext = ${`${acct.credentialsCiphertext}x`}
       where id = ${ACC}`);
    const ok = await lib.eph.storePositionHistoryIfUnchanged(acct, [
      row({ ...base, recordKey: 'old-env:1' }),
    ]);
    expect(ok).toBe(false);
    const n = await conn().execute(sql`
      select count(*)::int as n from hoko.exchange_position_history
       where exchange_account_id = ${ACC} and record_key = 'old-env:1'`);
    expect([...n][0]?.n).toBe(0);
    // Same row, unchanged Key → stored
    const [fresh] = await conn()
      .select()
      .from(lib.schema.exchangeAccounts)
      .where(sql`id = ${ACC}`);
    if (!fresh) throw new Error('fixture account missing');
    expect(
      await lib.eph.storePositionHistoryIfUnchanged(fresh, [
        row({ ...base, recordKey: 'new-env:1' }),
      ]),
    ).toBe(true);
  });

  test('rebind reset: the next sync pulls the whole retention again, throttle or not', async () => {
    const calls: number[] = [];
    const client = {
      getPositionHistory: async ({ since }: { since: number }) => {
        calls.push(since);
        return [];
      },
    } as unknown as PrivateTradingClient;
    const [acct] = await conn()
      .select()
      .from(lib.schema.exchangeAccounts)
      .where(sql`id = ${ACC}`);
    if (!acct) throw new Error('fixture account missing');
    // Still inside the throttle from the first test
    await lib.eph.syncExchangePositionHistory(acct, client);
    expect(calls).toHaveLength(0);
    lib.eph.resetPositionHistorySync(ACC);
    const t0 = Date.now();
    await lib.eph.syncExchangePositionHistory(acct, client);
    expect(calls).toHaveLength(1);
    expect(t0 - (calls[0] as number)).toBeGreaterThanOrEqual(89 * 86_400_000);
  });
});
