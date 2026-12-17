/**
 * #1515: two of the four close-pipeline asymmetries #1490 recorded, driven
 * through the engine's real writers (placeSell / placePerpCloseOrder: local
 * pending row → place → catch) on a real DB. The group skips when the DB is
 * unreachable and goes red under `REQUIRE_TEST_INFRA=1`.
 *
 * 1. An option close refused for the exchange's price band
 *    (PRICE_OUT_OF_RANGE: OKX 51006, Deribit 10005 / 10007) is a hard retry
 *    under a new generation, like the perp limit close since #1497 — it used
 *    to be retriable:false, writing the tp/sl leg failed on the first try.
 *    Red line: other explicit rejects stay non-retriable.
 * 2. Template attribution on close orders follows one rule for both markets
 *    (attributionSourceOf): tp / sl legs with a source order inherit,
 *    timed_close never does — the perp writer used to inherit on any row with
 *    a source order.
 * 3. Both writers record a close as `reduce_only = true`, whether or not the
 *    exchange takes the flag — the option writer used to leave it false.
 *
 * The private client is a fake passed straight in; no exchange is contacted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  InvalidOrderError,
  type PrivateTradingClient,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'close-pipeline-asymmetries',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '平仓管线两侧不对称（#1515）的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000151501';
const ACC = '00000000-0000-4000-8000-000000151502';
const TEMPLATE = '00000000-0000-4000-8000-000000151503';
const SOURCE_ORDER = '00000000-0000-4000-8000-000000151504';
const COND_ID = '00000000-0000-4000-8000-000000151505';
const OPTION = 'BTC-USD-261225-100000-C';
const PERP = 'BTC-USDT-SWAP';

type Lib = {
  executor: typeof import('../apps/engine/src/conditional-orders/executor');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const table of ['orders', 'tpsl_templates', 'exchange_accounts']) {
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  const enc = lib.crypto.encryptCredentials(
    { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
    { userId: USER, exchange: 'okx', accountId: ACC },
  );
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:close-pipeline-asymmetries',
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
  await conn().execute(sql`
    insert into hoko.tpsl_templates (id, user_id, name, scope, mode, adhoc)
    values (${TEMPLATE}::uuid, ${USER}::uuid, 'strategy', 'perp', 'all', false)
  `);
  // The opening order the legs hang off, carrying the strategy attribution
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, client_order_id, side, type, quantity, status, template_id,
       template_version)
    values (${SOURCE_ORDER}, ${USER}, ${ACC}, 'okx', true, 'perp', ${PERP},
            'src1515', 'buy', 'limit', '1', 'filled', ${TEMPLATE}::uuid, 3)
  `);
}

/** Close orders written for the leg (every row but the source order) */
async function childRows() {
  return (await conn().execute(
    sql`select status, reject_reason, template_id, template_version,
               reduce_only
        from hoko.orders
        where user_id = ${USER} and conditional_order_id = ${COND_ID}
        order by created_at`,
  )) as unknown as {
    status: string;
    reject_reason: string | null;
    template_id: string | null;
    template_version: number | null;
    reduce_only: boolean;
  }[];
}

