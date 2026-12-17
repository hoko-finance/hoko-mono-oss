/**
 * Real-DB regression for position-level TP/SL **patching the new price into
 * the snapshot mirror right after amending** (`perp_positions.tpsl`).
 *
 * ## Why this step deserves its own pin
 * `perp_positions.tpsl` is a mirror rebuilt wholesale every sync round, so in
 * principle "it'll be right next round". But it's also the claim path's
 * **second trigger-price fingerprint source** (see liveLegsByPosition in
 * claim-orders): if the leg is hit after the user amends the stop-loss and
 * before the next sync, the mirror still has the pre-amend price, the
 * fingerprint doesn't match → the child can't be claimed → order row, fill
 * attribution and notification vanish together (the Issue #344 failure
 * shape, with the window narrowed from "forever" to "at most 60 seconds").
 *
 * ## None of the three boundaries errors, so only tests can guard them
 * - Rows whose `tpsl` is **NULL** (protection legs not read this round) must
 *   not be touched at all: filling in "only the amended one" claims the
 *   sibling legs don't exist, the panel shows "无止盈" (no take-profit), and
 *   the user's next move is to place another;
 * - Two legs of one protection order share one `orderId`: amend only the
 *   named leg; the sibling stays as is;
 * - `synced_at` must not change: the snapshot as a whole isn't any fresher.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-position-tpsl-mirror',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '仓位保护镜像就地补写的真库回归',
});

const USER = '00000000-0000-4000-8000-0000000000e1';
const ACC = '00000000-0000-4000-8000-0000000000e2';
const LEG_ORDER = 'ex-protect-1';
const SYM = 'SOXL-USDT-PERP';

type Lib = typeof import('../apps/api/src/lib/perp-position-tpsl');
let lib: Lib;

function conn(): NonNullable<typeof db> {
  if (!db) throw new Error('db unavailable');
  return db;
}

const leg = (
  which: 'takeProfit' | 'stopLoss',
  triggerPrice: string,
  orderId = LEG_ORDER,
) => ({
  leg: which,
  orderId,
  triggerPrice,
  source: 'mark' as const,
  execution: 'limit' as const,
  orderPrice: triggerPrice,
});

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedPosition(
  symbol: string,
  side: 'long' | 'short',
  tpsl: unknown,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.perp_positions
      (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
       data, tpsl, synced_at)
    values (${USER}, ${ACC}, 'bitget', ${symbol}, ${sql.raw(`'${side}'`)},
            'cross', ${JSON.stringify({ symbol, side })}::jsonb,
            ${tpsl === null ? null : JSON.stringify(tpsl)}::jsonb,
            '2026-09-21T00:00:00.000Z'::timestamptz)
  `);
}

describe.skipIf(!DB_UP)(
  'backfill right after amend: position protection mirror',
  () => {
    beforeAll(async () => {
      await cleanup();
      await conn().execute(
        testUsersInsert({
          id: USER,
          privyDid: 'test:tpsl-mirror',
          termsVersion: '2026-08-10',
        }),
      );
      await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
         kms_key_id, perps_synced_at)
      values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test', now())
    `);
      lib = await import('../apps/api/src/lib/perp-position-tpsl');
    });
    afterAll(cleanup);

    test('the named leg is repriced in place; sibling legs and synced_at unchanged', async () => {
      await seedPosition(SYM, 'short', [
        leg('takeProfit', '126.47'),
        leg('stopLoss', '128.39'),
      ]);
      await lib.patchPositionTpslMirror(ACC, LEG_ORDER, {
        stopLoss: { triggerPrice: '127.44', price: '127.44' },
      });
      const [row] = (await conn().execute(sql`
      select tpsl, synced_at from hoko.perp_positions
       where exchange_account_id = ${ACC} and symbol = ${SYM}
    `)) as unknown as {
        tpsl: { leg: string; triggerPrice: string }[];
        synced_at: Date;
      }[];
      const legs = row?.tpsl ?? [];
      expect(legs.find((l) => l.leg === 'stopLoss')?.triggerPrice).toBe(
        '127.44',
      );
      // The sibling leg is untouched — "amending the SL also changed the TP"
      // would error nowhere
      expect(legs.find((l) => l.leg === 'takeProfit')?.triggerPrice).toBe(
        '126.47',
      );
      // The snapshot as a whole isn't fresher: touching it would make "sync on
      // stale read" think this round just synced
      expect(new Date(row?.synced_at ?? 0).toISOString()).toBe(
        '2026-09-21T00:00:00.000Z',
      );
    });

    test('rows with NULL tpsl are untouched (NULL means "not read", not "none")', async () => {
      await seedPosition('BTC-USDT-PERP', 'long', null);
      await lib.patchPositionTpslMirror(ACC, LEG_ORDER, {
        stopLoss: { triggerPrice: '1' },
      });
      const [row] = (await conn().execute(sql`
      select tpsl from hoko.perp_positions
       where exchange_account_id = ${ACC} and symbol = 'BTC-USDT-PERP'
    `)) as unknown as { tpsl: unknown }[];
      expect(row?.tpsl).toBeNull();
    });

    test('other protection orders (orderId does not match) are unaffected', async () => {
      await seedPosition('ETH-USDT-PERP', 'long', [
        leg('stopLoss', '3000', 'ex-protect-other'),
      ]);
      await lib.patchPositionTpslMirror(ACC, LEG_ORDER, {
        stopLoss: { triggerPrice: '1' },
      });
      const [row] = (await conn().execute(sql`
      select tpsl from hoko.perp_positions
       where exchange_account_id = ${ACC} and symbol = 'ETH-USDT-PERP'
    `)) as unknown as { tpsl: { triggerPrice: string }[] }[];
      expect(row?.tpsl?.[0]?.triggerPrice).toBe('3000');
    });

    test('leg cancel: legs of the named order are removed from the mirror, sibling orders and NULL rows untouched, emptied to [] (#509)', async () => {
      const wm = await import('../apps/api/src/lib/snapshot-watermark');
      wm.resetMirrorWatermark(ACC);
      // Reuse the rows seeded by the three cases above: SYM has two legs on
      // LEG_ORDER, ETH is another order, BTC is NULL (seeding again would hit
      // the unique index)
      const before = Date.now();
      await lib.dropPositionTpslMirrorLegs(ACC, LEG_ORDER);
      const rows = (await conn().execute(sql`
      select symbol, tpsl from hoko.perp_positions
       where exchange_account_id = ${ACC} order by symbol
    `)) as unknown as { symbol: string; tpsl: unknown }[];
      const bySym = new Map(rows.map((r) => [r.symbol, r.tpsl]));
      // Both legs on the same order go together (the whole oco is canceled)
      expect(bySym.get(SYM)).toEqual([]);
      expect(
        (bySym.get('ETH-USDT-PERP') as { triggerPrice: string }[])[0]
          ?.triggerPrice,
      ).toBe('3000');
      expect(bySym.get('BTC-USDT-PERP')).toBeNull();
      // The tpsl watermark was raised first: reads older than the cancel must
      // not write the legs back
      expect(wm.patchedSince('tpsl', ACC, before - 1)).toBe(true);
      wm.resetMirrorWatermark(ACC);
    });
  },
);
