import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The position-mirror watermark for close / reverse must be raised **before
 * sending the order** (#522), and the post-lock wind-down no longer raises it
 * again (that's exactly the late raise that was removed). A late raise
 * reports no error — the fast-lane read triggered by the fill push lands
 * "after the fill, before the watermark", is treated as a stale read and
 * skipped entirely, and the closed position lingers on the panel one more
 * round; the "reads older than the watermark aren't written" check itself is
 * in perp-positions-fast-sync.test.ts.
 *
 * ## Why behavioral assertions
 * This used to be three cases in perp-order.test.ts comparing source-text
 * order (`indexOf` on the positions of `markMirrorPatched(` and
 * `client.placeOrder(`). #547 item 6 measured two of its failure modes by
 * mutation: watermark moved after placement with a comment mentioning it
 * left above → still green; the post-lock re-raise brought back with
 * different line breaks → still green; while renaming `client` in
 * doClosePerp → red.
 *
 * ## How to observe "was the watermark raised at the moment of sending"
 * The fake client's `placeOrder` immediately asks
 * `patchedSince('positions', ACC, since)`: `since` is when the previous send
 * finished (before the call, the first time), and a watermark later than it
 * = raised before this send. After each send finishes, wait a few
 * milliseconds before recording `since`, so any later raise is strictly
 * after it — making a wind-down re-raise visible too.
 *
 * Real DB + real Redis (resolveAccount decrypts credentials, the close lock
 * needs Redis); the exchange private client temporarily replaces the Bitget
 * factory via `registerAdapter`, restored in afterAll.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-close-mirror-watermark',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '平仓 / 反手镜像水位取点的真库用例',
});

const USER = '00000000-0000-4000-8000-000000054701';
const ACC = '00000000-0000-4000-8000-000000054702';
const SYM = 'WMARK547-USDT-PERP';
const MARK = '100';

type Lib = {
  order: typeof import('../apps/api/src/lib/perp-order');
  wm: typeof import('../apps/api/src/lib/snapshot-watermark');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

const realBitget = getAdapter('bitget');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function conn(): NonNullable<typeof db> {
  if (!db) throw new Error('db unavailable');
  return db;
}

// —— Fake client ——

/**
 * Each send: whether reduce-only, and whether the watermark was already later
 * than the previous send's end at the moment of sending
 */
let placed: { reduceOnly: boolean; markedBefore: boolean }[] = [];
/** When the previous send finished (first time = before the call) */
let since = 0;
let heldQty = '10';
/** Position reads after the close leg find the side empty (as they really do) */
let flatAfterClose = false;

const fakeClient = new Proxy(
  {
    getPositions: async () =>
      Number(heldQty) > 0 && !(flatAfterClose && placed.length > 0)
        ? [
            {
              ref: { exchange: 'bitget', marketType: 'perp', symbol: SYM },
              side: 'long',
              quantity: heldQty,
              entryPrice: MARK,
              markPrice: MARK,
              unrealizedPnl: '0',
              marginMode: 'cross',
              ts: Date.now(),
            },
          ]
        : [],
    placeOrder: async (o: { reduceOnly?: boolean }) => {
      placed.push({
        reduceOnly: o.reduceOnly === true,
        markedBefore: lib.wm.patchedSince('positions', ACC, since),
      });
      await sleep(3);
      since = Date.now();
      await sleep(3);
      return { orderId: `WM547-${placed.length}`, status: 'open' };
    },
    // Terminal IOC lookup for the market close: fully filled (reverse decides
    // whether to open the opposite leg from this)
    getOrder: async (_ref: unknown, orderId: string) => ({
      orderId,
      status: 'filled',
      filledQuantity: heldQty,
      avgFillPrice: MARK,
      updatedTs: Date.now(),
    }),
    // Self-trade clearing before the market close: no opposite resting orders
    getOpenOrders: async () => [],
    close: async () => {},
  },
  {
    // Calls the fixture doesn't cover blow up with their name, so "default
    // undefined" can't quietly steer the path into another branch and make
    // the test a no-op
    get(target, prop) {
      if (prop in target) return target[prop as keyof typeof target];
      if (prop === 'then') return undefined;
      return () => {
        throw new Error(`fake client: unexpected call ${String(prop)}`);
      };
    },
  },
) as unknown as PrivateTradingClient;

// —— Fixtures ——

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  // When the market close's IOC lookup sees fills it sends a fill
  // notification (notifyInlineFill, not awaited); that row may land after
  // this point and block the user delete via FK: if it fails, delete
  // notifications again
  for (let i = 0; ; i++) {
    await db.execute(
      sql`delete from hoko.notifications where user_id = ${USER}`,
    );
    try {
      await db.execute(sql`delete from hoko.users where id = ${USER}`);
      return;
    } catch (e) {
      if (i >= 20) throw e;
      await sleep(100);
    }
  }
}

