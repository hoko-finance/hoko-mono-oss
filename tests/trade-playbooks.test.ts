/**
 * Trade playbooks (#2081): **real-database integration** for api's storage —
 * CRUD, the per-user cap (409 `playbook_limit`, also under concurrent
 * creates), the `updated_at` compare-and-set (409 `playbook_conflict` with
 * the latest version), and ownership (someone else's is a 404 on every
 * path). The DB group skips when the database is unreachable; red outright
 * under `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: the version check compares a millisecond timestamp
 * column against what the client got back as epoch ms — a fake store
 * would not round-trip it through the column at all; and the cap rests on
 * a row lock.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  TRADE_PLAYBOOK_MAX_PER_USER,
  type TradePlaybookDoc,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'trade-playbooks',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '交易手册（#2081）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000002081';
const OTHER = '00000000-0000-4000-8000-000000012081';
const FULL = '00000000-0000-4000-8000-000000022081';
const MISSING = '00000000-0000-4000-a081-000000000000';

type Lib = typeof import('../apps/api/src/lib/trade-playbooks');
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

const doc = (text: string): TradePlaybookDoc => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text }] },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: true },
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      ],
    },
  ],
});

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER, FULL]) {
    await db.execute(
      sql`delete from hoko.trade_playbooks where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:trade-playbooks-2081' },
      { id: OTHER, privyDid: 'test:trade-playbooks-2081-other' },
      { id: FULL, privyDid: 'test:trade-playbooks-2081-full' },
    ),
  );
  lib = await import('../apps/api/src/lib/trade-playbooks');
});

afterAll(async () => {
  await cleanup();
});

async function mustCreate(
  user: string,
  title: string,
  body?: TradePlaybookDoc,
) {
  const r = await lib.createTradePlaybook(user, {
    title,
    ...(body ? { body } : {}),
  });
  if (!r.ok) throw new Error(`create failed: ${r.error}`);
  return r.playbook;
}

describe.skipIf(!DB_UP)('trade playbooks (#2081)', () => {
  test('create → get → list; body defaults to an empty document; plain column is the projection', async () => {
    const empty = await mustCreate(USER, '空白');
    expect(empty.body).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph' }],
    });
    const p = await mustCreate(USER, '突破', doc('看量'));
    expect(p.createdAt).toBe(p.updatedAt);
    expect(await lib.getTradePlaybook(USER, p.id)).toEqual(p);
    const [row] = (await conn().execute(
      sql`select plain from hoko.trade_playbooks where id = ${p.id}`,
    )) as unknown as { plain: string }[];
    expect(row?.plain).toBe('看量\n☑ 看量');
    const list = await lib.listTradePlaybooks(USER);
    expect(list.map((s) => s.id)).toEqual([p.id, empty.id]);
    expect(list[0]).toEqual({
      id: p.id,
      title: '突破',
      updatedAt: p.updatedAt,
    });
  });

  test('update with the current updatedAt lands, moves updatedAt forward and reorders the list', async () => {
    const a = await mustCreate(USER, 'A');
    const b = await mustCreate(USER, 'B');
    const r = await lib.updateTradePlaybook(USER, a.id, {
      title: 'A2',
      baseUpdatedAt: a.updatedAt,
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.playbook.title).toBe('A2');
    expect(r.playbook.body).toEqual(a.body);
    expect(r.playbook.updatedAt).toBeGreaterThan(a.updatedAt);
    expect(r.playbook.updatedAt).toBeGreaterThan(b.updatedAt);
    // The value handed out round-trips: chaining saves on it keeps working
    const r2 = await lib.updateTradePlaybook(USER, a.id, {
      body: doc('新规则'),
      baseUpdatedAt: r.playbook.updatedAt,
    });
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.playbook.title).toBe('A2');
    expect(r2.playbook.body).toEqual(doc('新规则'));
    expect(await lib.getTradePlaybook(USER, a.id)).toEqual(r2.playbook);
    const ids = (await lib.listTradePlaybooks(USER)).map((s) => s.id);
    expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
  });

  test('a stale baseUpdatedAt is refused with 409 playbook_conflict carrying the latest version, nothing written', async () => {
    const p = await mustCreate(USER, '冲突', doc('v1'));
    const first = await lib.updateTradePlaybook(USER, p.id, {
      body: doc('设备一'),
      baseUpdatedAt: p.updatedAt,
    });
    if (!first.ok) throw new Error(first.error);
    const second = await lib.updateTradePlaybook(USER, p.id, {
      body: doc('设备二'),
      baseUpdatedAt: p.updatedAt,
    });
    expect(second).toEqual({
      ok: false,
      status: 409,
      error: 'playbook_conflict',
      playbook: first.playbook,
    });
    expect((await lib.getTradePlaybook(USER, p.id))?.body).toEqual(
      doc('设备一'),
    );
    // Off by one millisecond is still a different version
    const off = await lib.updateTradePlaybook(USER, p.id, {
      title: 'x',
      baseUpdatedAt: first.playbook.updatedAt - 1,
    });
    expect(off.ok).toBe(false);
  });

  test('two saves in the same millisecond on the same base: exactly one lands', async () => {
    const p = await mustCreate(USER, '并发');
    const rs = await Promise.all(
      ['一', '二', '三'].map((t) =>
        lib.updateTradePlaybook(USER, p.id, {
          title: t,
          baseUpdatedAt: p.updatedAt,
        }),
      ),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(
      rs.filter((r) => !r.ok && r.error === 'playbook_conflict'),
    ).toHaveLength(2);
  });

  test("someone else's playbook is a 404 on get / update / delete, and absent from their list", async () => {
    const p = await mustCreate(USER, '私有', doc('不给看'));
    expect(await lib.getTradePlaybook(OTHER, p.id)).toBeUndefined();
    expect(
      await lib.updateTradePlaybook(OTHER, p.id, {
        title: '改',
        baseUpdatedAt: p.updatedAt,
      }),
    ).toEqual({ ok: false, status: 404, error: 'not_found' });
    expect(await lib.deleteTradePlaybook(OTHER, p.id)).toBe(false);
    expect(
      (await lib.listTradePlaybooks(OTHER)).map((s) => s.id),
    ).not.toContain(p.id);
    // Untouched
    expect(await lib.getTradePlaybook(USER, p.id)).toEqual(p);
    // And a missing id reads the same
    expect(await lib.getTradePlaybook(USER, MISSING)).toBeUndefined();
  });

  test('delete removes it; a second delete is a 404', async () => {
    const p = await mustCreate(USER, '删除');
    expect(await lib.deleteTradePlaybook(USER, p.id)).toBe(true);
    expect(await lib.getTradePlaybook(USER, p.id)).toBeUndefined();
    expect(await lib.deleteTradePlaybook(USER, p.id)).toBe(false);
    expect(
      await lib.updateTradePlaybook(USER, p.id, {
        title: 'x',
        baseUpdatedAt: p.updatedAt,
      }),
    ).toEqual({ ok: false, status: 404, error: 'not_found' });
  });

  test(`at ${TRADE_PLAYBOOK_MAX_PER_USER} per user the next create is 409 playbook_limit, even when sent concurrently`, async () => {
    // Fill to two short of the cap, then race five creates for two slots
    for (let i = 0; i < TRADE_PLAYBOOK_MAX_PER_USER - 2; i++) {
      await mustCreate(FULL, `#${i}`);
    }
    const rs = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        lib.createTradePlaybook(FULL, { title: `race ${i}` }),
      ),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(2);
    for (const r of rs.filter((r) => !r.ok)) {
      expect(r).toEqual({
        ok: false,
        status: 409,
        error: 'playbook_limit',
        limit: TRADE_PLAYBOOK_MAX_PER_USER,
      });
    }
    expect(await lib.listTradePlaybooks(FULL)).toHaveLength(
      TRADE_PLAYBOOK_MAX_PER_USER,
    );
    // Another user's cap is their own
    expect((await lib.createTradePlaybook(OTHER, { title: 'ok' })).ok).toBe(
      true,
    );
    // Deleting one frees a slot
    const [one] = await lib.listTradePlaybooks(FULL);
    await lib.deleteTradePlaybook(FULL, one?.id ?? MISSING);
    expect((await lib.createTradePlaybook(FULL, { title: 'again' })).ok).toBe(
      true,
    );
  });
});
