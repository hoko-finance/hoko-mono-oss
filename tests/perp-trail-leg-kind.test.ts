import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * When a standalone trailing order is stored, the leg type must be written to
 * **both** `spec.kind` and the row's `kind` column.
 *
 * Why a dedicated real-database test: the two feed different consumers (spec
 * feeds `platformTpslViewLegs`' leg attribution; the column feeds the
 * notification title `KIND_LABEL`, panel rows, and `perp-activity` /
 * `tpsl-amend` attribution), so writing only one makes the same leg **show
 * as TP in the panel and SL in the notification**. Until now only the
 * exchange-dependent smoke test covered this, and smoke tests aren't in the
 * regular full run — the check most likely to regress quietly had nobody
 * watching it.
 *
 * The only network egress is `lib/market`'s public client (`getTicker` for
 * the reference price, `getInstruments` for `perpInstrumentMeta` to detect
 * inverse contracts). Those two methods are stubbed **on the real cached
 * client instances** for the duration of this file and restored in
 * `afterAll` — not `mock.module`: that replaces the module for the rest of
 * the `bun test` process (one shared registry), and it did leak. With
 * `getPublicClient` mocked to hand out a fresh fake per call, whichever file
 * ran after this one got mark 2000 for every contract and couldn't stub its
 * own client either: CI on 2026-10-21 ran this file before
 * `perp-tpsl-lock-renewal.test.ts` (file order isn't fixed across runs), and
 * its two "market data stuck" cases came back `trigger_price_crossed`.
 *
 * The contract code is a string that **doesn't exist in the product**:
 * `perpInstrumentMeta` / the reference price both go through `cached()`, a
 * process-level cache, so borrowing a real contract name would cross-taint
 * with other tests (memory note `process-cache-key-is-a-contract`).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-trail-leg-kind',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '独立跟踪委托 kind 落库的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000cc01';
const ACC = '00000000-0000-4000-8000-00000000cc02';
const POS = '00000000-0000-4000-8000-00000000cc03';
const SYMBOL = 'TRAILKIND-USDT-PERP';
const MARK = 2000;

type MarketLib = typeof import('../apps/api/src/lib/market');
type PublicClient = ReturnType<MarketLib['getPublicClient']>;

/**
 * Stubs the two calls on OKX's cached public clients (demo and live: the mock
 * this replaces ignored the environment, keep it that way) and returns the
 * restore. `getPublicClient` caches one instance per exchange + environment,
 * so the code under test gets the same objects
 */
function stubOkxMarket(market: MarketLib): () => void {
  const clients = [true, false].map((simulated) =>
    market.getPublicClient('okx', { simulated }),
  );
  const saved = clients.map((c) => ({
    c,
    getTicker: c.getTicker,
    getInstruments: c.getInstruments,
  }));
  for (const c of clients) {
    c.getTicker = (async () => ({
      last: String(MARK),
      markPrice: String(MARK),
      indexPrice: String(MARK),
    })) as unknown as PublicClient['getTicker'];
    c.getInstruments = (async () => [
      {
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
        lotSize: '0.001',
        minTradeSize: '0.001',
        tickSize: '0.01',
        perp: { maxLeverage: 50, inverse: false },
      },
    ]) as unknown as PublicClient['getInstruments'];
  }
  return () => {
    for (const s of saved) {
      s.c.getTicker = s.getTicker;
      s.c.getInstruments = s.getInstruments;
    }
  };
}
let restoreMarket: (() => void) | undefined;

type TrailLib = typeof import('../apps/api/src/lib/perp-trail-order');
type CryptoLib = typeof import('../apps/api/src/lib/crypto');
let trail: TrailLib;
let cryptoLib: CryptoLib;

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
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  // The credential must **really decrypt**: if resolveOptionAccount can't
  // decrypt it, it returns 500 internal_error, which has nothing to do with
  // what this test checks (seeding 'x' doesn't work on this path)
  const enc = cryptoLib.encryptCredentials(
    { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
    { userId: USER, exchange: 'okx', accountId: ACC },
  );
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-trail-leg-kind',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id, perps_synced_at)
    values (${ACC}, ${USER}, 'okx', 'active', true,
            ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
            ${enc.kmsKeyId}, now())
  `);
  await conn().execute(sql`
    insert into hoko.perp_positions
      (id, user_id, exchange_account_id, exchange, symbol, side, margin_mode,
       data, synced_at)
    values (${POS}, ${USER}, ${ACC}, 'okx', ${SYMBOL}, 'long', 'cross',
            ${JSON.stringify({
              ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
              side: 'long',
              quantity: '1',
              entryPrice: String(MARK),
              markPrice: String(MARK),
              unrealizedPnl: '0',
              unrealizedPnlUsd: '0',
              notionalUsd: String(MARK),
              marginMode: 'cross',
              ts: 1,
            })}::jsonb, now())
  `);
}

/** Places a trail leg and reads back the stored row */
async function place(kind?: 'tp' | 'sl') {
  const r = await trail.placePerpTrailOrder(USER, {
    exchange: 'okx',
    symbol: SYMBOL,
    triggerSource: 'mark',
    // Activation price far out in the favorable direction: unrelated to the
    // "already met means pre-activated" check; don't mix them up
    activationPrice: String(MARK * 1.2),
    callback: { type: 'pct', value: '3' },
    execution: 'market',
    ...(kind ? { kind } : {}),
  } as Parameters<TrailLib['placePerpTrailOrder']>[1]);
  if (!r.ok) throw new Error(`place failed: ${JSON.stringify(r)}`);
  const row = await conn().execute(sql`
    select kind, spec from hoko.conditional_orders
    where id = ${r.result.conditionalId}
  `);
  return (row as unknown as { kind: string; spec: { kind: string } }[])[0];
}

describe.skipIf(!DB_UP)('persisting kind of standalone trailing orders', () => {
  beforeAll(async () => {
    restoreMarket = stubOkxMarket(await import('../apps/api/src/lib/market'));
    trail = await import('../apps/api/src/lib/perp-trail-order');
    cryptoLib = await import('../apps/api/src/lib/crypto');
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    restoreMarket?.();
    await cleanup();
  });

  test('kind=tp: written in **both** spec.kind and the kind column of the row', async () => {
    const row = await place('tp');
    expect(row?.spec.kind).toBe('tp');
    expect(row?.kind).toBe('tp');
  });

  test('kind=sl: both places consistent too', async () => {
    const row = await place('sl');
    expect(row?.spec.kind).toBe('sl');
    expect(row?.kind).toBe('sl');
  });

  test('no kind passed: defaults to sl (original behavior of existing callers and the "trailing stop" entry)', async () => {
    const row = await place();
    expect(row?.spec.kind).toBe('sl');
    expect(row?.kind).toBe('sl');
  });
});