async function seed(): Promise<void> {
  const enc = lib.crypto.encryptCredentials(
    { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
    { userId: USER, exchange: 'bitget', accountId: ACC },
  );
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-close-mirror-watermark',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id, perps_synced_at)
    values (${ACC}, ${USER}, 'bitget', 'active', true,
            ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
            ${enc.kmsKeyId}, now())
  `);
  const tag = lib.market.marketEnvTag('bitget', true);
  await lib.market.cached(
    `perp:inst:bitget${tag}:${SYM}`,
    3_600_000,
    async () => ({
      lotSize: 1,
      minTradeSize: 1,
      tickSize: 0.01,
      maxLeverage: 50,
      inverse: false,
    }),
  );
  await lib.market.cached(
    `perp:mark:bitget${tag}:${SYM}`,
    3_600_000,
    async () => ({ last: MARK, markPrice: MARK, indexPrice: MARK }),
  );
}

/**
 * Per test case: clear the watermark and the send records; `since` is the
 * instant before the call
 */
async function arm(): Promise<void> {
  await conn().execute(sql`delete from hoko.orders where user_id = ${USER}`);
  lib.wm.resetMirrorWatermark(ACC);
  placed = [];
  heldQty = '10';
  flatAfterClose = false;
  since = Date.now() - 1;
}

describe.skipIf(!DB_UP)(
  'close / reverse: mirror watermark taken before sending the order (#522)',
  () => {
    beforeAll(async () => {
      lib = {
        order: await import('../apps/api/src/lib/perp-order'),
        wm: await import('../apps/api/src/lib/snapshot-watermark'),
        market: await import('../apps/api/src/lib/market'),
        crypto: await import('../apps/api/src/lib/crypto'),
      };
      registerAdapter({ ...realBitget, createPrivateClient: () => fakeClient });
      await cleanup();
      await seed();
    });
    afterAll(async () => {
      registerAdapter(realBitget);
      if (lib) lib.wm.resetMirrorWatermark(ACC);
      await cleanup();
    });

    test.each(['limit', 'market'] as const)(
      'close (%s): the watermark is raised at send time and not raised again after closing',
      async (execution) => {
        await arm();
        const r = await lib.order.closePerpPosition(USER, {
          exchange: 'bitget',
          symbol: SYM,
          positionSide: 'long',
          execution,
          ...(execution === 'limit' ? { price: '101' } : {}),
        });
        expect(r).toMatchObject({ ok: true });
        expect(placed).toEqual([{ reduceOnly: true, markedBefore: true }]);
        // Any watermark raise after the send finished is strictly later than
        // since
        expect(lib.wm.patchedSince('positions', ACC, since)).toBe(false);
      },
    );

    test('reverse: the close leg and the open leg each raise the watermark before sending; no extra raise at the end', async () => {
      await arm();
      const r = await lib.order.reversePerpPosition(
        USER,
        { exchange: 'bitget', symbol: SYM, positionSide: 'long' },
        { onSideFlat: async () => {} },
      );
      // Both legs were really sent (otherwise "raised before the open leg"
      // would be a no-op)
      expect(r).toMatchObject({ ok: true, result: { open: {} } });
      expect(placed).toEqual([
        { reduceOnly: true, markedBefore: true },
        { reduceOnly: false, markedBefore: true },
      ]);
      expect(lib.wm.patchedSince('positions', ACC, since)).toBe(false);
    });

    // Demo 2026-12-24 (Bitget, SOL long reversed): the long's TP / SL plan
    // orders rested until the reaper's 90s confirmation. The reverse's close
    // leg flattens the side as a plain close does, so it hands over the same
    test.each(['close', 'reverse'] as const)(
      '%s: a side read back empty hands its plan legs over for cancel, once, as the old side',
      async (kind) => {
        await arm();
        flatAfterClose = true;
        const flat: unknown[] = [];
        const onSideFlat = async (a: { credentials: unknown }) => {
          const { credentials: _secret, ...rest } = a;
          flat.push(rest);
        };
        const req = {
          exchange: 'bitget',
          symbol: SYM,
          positionSide: 'long',
        } as const;
        const r =
          kind === 'close'
            ? await lib.order.closePerpPosition(
                USER,
                { ...req, execution: 'market' },
                { onSideFlat },
              )
            : await lib.order.reversePerpPosition(USER, req, { onSideFlat });
        expect(r).toMatchObject({ ok: true });
        expect(placed.length).toBe(kind === 'close' ? 1 : 2);
        expect(flat).toEqual([
          {
            account: { id: ACC, exchange: 'bitget' },
            symbol: SYM,
            positionSide: 'long',
            marginMode: 'cross',
          },
        ]);
      },
    );

    test('reverse: a side still read as open keeps its plan legs', async () => {
      await arm();
      let called = 0;
      await lib.order.reversePerpPosition(
        USER,
        { exchange: 'bitget', symbol: SYM, positionSide: 'long' },
        {
          onSideFlat: async () => {
            called++;
          },
        },
      );
      expect(called).toBe(0);
    });
  },
);
