/**
 * Real-DB regression for the failure classification and snapshot writes of
 * protection rebuild on ack_unknown template orders (Issue #523).
 *
 * All of these mistakes are silent:
 * - A transient failure (409 lock conflict / 503 lock service / 502 position
 *   lookup failed) writes `platform_create_failed` permanently on first try,
 *   leaving the order unprotected for good;
 * - Rebuild hung off a reconcile loop that only scans in-flight rows, so once
 *   the order reaches filled it never comes back in — the "retry next round"
 *   doesn't exist (the candidate-scan group);
 * - Writing the missing marker spread the old row and wrote back the whole
 *   `tpsl`, wiping trail entries appended concurrently;
 * - A position already protected by a position-level set (#1492) answers
 *   409 `position_protection_active`, which read as transient: retried for
 *   the window, then ALERTed and marked missing (the `superseded` cases).
 *
 * The real attach (attachOrderTpsl) decrypts credentials and hits the
 * exchange; an injected stub stands in here, verifying only this module's own
 * classification, candidates and SQL.
 */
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
import { orderStatusEnum } from '../packages/db/src/schema';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'ack-unknown-protection-rebuild',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'ack_unknown 补保护的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000523001';
const ACC = '00000000-0000-4000-8000-000000523002';
const TPL = '00000000-0000-4000-8000-000000523003';
/**
 * ack_unknown order already advanced to filled by reconcile (incident shape)
 */
const ORDER = '00000000-0000-4000-8000-000000523004';
/** Control rows for the candidate scan */
const OLD = '00000000-0000-4000-8000-000000523005';
const TOUCHED = '00000000-0000-4000-8000-000000523006';
const MARKED = '00000000-0000-4000-8000-000000523007';
const NORMAL = '00000000-0000-4000-8000-000000523008';
const PENDING = '00000000-0000-4000-8000-000000523009';
/**
 * The four rows of Issue #545 (terminal state after the IOC remainder is
 * canceled × with/without fills)
 */
const CANCELED_PARTIAL = '00000000-0000-4000-8000-000000523011';
const EXPIRED_PARTIAL = '00000000-0000-4000-8000-000000523012';
const CANCELED_ZERO = '00000000-0000-4000-8000-000000523013';
const SYMBOL = 'ACKREBUILD-USD-261231-100000-C';

type Lib = typeof import('../apps/api/src/lib/tpsl-amend');
type Attach = NonNullable<
  NonNullable<Parameters<Lib['rebuildProtectionAfterAckUnknown']>[1]>['attach']
>;

/**
 * Module loads at top level: the pure-function group doesn't depend on DB
 * reachability (same as terminal-order-fill-repair)
 */
const amendLib = await import('../apps/api/src/lib/tpsl-amend').catch((e) => {
  console.warn(
    '[ack-unknown-protection-rebuild] 模块加载失败，相关用例跳过：',
    e,
  );
  return undefined;
});

function lib(): Lib {
  if (!amendLib) throw new Error('tpsl-amend unavailable');
  return amendLib as Lib;
}

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/** The stored strategy: a rule list, the only format (#1491) */
const RULES = {
  breakevenAfterTp: false,
  optionRules: [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '30',
      ratio: '100',
      exec: 'market',
      source: 'premium',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '15',
      ratio: '100',
      exec: 'market',
      source: 'premium',
    },
  ],
};

/**
 * The snapshot option-order's catch branch writes: only strategy and rules,
 * attached/deferred empty
 */
