/**
 * Real-DB cases for chart drawings / indicators following the account
 * (Issue #1006); the whole group skips when the DB is unreachable.
 *
 * Read/write logic is in apps/api/src/lib/chart-states.ts; the route
 * (routes/preferences.ts) is a thin shell. Pinned here:
 * 1. **Only your own rows are read/written** — another user's key with the
 *    same name can't be read or overwritten;
 * 2. **Whole-value overwrite, idempotent delete** — writing a key twice keeps
 *    only the latter; deleting a nonexistent key also succeeds;
 * 3. **The key-count cap only blocks additions** — at the cap new keys get
 *    409, while existing keys can still be overwritten and deleted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CHART_STATES_MAX } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'chart-states',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '图表画线 / 指标跟账户走的真库用例',
});

/** Id range owned by this file: ...-00000010060x */
const ME = '00000000-0000-4000-8000-000000100601';
const OTHER = '00000000-0000-4000-8000-000000100602';
const BTC = 'drawings:v1:okx:live:BTC-USDT-PERP' as const;
const IND = 'indicators:v1' as const;

let lib: typeof import('../apps/api/src/lib/chart-states');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.chart_states where user_id in (${ME}, ${OTHER})`,
  );
  await db.execute(sql`delete from hoko.users where id in (${ME}, ${OTHER})`);
}

async function clearStates(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.chart_states where user_id in (${ME}, ${OTHER})`,
  );
}

describe.skipIf(!DB_UP)(
  'chart drawings / indicators read and write (#1006)',
  () => {
    beforeAll(async () => {
      lib = await import('../apps/api/src/lib/chart-states');
      await cleanup();
      await conn().execute(
        testUsersInsert(
          { id: ME, privyDid: 'test:chart-states-me' },
          { id: OTHER, privyDid: 'test:chart-states-other' },
        ),
      );
    });
    afterAll(cleanup);

    test('v2 (environment + contract, #1025) and v1 of each exchange are read back in one call; an empty v2 document is stored, not treated as a delete', async () => {
      await clearStates();
      const V2 = 'drawings:v2:live:BTC-USDT-PERP' as const;
      const BG = 'drawings:v1:bitget:live:BTC-USDT-PERP' as const;
      const empty = { version: 1, drawings: [] };
      const v1 = { version: 1, drawings: [{ id: 'dw-1', type: 'hline' }] };
      expect((await lib.writeChartState(ME, BTC, v1)).ok).toBe(true);
      expect((await lib.writeChartState(ME, V2, empty)).ok).toBe(true);
      const got = await lib.readChartStates(ME, [IND, V2, BTC, BG]);
      expect(new Map(got.map((g) => [g.key, g.value]))).toEqual(
        new Map<string, unknown>([
          [V2, empty],
          [BTC, v1],
        ]),
      );
    });

    test('what was written reads back; keys never written are absent from the result', async () => {
      await clearStates();
      const doc = { version: 1, drawings: [{ id: 'h1', type: 'hline' }] };
      const w = await lib.writeChartState(
        ME,
        BTC,
        doc,
        new Date(1_800_000_000_000),
      );
      expect(w).toEqual({ ok: true, updatedAt: 1_800_000_000_000 });
      const got = await lib.readChartStates(ME, [BTC, IND]);
      expect(got).toEqual([
        { key: BTC, value: doc, updatedAt: 1_800_000_000_000 },
      ]);
    });

    test('whole-value overwrite: writing the same key twice keeps only the latter', async () => {
      await clearStates();
      await lib.writeChartState(ME, IND, ['sma']);
      await lib.writeChartState(ME, IND, [
        'rsi',
        { type: 'ema', hidden: true },
      ]);
      const got = await lib.readChartStates(ME, [IND]);
      expect(got.map((g) => g.value)).toEqual([
        ['rsi', { type: 'ema', hidden: true }],
      ]);
    });

    test('reads and writes only its own keys: same-named keys of others cannot be read, overwritten or deleted', async () => {
      await clearStates();
      await lib.writeChartState(OTHER, BTC, {
        version: 1,
        drawings: ['theirs'],
      });
      expect(await lib.readChartStates(ME, [BTC])).toEqual([]);
      await lib.writeChartState(ME, BTC, { version: 1, drawings: ['mine'] });
      await lib.writeChartState(ME, BTC, null);
      const theirs = await lib.readChartStates(OTHER, [BTC]);
      expect(theirs.map((g) => g.value)).toEqual([
        { version: 1, drawings: ['theirs'] },
      ]);
    });

    test('value=null deletes; deleting a nonexistent key also succeeds', async () => {
      await clearStates();
      await lib.writeChartState(ME, BTC, { version: 1, drawings: ['x'] });
      expect(await lib.writeChartState(ME, BTC, null)).toEqual({
        ok: true,
        updatedAt: null,
      });
      expect(await lib.readChartStates(ME, [BTC])).toEqual([]);
      expect(await lib.writeChartState(ME, BTC, null)).toEqual({
        ok: true,
        updatedAt: null,
      });
    });

    test('key count at the cap: new key gets 409, existing keys can still be overwritten and deleted', async () => {
      await clearStates();
      // Fill straight to the cap (keys use the valid shape, so it doesn't look
      // like validation was bypassed)
      await conn().execute(sql`
      insert into hoko.chart_states (user_id, key, value)
      select ${ME}, 'drawings:v1:okx:live:C' || g || '-USDT-PERP', '{"version":1,"drawings":[]}'::jsonb
        from generate_series(1, ${CHART_STATES_MAX}) g`);
      const fresh = await lib.writeChartState(ME, IND, ['sma']);
      expect(fresh).toEqual({ ok: false, error: 'chart_states_full' });
      const over = await lib.writeChartState(
        ME,
        'drawings:v1:okx:live:C1-USDT-PERP',
        { version: 1, drawings: ['still ok'] },
      );
      expect(over.ok).toBe(true);
      expect(
        (
          await lib.writeChartState(
            ME,
            'drawings:v1:okx:live:C2-USDT-PERP',
            null,
          )
        ).ok,
      ).toBe(true);
      // Deleting one frees a slot again
      expect((await lib.writeChartState(ME, IND, ['sma'])).ok).toBe(true);
    });
  },
);
