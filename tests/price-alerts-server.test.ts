/**
 * Chart price alerts on the server (#2025, #2064): **real-database
 * integration** for api's writes — create idempotent by the client's id,
 * edits under a row lock through the shared `@hoko/price-alerts` ops, the
 * phase-1 import idempotent by id, alerts following / leaving with their
 * drawing, and ownership. The DB group skips when the database is
 * unreachable; red outright under `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: the drawing match is a jsonb path in SQL, and the
 * projection columns engine loads by (`status`) must move with the doc in
 * the same statement — a fake would test neither.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  applyAlertPatch,
  pauseAlert,
  rearmAlert,
  resumeAlert,
} from '@hoko/price-alerts';
import {
  type PriceAlert,
  type PriceAlertCreateRequest,
  priceAlert,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'price-alerts-server',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '价格提醒服务端（#2025）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000002025';
const OTHER = '00000000-0000-4000-8000-000000012025';

type Lib = typeof import('../apps/api/src/lib/price-alerts');
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-a025-${seq.toString(16).padStart(12, '0')}`;
}

const T0 = Date.UTC(2026, 11, 8, 2, 0);

function create(over: Partial<PriceAlertCreateRequest> = {}) {
  return {
    id: uid(),
    exchange: 'bitget',
    env: 'demo',
    symbol: 'ETH-USDT-PERP',
    target: { kind: 'price', price: '3000' },
    condition: 'cross',
    frequency: { kind: 'once' },
    ...over,
  } as PriceAlertCreateRequest;
}

function lineCreate(drawingId: string, symbol = 'ETH-USDT-PERP') {
  return create({
    symbol,
    target: {
      kind: 'line',
      drawingId,
      tool: 'hline',
      anchors: [{ time: T0, price: '3000' }],
      extend: { left: true, right: true },
      scale: 'linear',
    },
  });
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER]) {
    await db.execute(
      sql`delete from hoko.price_alerts where user_id = ${user}`,
    );
    await db.execute(
      sql`delete from hoko.price_alert_firings where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:price-alerts-2025' },
      { id: OTHER, privyDid: 'test:price-alerts-2025-other' },
    ),
  );
  lib = await import('../apps/api/src/lib/price-alerts');
});

afterAll(async () => {
  await cleanup();
});

async function statusColumn(id: string): Promise<string | undefined> {
  const rows = (await conn().execute(
    sql`select status from hoko.price_alerts where id = ${id}`,
  )) as unknown as { status: string }[];
  return rows[0]?.status;
}

describe.skipIf(!DB_UP)('price alerts on the server (#2025)', () => {
  test('create: active, under the client id; the same id again returns it', async () => {
    const req = create();
    const r = await lib.createPriceAlert(USER, req, T0);
    expect(r).toMatchObject({
      ok: true,
      alert: { id: req.id, status: 'active' },
    });
    const again = await lib.createPriceAlert(USER, req, T0 + 1000);
    expect(again.ok && again.alert.createdAt).toBe(T0);
    const list = await lib.listPriceAlerts(USER);
    expect(list.alerts.filter((a) => a.id === req.id)).toHaveLength(1);
  });

  test("another account's id is refused, never overwritten", async () => {
    const req = create();
    await lib.createPriceAlert(USER, req, T0);
    const r = await lib.createPriceAlert(OTHER, req, T0);
    expect(r).toEqual({ ok: false, status: 409, error: 'id_taken' });
    expect((await lib.listPriceAlerts(OTHER)).alerts).toHaveLength(0);
  });

  test('edits go through the shared ops; the status column moves with the doc', async () => {
    const req = create({ frequency: { kind: 'every', cooldownSec: 60 } });
    await lib.createPriceAlert(USER, req, T0);
    const moved = await lib.updatePriceAlert(USER, req.id, (a) =>
      applyAlertPatch(a, { target: { kind: 'price', price: '3100' } }, T0 + 5),
    );
    expect(moved.ok && moved.alert.armedAt).toBe(T0 + 5);

    const paused = await lib.updatePriceAlert(USER, req.id, pauseAlert);
    expect(paused.ok && paused.alert.status).toBe('paused');
    expect(await statusColumn(req.id)).toBe('paused');
    // Pausing twice doesn't apply
    expect(await lib.updatePriceAlert(USER, req.id, pauseAlert)).toEqual({
      ok: false,
      status: 409,
      error: 'not_applicable',
    });
    const resumed = await lib.updatePriceAlert(USER, req.id, resumeAlert);
    expect(resumed.ok && resumed.alert.status).toBe('active');
    expect(await statusColumn(req.id)).toBe('active');
  });

  test('re-arm a fired alert; a result the schema rejects writes nothing', async () => {
    const req = create();
    await lib.createPriceAlert(USER, req, T0);
    await conn().execute(sql`
      update hoko.price_alerts
         set status = 'triggered',
             doc = doc || ${JSON.stringify({
               status: 'triggered',
               triggeredAt: T0 + 1,
               lastTriggeredAt: T0 + 1,
               triggerCount: 1,
             })}::jsonb
       where id = ${req.id}`);
    const r = await lib.updatePriceAlert(USER, req.id, (a) =>
      rearmAlert(a, T0 + 10),
    );
    expect(r.ok && r.alert).toMatchObject({
      status: 'active',
      armedAt: T0 + 10,
    });

    // A channel condition on a single price: invalid as a whole
    const bad = await lib.updatePriceAlert(USER, req.id, (a) => ({
      ...a,
      condition: 'enterChannel',
    }));
    expect(bad).toEqual({ ok: false, status: 422, error: 'invalid_alert' });
    const list = await lib.listPriceAlerts(USER);
    expect(list.alerts.find((a) => a.id === req.id)?.condition).toBe('cross');
  });

  test("someone else's alert is a 404, like a missing one", async () => {
    const req = create();
    await lib.createPriceAlert(USER, req, T0);
    expect(await lib.updatePriceAlert(OTHER, req.id, pauseAlert)).toEqual({
      ok: false,
      status: 404,
      error: 'not_found',
    });
    await lib.deletePriceAlert(OTHER, req.id);
    expect(await statusColumn(req.id)).toBe('active');
  });

  test('import: as is, idempotent by id; ids of another account are skipped', async () => {
    const mine: PriceAlert = priceAlert.parse({
      ...create(),
      status: 'triggered',
      createdAt: T0 - 60_000,
      triggeredAt: T0 - 1000,
      lastTriggeredAt: T0 - 1000,
      triggerCount: 1,
    });
    const theirs = create();
    await lib.createPriceAlert(OTHER, theirs, T0);
    const theirsAsMine = priceAlert.parse({
      ...theirs,
      status: 'active',
      createdAt: T0,
    });

    const first = await lib.importPriceAlerts(USER, [mine, theirsAsMine]);
    expect(first).toEqual({
      added: [mine.id],
      existing: [],
      skipped: [theirs.id],
    });
    const second = await lib.importPriceAlerts(USER, [mine]);
    expect(second).toEqual({ added: [], existing: [mine.id], skipped: [] });

    const got = (await lib.listPriceAlerts(USER)).alerts.find(
      (a) => a.id === mine.id,
    );
    expect(got).toEqual(mine);
    expect(await statusColumn(mine.id)).toBe('triggered');
  });

  test('a drawing moved: only its alerts on that env + contract follow', async () => {
    const a = lineCreate('dw-7');
    const sameIdOtherContract = lineCreate('dw-7', 'BTC-USDT-PERP');
    await lib.createPriceAlert(USER, a, T0);
    await lib.createPriceAlert(USER, sameIdOtherContract, T0);
    const moved = await lib.moveDrawingAlerts(USER, {
      env: 'demo',
      symbol: 'ETH-USDT-PERP',
      drawingId: 'dw-7',
      anchors: [{ time: T0, price: '3050' }],
    });
    expect(moved.map((m) => m.id)).toEqual([a.id]);
    const list = (await lib.listPriceAlerts(USER)).alerts;
    const price = (id: string) => {
      const t = list.find((x) => x.id === id)?.target;
      return t?.kind === 'line' ? t.anchors[0]?.price : undefined;
    };
    expect(price(a.id)).toBe('3050');
    expect(price(sameIdOtherContract.id)).toBe('3000');
  });

  test('a drawing deleted: its alerts go and come back as they were', async () => {
    const a = lineCreate('dw-9');
    await lib.createPriceAlert(USER, a, T0);
    const removed = await lib.removeDrawingAlerts(USER, {
      env: 'demo',
      symbol: 'ETH-USDT-PERP',
      drawingId: 'dw-9',
    });
    expect(removed.map((r) => r.id)).toEqual([a.id]);
    expect(await statusColumn(a.id)).toBeUndefined();
    const back = await lib.importPriceAlerts(USER, removed);
    expect(back.added).toEqual([a.id]);
  });

  test('clear ended: only the ids given, only the caller’s, only ended ones', async () => {
    const ended = (
      status: 'triggered' | 'expired',
      over: Partial<PriceAlert> = {},
    ) =>
      priceAlert.parse({
        ...create(),
        status,
        createdAt: T0,
        ...(status === 'triggered'
          ? { triggeredAt: T0 + 1, lastTriggeredAt: T0 + 1 }
          : { end: { kind: 'at', at: T0 + 1 } }),
        ...over,
      });
    const fired = ended('triggered');
    const expired = ended('expired');
    // Fired after the page loaded: the page never sent its id
    const unseen = ended('triggered');
    // Re-enabled in another tab after this one loaded
    const rearmed = create();
    const theirs = ended('triggered');
    await lib.importPriceAlerts(USER, [fired, expired, unseen]);
    await lib.createPriceAlert(USER, rearmed, T0);
    await lib.importPriceAlerts(OTHER, [theirs]);

    const removed = await lib.clearEndedPriceAlerts(USER, [
      fired.id,
      expired.id,
      rearmed.id,
      theirs.id,
    ]);
    expect(removed.toSorted()).toEqual([fired.id, expired.id].toSorted());
    expect(await statusColumn(fired.id)).toBeUndefined();
    expect(await statusColumn(expired.id)).toBeUndefined();
    expect(await statusColumn(unseen.id)).toBe('triggered');
    expect(await statusColumn(rearmed.id)).toBe('active');
    expect(await statusColumn(theirs.id)).toBe('triggered');
  });

  test('the list is the caller’s only, firings newest first', async () => {
    const req = create();
    await lib.createPriceAlert(USER, req, T0);
    for (const [user, ms] of [
      [USER, 1],
      [USER, 2],
      [OTHER, 3],
    ] as const) {
      await conn().execute(sql`
        insert into hoko.price_alert_firings
          (user_id, alert_id, fired_at, exchange, env, symbol, price, level,
           direction)
        values (${user}, ${req.id}, ${new Date(T0 + ms).toISOString()},
                'bitget', 'demo', 'ETH-USDT-PERP', 3001, 3000, 'up')`);
    }
    const list = await lib.listPriceAlerts(USER);
    expect(list.firings.map((f) => f.firedAt)).toEqual([T0 + 2, T0 + 1]);
    expect(list.alerts.every((a) => a.exchange === 'bitget')).toBe(true);
    expect((await lib.listPriceAlerts(OTHER)).firings).toHaveLength(1);
  });
});