const ACK_SNAPSHOT = {
  templateId: TPL,
  templateVersion: 1,
  name: 'ack-rebuild',
  mode: 'pro',
  rules: RULES,
  anchorPremium: '0.05',
  origin: 'direct',
  anchorSource: 'order_price',
};

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedOrder(
  id: string,
  opts: {
    status?: string;
    /** Filled quantity (base), default 1 */
    filled?: string;
    rejectReason?: string | null;
    createdAgoMs?: number;
    tpsl?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const createdAt = new Date(Date.now() - (opts.createdAgoMs ?? 60_000));
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, price, quantity,
       filled_quantity, avg_fill_price, status, reject_reason, template_id,
       template_version, tpsl, created_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${`ex-${id}`}, ${`cl-${id}`}, 'buy', 'limit', '0.05', '1',
            ${opts.filled ?? '1'},
            '0.05', ${opts.status ?? 'filled'}::hoko.order_status,
            ${opts.rejectReason === undefined ? 'ack_unknown' : opts.rejectReason},
            ${TPL}, 1, ${JSON.stringify(opts.tpsl ?? ACK_SNAPSHOT)}::jsonb,
            ${createdAt.toISOString()}::timestamptz)
  `);
}

async function readRow(id: string) {
  const rows = await conn().execute<{
    tpsl: Record<string, unknown> & {
      deferred?: { leg: string; reason: string }[];
      amendments?: unknown[];
    };
  }>(sql`select tpsl from hoko.orders where id = ${id}`);
  const row = rows[0];
  if (!row) throw new Error(`row ${id} missing`);
  return row;
}

/**
 * Read the row back via drizzle select (rebuild takes the $inferSelect shape)
 */
async function loadRow(id: string) {
  const { orders } = await import('../packages/db/src/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await conn().select().from(orders).where(eq(orders.id, id));
  if (!row) throw new Error(`row ${id} missing`);
  return row;
}

const failWith =
  (status: 409 | 422 | 500 | 502 | 503, error: string): Attach =>
  async () => ({ ok: false, status, error });

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:ack-unknown-rebuild',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')
  `);
  await conn().execute(sql`
    insert into hoko.tpsl_templates (id, user_id, name, scope, mode, version)
    values (${TPL}::uuid, ${USER}::uuid, 'ack-rebuild', 'option', 'pro', 1)
  `);
});

