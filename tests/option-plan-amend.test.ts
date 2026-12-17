import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Option plan order amend (#1454), end to end through
 * `amendConditionalOrder` against a real database: the quantity check needs
 * the chain (contract multiplier / min size / lot step), the direction
 * re-derivation needs the reference price, and what lands is a CAS write on
 * the row — the pure planner's tests (tpsl-domain amend.test.ts) can't see
 * any of that.
 *
 * Network egress (`getOptionChain`, `getIndexPrice`) is stubbed **on the real
 * cached public client instances** and restored in `afterAll`, not via
 * `mock.module` — that replaces the module for the rest of the process and
 * leaked before (see perp-trail-leg-kind.test.ts).
 *
 * The chain and index go through `cached()` (a process-level cache), so the
 * fixture uses an expiry no real contract has and HYPE as the underlying
 * (the index cache key is per underlying) to keep clear of other files
 * (memory note `process-cache-key-is-a-contract`). Index cache TTL is 3s:
 * cases that change the index wait it out rather than share a stale value.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'option-plan-amend',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '期权计划委托修改（#1454）的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000001454a1';
const ACC = '00000000-0000-4000-8000-0000001454a2';
const ENTRY = '00000000-0000-4000-8000-0000001454b1';
const CLOSE = '00000000-0000-4000-8000-0000001454b2';
const GROUP = '00000000-0000-4000-8000-0000001454c1';
const EXPIRY = 1_999_999_200_000; // 2033-05: no real contract expires here
const SYMBOL = 'HYPE-USD-330518-30-C';
/** Base units: 1 contract = 0.1 HYPE, min 0.1, step 0.1 → whole contracts */
const MULTIPLIER = '0.1';
const INDEX = 30;

type MarketLib = typeof import('../apps/api/src/lib/market');
type PublicClient = ReturnType<MarketLib['getPublicClient']>;
type AmendLib = typeof import('../apps/api/src/lib/tpsl-amend');
type CryptoLib = typeof import('../apps/api/src/lib/crypto');
let amendLib: AmendLib;
let cryptoLib: CryptoLib;
let restoreMarket: (() => void) | undefined;

function stubOkxMarket(market: MarketLib): () => void {
  const clients = [true, false].map((simulated) =>
    market.getPublicClient('okx', { simulated }),
  );
  const saved = clients.map((c) => ({
    c,
    getOptionChain: c.getOptionChain,
    getIndexPrice: c.getIndexPrice,
  }));
  for (const c of clients) {
    c.getOptionChain = (async () => ({
      quotes: [
        {
          ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
          contractMultiplier: MULTIPLIER,
          minTradeSize: '0.1',
          lotSize: '0.1',
        },
      ],
    })) as unknown as PublicClient['getOptionChain'];
    c.getIndexPrice = (async () =>
      String(INDEX)) as unknown as PublicClient['getIndexPrice'];
  }
  return () => {
    for (const s of saved) {
      s.c.getOptionChain = s.getOptionChain;
      s.c.getIndexPrice = s.getIndexPrice;
    }
  };
}

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

const entrySpec = {
  kind: 'entry',
  trigger: {
    source: 'spot',
    direction: 'risesTo',
    price: '32',
    refPrice: '30',
  },
  order: {
    underlying: 'HYPE',
    settle: 'USD',
    expiryTs: EXPIRY,
    symbol: SYMBOL,
    priceOption: 'ask',
    quantity: '1',
    execution: 'limit',
  },
};

/** (Re)writes the two plan rows to their starting state */
async function seedRows(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, group_id, expires_at, revision)
    values (${ENTRY}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL}, 'entry',
            'active', 'test1454entry', ${JSON.stringify(entrySpec)}::jsonb,
            ${GROUP}, ${new Date(EXPIRY).toISOString()}::timestamptz, 3)
  `);
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, trigger_at, expires_at, revision)
    values (${CLOSE}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            'timed_close', 'active', 'test1454close',
            ${JSON.stringify({ kind: 'timed_close' })}::jsonb,
            ${new Date(Date.now() + 3_600_000).toISOString()}::timestamptz,
            ${new Date(EXPIRY).toISOString()}::timestamptz, 0)
  `);
}

