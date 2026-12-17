/**
 * Real-DB integration regression for **reaping orphaned platform legs** and
 * the **scheduled scan set** (internal plan "Perp Plan Order Platform Tpsl
 * Plan" §6 items 2 and 3).
 *
 * ## What this step solves
 * A plan order's platform legs are pre-created as pending, waiting for the
 * exchange-side trigger. If the user cancels that plan order **in the
 * exchange app**, the in-product cancel cascade is never invoked — the legs
 * stay pending forever. That's more than a dirty row: the carrier
 * mutual-exclusion gate counts pending legs as "this direction already has
 * platform protection" (decision D4), so the user can never attach anything
 * on this contract and direction again, while the UI only says
 * "已有本平台监控的保护" (protection already monitored by this platform).
 *
 * ## Why it must hit a real DB
 * Both parts' correctness rests on SQL, and every mistake is silent:
 * - The candidate join missing a `status='pending'` or
 *   `source_order_id is null` would also query and cancel legs **that have
 *   already triggered and filled and are protecting a real position**;
 * - The scan set missing any of its four criteria means some class of
 *   accounts is **never synced in the background** — and the two new ones
 *   here cover exactly the accounts that most need syncing: "only a plan
 *   order placed, no position yet".
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-plan-orphan-legs',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '孤儿腿收割的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000ab01';
/** An account with only plan orders: no position, no in-flight local orders */
const ACC = '00000000-0000-4000-8000-00000000ab02';
const SRC_ORDER = '00000000-0000-4000-8000-00000000ab03';

/**
 * The modules under test load **here**, not squeezed into beforeAll with the
 * real-DB tests.
 *
 * The `orphanPlanLegAction` group below is pure-function checks with nothing
 * to do with DB reachability. They used to share the single import in
 * beforeAll, and beforeAll returns early when `!DB_UP` — if postgres was a
 * beat slow (dbReachable waits only 3 seconds; a cold connection can exceed
 * it) they all became `undefined?.f()`, reported as "Expected 'cancel',
 * Received undefined". A false red unrelated to the logic under test that
 * had to be investigated from scratch every time, and it **only appeared
 * when the machine was slow**, the easiest kind to dismiss as "flaky, just
 * rerun".
 *
 * The module itself loads as long as the `DATABASE_URL` env var is present
 * (lib/env validates at load time without connecting). Actually being unable
 * to connect is handled separately by DB_UP; the two concerns stay apart.
 */
async function loadLib<T>(path: string, name: string): Promise<T | undefined> {
  try {
    return (await import(path)) as T;
  } catch (e) {
    console.warn(
      `[perp-plan-orphan-legs] ${name} 加载失败（多半是没配 DATABASE_URL），相关用例跳过：`,
      e,
    );
    return undefined;
  }
}

type PlanLib = typeof import('../apps/api/src/lib/perp-plan');
type ActivityLib = typeof import('../apps/api/src/lib/perp-activity');
const planLib = await loadLib<PlanLib>(
  '../apps/api/src/lib/perp-plan',
  'perp-plan',
);
const activityLib = await loadLib<ActivityLib>(
  '../apps/api/src/lib/perp-activity',
  'perp-activity',
);

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/**
 * An assertion function rather than `planLib?.` everywhere: optional chaining
 * **silently** turns "module not loaded" into an undefined return value that
 * the assertion then compares to the expected value — and the real cause is
 * lost. Same reason as conn().
 */
function plan(): PlanLib {
  if (!planLib) throw new Error('perp-plan unavailable');
  return planLib;
}

function activity(): ActivityLib {
  if (!activityLib) throw new Error('perp-activity unavailable');
  return activityLib;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:orphan-plan-legs',
      termsVersion: '2026-08-10',
    }),
  );
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test')
  `);
  await db.execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status)
    values (${SRC_ORDER}, ${USER}, ${ACC}, 'bitget', 'perp', 'BTC-USDT-PERP',
            'ex-src', 'x:src', 'buy', 'market', '0.001', '0.001',
            'filled'::hoko.order_status)
  `);
}

const spec = {
  kind: 'sl',
  marketType: 'perp',
  anchorPremium: '100000',
  positionSide: 'long',
  ratioPct: '100',
  execution: 'market',
  trigger: { source: 'mark', price: '97000', direction: 'fallsTo' },
};