beforeEach(async () => {
  if (!DB_UP) return;
  await conn().execute(sql`delete from hoko.orders where user_id = ${USER}`);
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP && amendLib ? test : test.skip;
const pure = amendLib ? test : test.skip;

describe('isTransientRebuildFailure (pure function)', () => {
  pure('409 / 502 / 503 可重试；其余 4xx 与 500 写死', () => {
    const f = (status: 404 | 409 | 422 | 500 | 502 | 503) =>
      lib().isTransientRebuildFailure({ ok: false, status, error: 'x' });
    expect(f(409)).toBe(true);
    expect(f(502)).toBe(true);
    expect(f(503)).toBe(true);
    expect(f(422)).toBe(false);
    expect(f(404)).toBe(false);
    expect(f(500)).toBe(false);
  });
});

describe('rebuildProtectionAfterAckUnknown: failure classification', () => {
  for (const [status, error] of [
    [503, 'lock_unavailable'],
    [409, 'close_in_progress'],
    [502, 'exchange upstream error'],
  ] as const) {
    t(`${status} ${error}（重试窗内）→ 什么都不写，留给下一轮`, async () => {
      await seedOrder(ORDER);
      const out = await lib().rebuildProtectionAfterAckUnknown(
        await loadRow(ORDER),
        { attach: failWith(status, error) },
      );
      expect(out).toBe('retry');
      const { tpsl } = await readRow(ORDER);
      expect(tpsl.deferred ?? []).toEqual([]);
      // Still selected next round
      const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map(
        (r) => r.id,
      );
      expect(ids).toContain(ORDER);
    });
  }

  t('补挂抛异常（DB 抖动等）→ 同暂时性失败处理', async () => {
    await seedOrder(ORDER);
    const out = await lib().rebuildProtectionAfterAckUnknown(
      await loadRow(ORDER),
      {
        attach: async () => {
          throw new Error('connection reset');
        },
      },
    );
    expect(out).toBe('retry');
    expect((await readRow(ORDER)).tpsl.deferred ?? []).toEqual([]);
  });

  t('暂时性失败但重试窗已过 → 写缺位，不再被选中', async () => {
    await seedOrder(ORDER, {
      createdAgoMs: lib().ACK_UNKNOWN_REBUILD_RETRY_MS + 60_000,
    });
    const out = await lib().rebuildProtectionAfterAckUnknown(
      await loadRow(ORDER),
      { attach: failWith(503, 'lock_unavailable') },
    );
    expect(out).toBe('failed');
    const { tpsl } = await readRow(ORDER);
    expect(tpsl.deferred).toEqual([
      { leg: 'takeProfit', reason: 'platform_create_failed' },
      { leg: 'stopLoss', reason: 'platform_create_failed' },
    ]);
    const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map((r) => r.id);
    expect(ids).not.toContain(ORDER);
  });

  t('确定性失败（422 position_gone）→ 当场写缺位', async () => {
    await seedOrder(ORDER);
    const out = await lib().rebuildProtectionAfterAckUnknown(
      await loadRow(ORDER),
      { attach: failWith(422, 'position_gone') },
    );
    expect(out).toBe('failed');
    expect((await readRow(ORDER)).tpsl.deferred).toHaveLength(2);
  });

  /**
   * #1492 stage 7: the position is protected by a position-level set, so the
   * attach's 409 `position_protection_active` is no failure. It must not take
   * the transient branch (a 409 would otherwise retry for 30 min, then
   * ALERT and mark `platform_create_failed` — the panel would claim missing
   * protection the set provides). The real attach against a live set is in
   * option-protection-set.test.ts.
   */
  t(
    '409 position_protection_active → superseded: detached, no missing mark, not selected again',
    async () => {
      await seedOrder(ORDER);
      const out = await lib().rebuildProtectionAfterAckUnknown(
        await loadRow(ORDER),
        { attach: failWith(409, 'position_protection_active') },
      );
      expect(out).toBe('superseded');
      const { tpsl } = await readRow(ORDER);
      expect(tpsl.deferred ?? []).toEqual([]);
      expect(tpsl.currentTemplate).toBe('custom');
      expect(tpsl.amendments).toMatchObject([
        {
          kind: 'template_rebound',
          actor: 'system',
          to: 'custom',
          reason: 'position_protection',
        },
      ]);
      // Out of template propagation (decision a): the attribution columns go
      expect((await loadRow(ORDER)).templateId).toBeNull();
      const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map(
        (r) => r.id,
      );
      expect(ids).not.toContain(ORDER);
    },
  );

  t('superseded past the retry window too: still no failure mark', async () => {
    await seedOrder(ORDER, {
      createdAgoMs: lib().ACK_UNKNOWN_REBUILD_RETRY_MS + 60_000,
    });
    const out = await lib().rebuildProtectionAfterAckUnknown(
      await loadRow(ORDER),
      { attach: failWith(409, 'position_protection_active') },
    );
    expect(out).toBe('superseded');
    expect((await readRow(ORDER)).tpsl.deferred ?? []).toEqual([]);
  });

  t(
    'superseded but someone took the order over in between → their state wins, nothing written',
    async () => {
      await seedOrder(ORDER);
      const row = await loadRow(ORDER);
      const out = await lib().rebuildProtectionAfterAckUnknown(row, {
        attach: async () => {
          await conn().execute(sql`
          update hoko.orders
             set tpsl = jsonb_set(tpsl, '{amendments}',
               coalesce(tpsl->'amendments', '[]'::jsonb)
                 || ${JSON.stringify([{ at: 1, kind: 'tpsl_canceled', actor: 'user' }])}::jsonb,
               true)
           where id = ${ORDER}`);
          return {
            ok: false,
            status: 409,
            error: 'position_protection_active',
          };
        },
      });
      expect(out).toBe('skipped');
      const after = await loadRow(ORDER);
      expect(after.templateId).toBe(TPL);
      expect(after.tpsl?.amendments).toHaveLength(1);
    },
  );

  t('已有轨迹（用户取消过设置）→ 不再自动补，桩都不该被调', async () => {
    await seedOrder(ORDER, {
      tpsl: {
        ...ACK_SNAPSHOT,
        amendments: [{ at: Date.now(), kind: 'tpsl_canceled', actor: 'user' }],
      },
    });
    let called = false;
    const out = await lib().rebuildProtectionAfterAckUnknown(
      await loadRow(ORDER),
      {
        attach: async () => {
          called = true;
          return { ok: false, status: 422, error: 'x' };
        },
      },
    );
    expect(out).toBe('skipped');
    expect(called).toBe(false);
  });
});

describe('markAckUnknownProtectionFailed: changes only deferred, does not write back the whole blob', () => {
  t('失败与写入之间并发改了快照的别的键 → 保留', async () => {
    await seedOrder(ORDER);
    const row = await loadRow(ORDER);
    const out = await lib().rebuildProtectionAfterAckUnknown(row, {
      attach: async () => {
        // Simulate another writer (rebind/propagation) changing the current
        // attribution mid-attach
        await conn().execute(sql`
          update hoko.orders
             set tpsl = jsonb_set(tpsl, '{currentTemplate}', '"custom"'::jsonb, true)
           where id = ${ORDER}`);
        return { ok: false, status: 422, error: 'position_gone' };
      },
    });
    expect(out).toBe('failed');
    const { tpsl } = await readRow(ORDER);
    expect(tpsl.currentTemplate).toBe('custom');
    expect(tpsl.deferred).toHaveLength(2);
    expect(tpsl.rules).toEqual(RULES);
  });

  t('失败与写入之间并发追加了轨迹 → 轨迹保留，且不再盖缺位', async () => {
    await seedOrder(ORDER);
    const row = await loadRow(ORDER);
    const out = await lib().rebuildProtectionAfterAckUnknown(row, {
      attach: async () => {
        // Same kind of SQL append as appendOrderAmendment (no order lock held)
        await conn().execute(sql`
          update hoko.orders
             set tpsl = jsonb_set(tpsl, '{amendments}',
               coalesce(tpsl->'amendments', '[]'::jsonb)
                 || ${JSON.stringify([{ at: 1, kind: 'tpsl_attached_later', actor: 'user' }])}::jsonb,
               true)
           where id = ${ORDER}`);
        return { ok: false, status: 422, error: 'position_gone' };
      },
    });
    expect(out).toBe('skipped');
    const { tpsl } = await readRow(ORDER);
    expect(tpsl.amendments).toHaveLength(1);
    expect(tpsl.deferred ?? []).toEqual([]);
  });
});

describe('ackUnknownRebuildCandidates: selects per account, by the current DB value', () => {
  t(
    'filled 行也在内；动过的、已标缺位的、超回看窗的、非 ack_unknown 的都不在',
    async () => {
      await seedOrder(ORDER, { status: 'filled' });
      await seedOrder(PENDING, { status: 'pending' });
      await seedOrder(OLD, { createdAgoMs: 3 * 24 * 3_600_000 });
      await seedOrder(TOUCHED, {
        tpsl: {
          ...ACK_SNAPSHOT,
          amendments: [{ at: 1, kind: 'tpsl_canceled', actor: 'user' }],
        },
      });
      await seedOrder(MARKED, {
        tpsl: {
          ...ACK_SNAPSHOT,
          deferred: [{ leg: 'stopLoss', reason: 'platform_create_failed' }],
        },
      });
      await seedOrder(NORMAL, { rejectReason: null });
      const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map(
        (r) => r.id,
      );
      expect(ids).toEqual([ORDER]);
    },
  );

  t('快照里的数组键是 JSON null 也按空算（与 JS 侧同口径）', async () => {
    await seedOrder(ORDER, {
      tpsl: { ...ACK_SNAPSHOT, attached: null, deferred: null },
    });
    const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map((r) => r.id);
    expect(ids).toEqual([ORDER]);
  });
});

/**
 * Issue #545: the candidate scan and the start of rebuild each had their own
 * `open / partiallyFilled / filled` status whitelist, diverging from the
 * attach entry's `isProtectable` (any fill makes it protectable, status
 * ignored) — an IOC order whose remainder was canceled after a partial fill
 * (canceled; expired on OKX) has a position yet got neither protection nor a
 * missing marker.
 */
describe('ack_unknown protection rebuild uses the same basis as isProtectable (#545)', () => {
  /** Stub: counts calls, returns success */
  function countingAttach(): { attach: Attach; calls: () => number } {
    let n = 0;
    return {
      attach: async (_userId, localOrderId) => {
        n += 1;
        return {
          ok: true,
          localOrderId,
          legs: 2,
          to: { id: TPL, version: 1 },
          unusable: [],
          skippedStages: [],
        };
      },
      calls: () => n,
    };
  }

  t(
    'canceled / expired + 有成交 → 扫到并补建；canceled + 零成交 → 跳过',
    async () => {
      await seedOrder(CANCELED_PARTIAL, { status: 'canceled', filled: '0.4' });
      await seedOrder(EXPIRED_PARTIAL, { status: 'expired', filled: '0.4' });
      await seedOrder(CANCELED_ZERO, { status: 'canceled', filled: '0' });
      await seedOrder(ORDER, { status: 'filled' });
      const ids = new Set(
        (await lib().ackUnknownRebuildCandidates(ACC)).map((r) => r.id),
      );
      expect([...ids].sort()).toEqual(
        [CANCELED_PARTIAL, EXPIRED_PARTIAL, ORDER].sort(),
      );

      for (const [id, want] of [
        [CANCELED_PARTIAL, 'rebuilt'],
        [EXPIRED_PARTIAL, 'rebuilt'],
        [CANCELED_ZERO, 'skipped'],
        [ORDER, 'rebuilt'],
      ] as const) {
        const stub = countingAttach();
        const out = await lib().rebuildProtectionAfterAckUnknown(
          await loadRow(id),
          { attach: stub.attach },
        );
        expect({ id, out, calls: stub.calls() }).toEqual({
          id,
          out: want,
          calls: want === 'rebuilt' ? 1 : 0,
        });
      }
    },
  );

  t(
    'canceled + 有成交但补不上（确定性失败）→ 按 #534 的规则写缺位',
    async () => {
      await seedOrder(CANCELED_PARTIAL, { status: 'canceled', filled: '0.4' });
      const out = await lib().rebuildProtectionAfterAckUnknown(
        await loadRow(CANCELED_PARTIAL),
        { attach: failWith(422, 'position_gone') },
      );
      expect(out).toBe('failed');
      expect((await readRow(CANCELED_PARTIAL)).tpsl.deferred).toEqual([
        { leg: 'takeProfit', reason: 'platform_create_failed' },
        { leg: 'stopLoss', reason: 'platform_create_failed' },
      ]);
    },
  );

  t(
    'expired + 有成交、暂时性失败在重试窗内 → retry，下一轮仍被选中',
    async () => {
      await seedOrder(EXPIRED_PARTIAL, { status: 'expired', filled: '0.4' });
      const out = await lib().rebuildProtectionAfterAckUnknown(
        await loadRow(EXPIRED_PARTIAL),
        { attach: failWith(409, 'close_in_progress') },
      );
      expect(out).toBe('retry');
      const ids = (await lib().ackUnknownRebuildCandidates(ACC)).map(
        (r) => r.id,
      );
      expect(ids).toContain(EXPIRED_PARTIAL);
    },
  );

  /**
   * Anti-drift: the candidate scan (SQL) and rebuild's opening check (JS) are
   * compared cell by cell over **every status × with/without fills**, and
   * aligned with `isProtectable` + "reconcile has settled (not pending)".
   * If anyone adds a status whitelist back on either side, this goes red on
   * that exact cell.
   */
  t(
    '全状态 × 有无成交：SQL 扫描 ⇔ 补保护 ⇔ isProtectable ∧ 非 pending',
    async () => {
      const { isProtectable } = await import('@hoko/tpsl-domain');
      const cells: { id: string; status: string; filled: string }[] = [];
      for (const status of orderStatusEnum.enumValues) {
        for (const filled of ['0', '0.4']) {
          const id = crypto.randomUUID();
          cells.push({ id, status, filled });
          await seedOrder(id, { status, filled });
        }
      }
      const scanned = new Set(
        (await lib().ackUnknownRebuildCandidates(ACC)).map((r) => r.id),
      );
      const mismatches: string[] = [];
      for (const c of cells) {
        const want =
          c.status !== 'pending' &&
          isProtectable({ status: c.status, filledBaseQty: c.filled });
        const stub = countingAttach();
        await lib().rebuildProtectionAfterAckUnknown(await loadRow(c.id), {
          attach: stub.attach,
        });
        const got = { scanned: scanned.has(c.id), attached: stub.calls() > 0 };
        if (got.scanned !== want || got.attached !== want) {
          mismatches.push(
            `${c.status}/${c.filled}: want=${want} scanned=${got.scanned} attached=${got.attached}`,
          );
        }
      }
      expect(mismatches).toEqual([]);
    },
  );
});