async function resetChildren(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.orders
        where user_id = ${USER} and conditional_order_id = ${COND_ID}`,
  );
}

async function accountRow() {
  const [account] = (await conn().execute(
    sql`select * from hoko.exchange_accounts where id = ${ACC}`,
  )) as unknown as Record<string, unknown>[];
  return { ...account, id: ACC, userId: USER, simulated: true };
}

function legRow(kind: 'tp' | 'sl' | 'timed_close', symbol: string) {
  return {
    id: COND_ID,
    userId: USER,
    exchange: 'okx',
    symbol,
    kind,
    clientOrderId: `cond1515${kind}`,
    sourceOrderId: SOURCE_ORDER,
  };
}

/** A client whose placeOrder throws `err`, or accepts a resting order */
function client(err?: () => unknown): PrivateTradingClient {
  let n = 0;
  return {
    placeOrder: async () => {
      if (err) throw err();
      n += 1;
      return { orderId: `EX1515-${n}`, status: 'open', filledQuantity: '0' };
    },
  } as unknown as PrivateTradingClient;
}

async function placeOptionSell(
  kind: 'tp' | 'sl' | 'timed_close',
  tif: 'gtc' | 'ioc',
  c: PrivateTradingClient,
) {
  const ex = new lib.executor.ConditionalExecutor();
  return (ex as any).placeSell(
    c,
    {
      row: legRow(kind, OPTION),
      account: await accountRow(),
      attempt: 0,
      reason: kind,
    },
    { exchange: 'okx', marketType: 'option', symbol: OPTION },
    1,
    '0.01',
    tif,
    'cash',
  );
}

async function placePerpClose(
  kind: 'tp' | 'sl' | 'timed_close',
  c: PrivateTradingClient,
) {
  const ex = new lib.executor.ConditionalExecutor();
  return (ex as any).placePerpCloseOrder(
    c,
    {
      row: legRow(kind, PERP),
      account: await accountRow(),
      attempt: 0,
      reason: kind,
    },
    { exchange: 'okx', marketType: 'perp', symbol: PERP },
    1,
    {
      side: 'sell',
      type: 'limit',
      px: '90000',
      tif: 'gtc',
      marginMode: 'cross',
    },
  );
}

const bandReject = () =>
  new InvalidOrderError(
    'okx',
    'PRICE_OUT_OF_RANGE',
    'Order price is not within the price limit (max buy 0.05, min sell 0.02)',
    { code: '51006' },
  );

describe('attributionSourceOf (#1515): one rule for both markets', () => {
  test('tp / sl with a source order inherit; timed_close and source-less rows do not', async () => {
    const { attributionSourceOf } = await import(
      '../apps/engine/src/conditional-orders/executor'
    );
    expect(attributionSourceOf({ kind: 'tp', sourceOrderId: 'o' })).toBe('o');
    expect(attributionSourceOf({ kind: 'sl', sourceOrderId: 'o' })).toBe('o');
    expect(
      attributionSourceOf({ kind: 'timed_close', sourceOrderId: 'o' }),
    ).toBeUndefined();
    expect(
      attributionSourceOf({ kind: 'entry', sourceOrderId: 'o' }),
    ).toBeUndefined();
    expect(
      attributionSourceOf({ kind: 'sl', sourceOrderId: null }),
    ).toBeUndefined();
  });
});

describe.skipIf(!DB_UP)('close pipeline asymmetries (#1515)', () => {
  beforeAll(async () => {
    lib = {
      executor: await import('../apps/engine/src/conditional-orders/executor'),
      crypto: await import('../apps/api/src/lib/crypto'),
    };
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    await cleanup();
  });

  describe('option close refused for the price band = hard retry', () => {
    test.each(['gtc', 'ioc'] as const)(
      '%s: retriable under a new generation, child row rejected / PRICE_OUT_OF_RANGE',
      async (tif) => {
        await resetChildren();
        const r = await placeOptionSell('sl', tif, client(bandReject));
        expect(r).toEqual({
          ok: false,
          retriable: true,
          error: expect.stringContaining('price limit'),
        });
        // A new generation: an explicit reject is definitely not placed
        expect(r.keepGeneration).toBeUndefined();
        expect(
          (await childRows()).map((c) => [c.status, c.reject_reason]),
        ).toEqual([['rejected', 'PRICE_OUT_OF_RANGE']]);
      },
    );

    test('red line: any other explicit reject stays non-retriable', async () => {
      await resetChildren();
      const r = await placeOptionSell(
        'sl',
        'gtc',
        client(
          () =>
            new InvalidOrderError(
              'okx',
              'INSUFFICIENT_BALANCE',
              'insufficient balance',
            ),
        ),
      );
      expect(r).toMatchObject({ ok: false, retriable: false });
    });
  });

  test('both writers record the close as reduce_only, even where the exchange gets no flag', async () => {
    // OKX options have no exchange-side reduce-only (optionReduceOnly
    // false), yet the row still says "close" — the api's option close does
    // the same. Before, engine option sells kept the column's default false.
    await resetChildren();
    await placeOptionSell('tp', 'gtc', client());
    await placePerpClose('sl', client());
    expect((await childRows()).map((c) => c.reduce_only)).toEqual([true, true]);
  });

  describe('close-order template attribution', () => {
    test('option: tp inherits, timed_close does not', async () => {
      await resetChildren();
      expect(await placeOptionSell('tp', 'gtc', client())).toMatchObject({
        ok: true,
        placed: true,
      });
      await placeOptionSell('timed_close', 'gtc', client());
      expect(
        (await childRows()).map((c) => [c.template_id, c.template_version]),
      ).toEqual([
        [TEMPLATE, 3],
        [null, null],
      ]);
    });

    test('perp: sl inherits; a timed_close row (not created today) would not', async () => {
      await resetChildren();
      expect(await placePerpClose('sl', client())).toMatchObject({
        ok: true,
        placed: true,
      });
      await placePerpClose('timed_close', client());
      expect(
        (await childRows()).map((c) => [c.template_id, c.template_version]),
      ).toEqual([
        [TEMPLATE, 3],
        [null, null],
      ]);
    });
  });
});
