/**
 * engine's price alert monitor (#2025, #2065): **real-database
 * integration** for the write path a tick sets off — the alert's update,
 * its firing row and the notification row, and that two evaluators on the
 * same crossing (a second engine, a rolling deploy) still make one of each.
 * The feed is a fake `PriceBus` that hands the test the tick listener; the
 * notification goes through the real `emitNotification` (the test user has
 * no push subscription or Telegram binding, so nothing leaves the box).
 *
 * Skips when the database is unreachable; red under `REQUIRE_TEST_INFRA=1`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { InstrumentRef, Ticker } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'price-alerts-engine',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '价格提醒 engine 判定（#2025）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000022025';
const ALERT = '00000000-0000-4000-b025-000000000001';

type Monitor = typeof import('../apps/engine/src/price-alerts/monitor');
type Api = typeof import('../apps/api/src/lib/price-alerts');
let monitorMod: Monitor;
let api: Api;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/** A PriceBus stand-in: records listeners so the test can push ticks */
class FakeBus {
  readonly listeners = new Map<string, Set<(t: Ticker) => void>>();
  subscribeTicker(
    env: string,
    ref: InstrumentRef,
    listener?: (t: Ticker) => void,
  ): () => void {
    const key = `${ref.exchange}:${env}:${ref.symbol}`;
    const set = this.listeners.get(key) ?? new Set();
    if (listener) set.add(listener);
    this.listeners.set(key, set);
    return () => {
      if (listener) set.delete(listener);
    };
  }
  push(key: string, last: string, ts: number): void {
    for (const l of this.listeners.get(key) ?? [])
      l({ last, ts } as unknown as Ticker);
  }
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.price_alerts where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.price_alert_firings where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({ id: USER, privyDid: 'test:price-alerts-engine-2025' }),
  );
  api = await import('../apps/api/src/lib/price-alerts');
  monitorMod = await import('../apps/engine/src/price-alerts/monitor');
});

afterAll(async () => {
  await cleanup();
});

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function counts() {
  const rows = (await conn().execute(sql`
    select
      (select count(*)::int from hoko.price_alert_firings where user_id = ${USER}) as firings,
      (select count(*)::int from hoko.notifications
        where user_id = ${USER} and category = 'price') as notes,
      (select status from hoko.price_alerts where id = ${ALERT}) as status`)) as unknown as {
    firings: number;
    notes: number;
    status: string;
  }[];
  return rows[0] ?? { firings: -1, notes: -1, status: '' };
}

describe.skipIf(!DB_UP)('price alert monitor (#2025)', () => {
  test('a crossing seen by two monitors is recorded and notified once', async () => {
    const created = await api.createPriceAlert(USER, {
      id: ALERT,
      exchange: 'bitget',
      env: 'demo',
      symbol: 'ETH-USDT-PERP',
      target: { kind: 'price', price: '3000' },
      condition: 'cross',
      frequency: { kind: 'once' },
      channels: { push: false, telegram: false },
    });
    expect(created.ok).toBe(true);

    const bus = new FakeBus();
    const busy = bus as unknown as ConstructorParameters<
      Monitor['PriceAlertMonitor']
    >[0];
    const a = new monitorMod.PriceAlertMonitor(busy);
    const b = new monitorMod.PriceAlertMonitor(busy);
    await a.start();
    await b.start();
    try {
      const key = 'bitget:demo:ETH-USDT-PERP';
      expect(bus.listeners.get(key)?.size).toBe(2);
      const t = Date.now();
      bus.push(key, '2990', t);
      bus.push(key, '3001', t + 1000);
      const c = await until(counts, (v) => v.notes >= 1 && v.firings >= 1);
      // Give the losing transaction time to finish (and not write)
      await new Promise((r) => setTimeout(r, 300));
      const final = await counts();
      expect(final).toEqual({ firings: 1, notes: 1, status: 'triggered' });
      expect(c.status).toBe('triggered');

      const list = await api.listPriceAlerts(USER);
      expect(list.alerts[0]).toMatchObject({
        status: 'triggered',
        triggerCount: 1,
      });
      expect(list.firings[0]).toMatchObject({
        alertId: ALERT,
        price: 3001,
        level: 3000,
        direction: 'up',
        late: false,
      });
    } finally {
      await a.stop();
      await b.stop();
    }
  });
});
