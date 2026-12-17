import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  ExchangeUnavailableError,
  type PrivateTradingClient,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Funding ledger coverage (#1285), on a real DB: the review sums bills only
 * inside `exchange_accounts.funding_covered_*`, so the funding sync may
 * extend it **only after a complete read**. A read cut at the adapter's
 * page cap still stores its rows (the ledger is useful) but claims nothing.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'funding-coverage',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '资金费流水覆盖区间的真库用例',
});

const USER = '00000000-0000-4000-8000-000000128501';
const ACC = '00000000-0000-4000-8000-000000128502';

type Lib = {
  funding: typeof import('../apps/api/src/lib/funding-payments');
  crypto: typeof import('../apps/api/src/lib/crypto');
  schema: typeof import('../packages/db/src/schema');
};
let lib: Lib;

function conn(): NonNullable<typeof db> {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.funding_payments where exchange_account_id = ${ACC}`,
  );
  await db.execute(sql`delete from hoko.exchange_accounts where id = ${ACC}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function account() {
  const [a] = await conn()
    .select()
    .from(lib.schema.exchangeAccounts)
    .where(sql`id = ${ACC}`);
  if (!a) throw new Error('fixture account missing');
  return a;
}

const payment = (id: string, ts: number) => ({
  ref: {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-PERP',
  },
  recordId: id,
  amount: '-0.01',
  currency: 'USDT',
  ts,
});

describe.skipIf(!DB_UP)('funding ledger coverage (#1285)', () => {
  beforeAll(async () => {
    lib = {
      funding: await import('../apps/api/src/lib/funding-payments'),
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
        privyDid: 'test:funding-coverage',
        termsVersion: '2026-08-10',
      }),
    );
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id)
      values (${ACC}, ${USER}, 'okx', 'active', false,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId})`);
  });
  afterAll(cleanup);

  test('a read cut at the page cap stores its rows but leaves coverage empty', async () => {
    const asked: (boolean | undefined)[] = [];
    const client = {
      getFundingHistory: async (p: { strict?: boolean }) => {
        asked.push(p.strict);
        if (p.strict) {
          throw new ExchangeUnavailableError('okx', 'cut', {
            code: 'funding_truncated',
          });
        }
        return [payment('cut-1', Date.now() - 3_600_000)];
      },
    } as unknown as PrivateTradingClient;
    await lib.funding.syncFundingPayments(await account(), client);
    expect(asked).toEqual([true, undefined]);
    const a = await account();
    expect(a.fundingCoveredFrom).toBeNull();
    expect(a.fundingCoveredTo).toBeNull();
    const n = await conn().execute(sql`
      select count(*)::int as n from hoko.funding_payments
       where exchange_account_id = ${ACC}`);
    expect([...n][0]?.n).toBe(1);
  });

  test('a complete read — even an empty one — covers [now − 7d, now − lag]', async () => {
    // Fresh process state for this account: past the hourly throttle
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 3_600_000;
    try {
      const client = {
        getFundingHistory: async () => [],
      } as unknown as PrivateTradingClient;
      const acct = await account();
      const t0 = Date.now();
      await lib.funding.syncFundingPayments(acct, client);
      const t1 = Date.now();
      const a = await account();
      const from = a.fundingCoveredFrom?.getTime() ?? 0;
      const to = a.fundingCoveredTo?.getTime() ?? 0;
      // Same read instant on both ends
      expect(to - from).toBe(
        7 * 86_400_000 - lib.funding.FUNDING_BOOKING_LAG_MS,
      );
      expect(to).toBeGreaterThanOrEqual(
        t0 - lib.funding.FUNDING_BOOKING_LAG_MS,
      );
      expect(to).toBeLessThanOrEqual(t1 - lib.funding.FUNDING_BOOKING_LAG_MS);
    } finally {
      Date.now = realNow;
    }
  });
});