async function readRow(id: string) {
  const rows = (await conn().execute(sql`
    select status, revision, spec, trigger_at
      from hoko.conditional_orders where id = ${id}
  `)) as unknown as {
    status: string;
    revision: number;
    spec: typeof entrySpec;
    trigger_at: Date | string | null;
  }[];
  const r = rows[0];
  if (!r) throw new Error(`row ${id} missing`);
  return r;
}

describe.skipIf(!DB_UP)('option plan order amend (#1454)', () => {
  beforeAll(async () => {
    restoreMarket = stubOkxMarket(await import('../apps/api/src/lib/market'));
    amendLib = await import('../apps/api/src/lib/tpsl-amend');
    cryptoLib = await import('../apps/api/src/lib/crypto');
    await cleanup();
    const enc = cryptoLib.encryptCredentials(
      { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
      { userId: USER, exchange: 'okx', accountId: ACC },
    );
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:option-plan-amend',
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
  beforeEach(seedRows);
  afterAll(async () => {
    restoreMarket?.();
    await cleanup();
  });

  const amend = (id: string, patch: Record<string, unknown>) =>
    amendLib.amendConditionalOrder(USER, id, {
      expectedRevision: id === ENTRY ? 3 : 0,
      ...patch,
    } as Parameters<AmendLib['amendConditionalOrder']>[2]);

  test('quantity off the lot step → 422 invalid_quantity_step, row untouched', async () => {
    // 1.5 contracts × 0.1 = 0.15 HYPE: not on the 0.1 grid
    const r = await amend(ENTRY, { order: { quantity: '1.5' } });
    expect(r).toMatchObject({ ok: false, status: 422 });
    expect(r.ok ? undefined : r.error).toBe('invalid_quantity_step');
    const row = await readRow(ENTRY);
    expect(row.revision).toBe(3);
    expect(row.spec.order.quantity).toBe('1');
  });

  test('quantity below the minimum size → 422 min_size_not_met', async () => {
    // 0.5 contracts × 0.1 = 0.05 HYPE < 0.1
    const r = await amend(ENTRY, { order: { quantity: '0.5' } });
    expect(r.ok ? undefined : r.error).toBe('min_size_not_met');
  });

  test('valid quantity and price mode land in one CAS write', async () => {
    const r = await amend(ENTRY, {
      order: { quantity: '4', priceOption: 'mark' },
    });
    expect(r).toEqual({ ok: true, revision: 4 });
    const row = await readRow(ENTRY);
    expect(row.revision).toBe(4);
    expect(row.spec.order.quantity).toBe('4');
    expect(row.spec.order.priceOption).toBe('mark');
    // The trigger isn't part of this patch
    expect(row.spec.trigger).toEqual(entrySpec.trigger);
  });

  test('trigger moved below the index flips to a pullback buy (fallsTo)', async () => {
    const r = await amend(ENTRY, { triggerPrice: '28' });
    expect(r.ok).toBe(true);
    const row = await readRow(ENTRY);
    expect(row.spec.trigger).toEqual({
      source: 'spot',
      direction: 'fallsTo',
      price: '28',
      refPrice: String(INDEX),
    });
  });

  test('stale revision → 409 revision_conflict with the current one', async () => {
    const r = await amendLib.amendConditionalOrder(USER, ENTRY, {
      expectedRevision: 2,
      order: { quantity: '2' },
    } as Parameters<AmendLib['amendConditionalOrder']>[2]);
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(r.ok ? undefined : r.error).toBe('revision_conflict');
  });

  test('already triggered (engine won the race) → 422 invalid_status', async () => {
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'triggered'
       where id = ${ENTRY}
    `);
    const r = await amend(ENTRY, { order: { quantity: '2' } });
    expect(r.ok ? undefined : r.error).toBe('invalid_status');
  });

  test('timed close: past → close_at_in_past, after expiry → close_at_after_expiry', async () => {
    const past = await amend(CLOSE, { triggerAt: Date.now() - 60_000 });
    expect(past.ok ? undefined : past.error).toBe('close_at_in_past');
    const late = await amend(CLOSE, { triggerAt: EXPIRY + 60_000 });
    expect(late.ok ? undefined : late.error).toBe('close_at_after_expiry');
    const at = Date.now() + 7_200_000;
    const ok = await amend(CLOSE, { triggerAt: at });
    expect(ok).toEqual({ ok: true, revision: 1 });
    const row = await readRow(CLOSE);
    expect(new Date(row.trigger_at as string).getTime()).toBe(at);
  });
});