/** Ledger placeholder row; `ageMs` is used to get past the 60s grace */
async function seedLedger(
  id: string,
  clid: string,
  planOrderId: string | null,
  opts: { status?: string; ageMs?: number } = {},
): Promise<void> {
  const at = new Date(Date.now() - (opts.ageMs ?? 10 * 60_000));
  await conn().execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status, plan_order_id, created_at)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'BTC-USDT-PERP', ${clid},
            'digest', ${sql.raw(`'${opts.status ?? 'placed'}'`)},
            ${planOrderId}, ${at.toISOString()}::timestamptz)
  `);
}

async function seedLeg(
  id: string,
  clid: string,
  ledgerId: string,
  opts: { status?: string; sourceOrderId?: string | null } = {},
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, plan_request_id, group_id,
       source_order_id)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', 'BTC-USDT-PERP', 'sl',
            ${sql.raw(`'${opts.status ?? 'pending'}'::hoko.conditional_status`)},
            ${clid}, ${JSON.stringify(spec)}::jsonb, ${ledgerId}, ${ledgerId},
            ${opts.sourceOrderId ?? null})
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
/** Pure-function checks: run whenever the module loads, regardless of DB */
const pure = planLib ? test : test.skip;

describe('how orphan candidates are selected (§6 item 2)', () => {
  const GONE = '00000000-0000-4000-8000-00000000ac01';
  const LIVE = '00000000-0000-4000-8000-00000000ac02';
  const TRIGGERED_LEG = '00000000-0000-4000-8000-00000000ac03';
  const BOUND_LEG = '00000000-0000-4000-8000-00000000ac04';
  const FRESH = '00000000-0000-4000-8000-00000000ac05';
  const NO_LEG = '00000000-0000-4000-8000-00000000ac06';

  t('只取「不在途 + 还有 pending 未绑源单的腿」的 placed 行', async () => {
    // ① Positive case: order no longer in flight, leg still pending and
    //    unbound
    await seedLedger(GONE, 'hkGone', 'ex-gone');
    await seedLeg('00000000-0000-4000-8000-00000000ad01', 'lg1', GONE);
    // ② Still resting on the exchange → not an orphan
    await seedLedger(LIVE, 'hkLive', 'ex-live');
    await seedLeg('00000000-0000-4000-8000-00000000ad02', 'lg2', LIVE);
    // ③ Leg already active: the plan order triggered and filled long ago, and
    //    this leg protects a real position
    await seedLedger(TRIGGERED_LEG, 'hkActive', 'ex-active');
    await seedLeg(
      '00000000-0000-4000-8000-00000000ad03',
      'lg3',
      TRIGGERED_LEG,
      {
        status: 'active',
      },
    );
    // ④ Leg already bound to a source order: same as above, the claim has
    //    already linked the triggered child back
    await seedLedger(BOUND_LEG, 'hkBound', 'ex-bound');
    await seedLeg('00000000-0000-4000-8000-00000000ad04', 'lg4', BOUND_LEG, {
      sourceOrderId: SRC_ORDER,
    });
    // ⑤ Just stored (10s): the exchange's in-flight list has visibility lag,
    //    so "not in the list" means nothing yet
    await seedLedger(FRESH, 'hkFresh', 'ex-fresh', { ageMs: 10_000 });
    await seedLeg('00000000-0000-4000-8000-00000000ad05', 'lg5', FRESH);
    // ⑥ A plan order with no platform legs at all: unrelated to this path,
    //    don't query the exchange
    await seedLedger(NO_LEG, 'hkNoLeg', 'ex-noleg');

    const { gone, stillLive } = await plan().orphanPlanLegCandidates(
      ACC,
      new Set(['ex-live']),
    );
    expect(gone.map((g) => g.id).sort()).toEqual([GONE]);
    expect(gone[0]?.planOrderId).toBe('ex-gone');
    expect(stillLive).toEqual([LIVE]);
  });

  /**
   * On a failed read the caller **must not get here** (same as
   * reapSpentOcoGroups). This pins what happens if it does: an empty
   * in-flight set counts every order as "not in flight" — so the
   * `planOrders.ok` guard at the call site is part of correctness, not
   * defensive code.
   */
  t(
    '空的在途全集会把在途的那张也算成孤儿——故调用点必须守 planOrders.ok',
    async () => {
      const { gone } = await plan().orphanPlanLegCandidates(ACC, new Set());
      // LIVE, in flight a moment ago, is now a candidate too: empty set = "no
      // order is in flight"
      expect(gone.map((g) => g.id).sort()).toEqual([GONE, LIVE].sort());
      // But the categories the leg itself can't support are still kept out —
      // those two are unrelated to the in-flight set
      for (const id of [TRIGGERED_LEG, BOUND_LEG, FRESH, NO_LEG]) {
        expect(gone.map((g) => g.id)).not.toContain(id);
      }
    },
  );

  t(
    'ack_unknown / rejected 的台账行不进候选（没有 planOrderId 可问）',
    async () => {
      const UNKNOWN = '00000000-0000-4000-8000-00000000ac07';
      await seedLedger(UNKNOWN, 'hkUnknown', null, { status: 'ack_unknown' });
      await seedLeg('00000000-0000-4000-8000-00000000ad07', 'lg7', UNKNOWN);
      const { gone } = await plan().orphanPlanLegCandidates(
        ACC,
        new Set(['ex-live']),
      );
      expect(gone.map((g) => g.id)).not.toContain(UNKNOWN);
    },
  );
});

/**
 * Terminal state → action. This table is the entire judgment of this
 * section: a missing branch doesn't error, it just quietly does the wrong
 * thing on some user's account, and the costs in the two directions are
 * completely asymmetric.
 */
describe('orphanPlanLegAction (does whatever the exchange says)', () => {
  pure('明确被撤 → 收口', () => {
    expect(plan().orphanPlanLegAction('canceled')).toBe('cancel');
  });

  /**
   * Triggered while the ledger is still placed = the claim didn't recover the
   * child (audit fix 2026-09-14). Don't settle (canceling it would bulldoze
   * protection off a real position), but **it can't be ignore either**: this
   * tier previously had zero alerts, and when Bitget triggered within a
   * minute of placement / same-param candidates weren't unique, the position
   * stayed open with the legs pending forever.
   */
  pure('已触发但未认领 → 单独一档：不收口、超时告警', () => {
    expect(plan().orphanPlanLegAction('triggered')).toBe('awaitClaim');
  });

  pure('其实还挂着（在途列表这一轮不完整）→ 什么都不做', () => {
    expect(plan().orphanPlanLegAction('live')).toBe('ignore');
  });

  /**
   * **Never treat unknown as canceled**: it may be "canceled but the
   * exchange can't say", or "triggered, and the claim hasn't run yet". In the
   * former, keeping the leg just leaves a pending that never resolves; in the
   * latter, canceling bulldozes protection off a real position.
   */
  pure('问不出来 → 留着并告警，不收口', () => {
    expect(plan().orphanPlanLegAction('unknown')).toBe('alert');
  });
});

/**
 * Ledger rows stuck at `pending` / `ack_unknown` with legs already
 * pre-created (audit fix 2026-09-14).
 *
 * These two states previously had no exit: orphan reaping takes only placed,
 * and `resolvePlanLedger` only settles ack_unknown rows found in the
 * in-flight list. If the order really wasn't placed, the legs stay pending
 * forever and the carrier mutual-exclusion gate permanently blocks attaching
 * in that direction, with quiet logs. The candidate selection pinned here:
 * pending/ack_unknown ledger rows with pending, unbound legs, older than 10
 * minutes; neither placed nor freshly stored rows are taken.
 */
describe('placeholder/unknown-result ledger rows stuck with legs (unackedPlanLegCandidates)', () => {
  const STUCK_ACK = '00000000-0000-4000-8000-00000000ba01';
  const STUCK_PENDING = '00000000-0000-4000-8000-00000000ba02';
  const FRESH_ACK = '00000000-0000-4000-8000-00000000ba03';
  const PLACED = '00000000-0000-4000-8000-00000000ba04';
  const BOUND_ACK = '00000000-0000-4000-8000-00000000ba05';

  t(
    '取法：pending/ack_unknown + 腿 pending 未绑源 + 超过 10 分钟',
    async () => {
      await seedLedger(STUCK_ACK, 'hk-ba01', null, {
        status: 'ack_unknown',
        ageMs: 11 * 60_000,
      });
      await seedLeg(
        '00000000-0000-4000-8000-00000000ba11',
        'c-ba11',
        STUCK_ACK,
      );
      await seedLedger(STUCK_PENDING, 'hk-ba02', null, {
        status: 'pending',
        ageMs: 11 * 60_000,
      });
      await seedLeg(
        '00000000-0000-4000-8000-00000000ba12',
        'c-ba12',
        STUCK_PENDING,
      );
      // Stored 1 minute ago: the ack may still be on its way, not stuck
      await seedLedger(FRESH_ACK, 'hk-ba03', null, {
        status: 'ack_unknown',
        ageMs: 60_000,
      });
      await seedLeg(
        '00000000-0000-4000-8000-00000000ba13',
        'c-ba13',
        FRESH_ACK,
      );
      // placed rows belong to orphan reaping, not this tier
      await seedLedger(PLACED, 'hk-ba04', 'ex-ba04', { ageMs: 11 * 60_000 });
      await seedLeg('00000000-0000-4000-8000-00000000ba14', 'c-ba14', PLACED);
      // Leg already bound to a source order: the plan order triggered and
      // filled long ago, unrelated to "not placed"
      await seedLedger(BOUND_ACK, 'hk-ba05', null, {
        status: 'ack_unknown',
        ageMs: 11 * 60_000,
      });
      await seedLeg(
        '00000000-0000-4000-8000-00000000ba15',
        'c-ba15',
        BOUND_ACK,
        {
          sourceOrderId: SRC_ORDER,
        },
      );

      const rows = await plan().unackedPlanLegCandidates(ACC);
      const ids = new Set(rows.map((r) => r.id));
      // Only look at rows seeded in this section: other describes leave
      // ack_unknown rows on the same account too
      expect(ids.has(STUCK_ACK)).toBe(true);
      expect(ids.has(STUCK_PENDING)).toBe(true);
      expect(ids.has(FRESH_ACK)).toBe(false);
      expect(ids.has(PLACED)).toBe(false);
      expect(ids.has(BOUND_ACK)).toBe(false);
      expect(rows.find((r) => r.id === STUCK_ACK)?.status).toBe('ack_unknown');
    },
  );
});

/**
 * **The scheduled scan set** (§6 item 3).
 *
 * This account deliberately constructs the hardest case: **no position
 * snapshot, no in-flight local orders** — neither of the two old criteria
 * hits. It has only one plan order with one platform leg. Without the new
 * criteria it's never synced in the background: after the exchange-side
 * trigger, nobody claims the exchange-placed child, so the leg can never be
 * bound to its source order and never activates, while the user already has
 * a position.
 */
describe('the scheduled scan set covers accounts with only plan orders (§6 item 3)', () => {
  const LEDGER = '00000000-0000-4000-8000-00000000ae01';

  t('只有平台腿（连交易所镜像行都没有）也进扫描集', async () => {
    await seedLedger(LEDGER, 'hkScan', 'ex-scan');
    await seedLeg('00000000-0000-4000-8000-00000000af01', 'lgScan', LEDGER);
    const targets = await activity().scheduledSyncTargets();
    expect(targets.map((x) => x.accountId)).toContain(ACC);
  });

  t('只有交易所镜像行（计划委托在途、腿还没建）同样进扫描集', async () => {
    await conn().execute(
      sql`delete from hoko.conditional_orders where user_id = ${USER}`,
    );
    await conn().execute(sql`
      insert into hoko.perp_plan_orders
        (user_id, exchange_account_id, exchange, symbol, plan_order_id,
         client_order_id, data)
      values (${USER}, ${ACC}, 'bitget', 'BTC-USDT-PERP', 'ex-scan',
              'hkScan', ${JSON.stringify({
                planOrderId: 'ex-scan',
                exchange: 'bitget',
                symbol: 'BTC-USDT-PERP',
                quantity: '0.001',
                triggerPrice: '90000',
                triggerSource: 'last',
                execution: 'market',
              })}::jsonb)
    `);
    const targets = await activity().scheduledSyncTargets();
    expect(targets.map((x) => x.accountId)).toContain(ACC);
  });

  /**
   * The criterion **deliberately doesn't take the ledger's
   * `status='placed'`**: that column still holds after a cancel and has no
   * canceled state to land in, so selecting on it would keep every account
   * that **ever** placed a plan order in the scan set forever — degrading
   * into "poll all bound accounts", exactly the approach rejected originally.
   */
  t('计划委托没了（镜像行与腿都清空）→ 账户自己退出扫描集', async () => {
    await conn().execute(
      sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
    );
    await conn().execute(
      sql`delete from hoko.conditional_orders where user_id = ${USER}`,
    );
    const targets = await activity().scheduledSyncTargets();
    expect(targets.map((x) => x.accountId)).not.toContain(ACC);
  });
});
