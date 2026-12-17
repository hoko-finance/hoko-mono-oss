/**
 * Regression for **reaping positionless protection legs**
 * (`reapPositionlessProtectionLegs`).
 *
 * ## What this step solves (customer complaint 2026-09-15)
 * "The position got stopped out, and the take-profit added later is still
 * on the exchange."
 *
 * The cause is OCO reaping's scan key: `reapSpentOcoGroups` only looks at
 * `oco_group_id`, and **a group is only created when one attach places two
 * legs at once** (`legs.length > 1` in `attachPerpPositionTpsl`). Attach once
 * with an SL-only template, then add a TP later, and the two attaches are
 * **each single-leg**, neither with a group — after the stop-loss closes the
 * position, nobody ever cleans up that TP. `reduceOnly` only guarantees "no
 * reverse opening"; it can't stop it from closing a **same-side position the
 * user opens later**: the user sees a close they never set up. In-product
 * closes don't cascade-cancel protection legs either, and go through this
 * reaping as well.
 *
 * ## The costs in the two directions are completely asymmetric
 * Missing one = one extra reduceOnly order left behind, at worst rejected
 * someday; reaping one by mistake = canceling **a real position's
 * stop-loss**, leaving the user naked on the spot. So the tightest pins here
 * are on the "no reckless cancels" side: opening orders, legs still in the
 * grace period, and old rows whose intent snapshot can't confirm reduceOnly
 * never become candidates; and "positionless" must be observed continuously
 * for the full `POSITIONLESS_CONFIRM_MS` before acting (guarding against
 * getPositions' momentary empty lists).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  parsePositionlessClock,
  positionlessLegAction,
  positionlessResetClears,
  positionlessSinceKey,
  positionlessStreakStart,
} from '../apps/api/src/lib/perp-plan';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-positionless-legs',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '候选取法的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000ba01';
const ACC = '00000000-0000-4000-8000-00000000ba02';
const SYMBOL = 'BTC-USDT-PERP';

type PlanLib = typeof import('../apps/api/src/lib/perp-plan');
let plan: PlanLib;

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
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
      privyDid: 'test:positionless-legs',
      termsVersion: '2026-08-10',
    }),
  );
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test')
  `);
}

/**
 * Ledger placeholder row. `request` is the order intent snapshot — both the
 * `reduceOnly` and `side` criteria come only from it (the result in the ack
 * can't supply these two fields in Bitget net mode).
 */
async function seedLedger(
  id: string,
  clid: string,
  planOrderId: string | null,
  opts: {
    status?: string;
    ageMs?: number;
    request?: Record<string, unknown> | null;
  } = {},
): Promise<void> {
  if (!db) return;
  const at = new Date(Date.now() - (opts.ageMs ?? 10 * 60_000));
  const request =
    opts.request === undefined
      ? {
          symbol: SYMBOL,
          side: 'sell',
          quantity: '0.001',
          triggerPrice: '97000',
          reduceOnly: true,
        }
      : opts.request;
  await db.execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status, plan_order_id, request, created_at)
    values (${id}, ${USER}, ${ACC}, 'bitget', ${SYMBOL}, ${clid},
            'digest', ${sql.raw(`'${opts.status ?? 'placed'}'`)},
            ${planOrderId},
            ${request === null ? null : JSON.stringify(request)}::jsonb,
            ${at.toISOString()}::timestamptz)
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  plan = await import('../apps/api/src/lib/perp-plan');
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('positionlessLegAction (three-tier boundaries)', () => {
  /**
   * Position still there = this leg is protecting it. The whole premise of
   * reaping is "nothing left to reduce"; getting this tier wrong cancels live
   * protection outright.
   */
  test('position on that side still exists → timer cleared, nothing done', () => {
    expect(
      positionlessLegAction({ positionQty: 0.5, positionlessForMs: 999_999 }),
    ).toBe('reset');
  });

  /**
   * **The first round only records**. If an occasional momentary empty list
   * from getPositions were taken as "position gone", what gets canceled is a
   * real position's stop-loss; only when at least two independent position
   * lookups say none is that "none" accepted.
   */
  test('first time seeing "no position" → only recorded, no action', () => {
    expect(
      positionlessLegAction({ positionQty: 0, positionlessForMs: undefined }),
    ).toBe('observe');
  });

  test('no position but not yet past the confirmation duration → keep observing', () => {
    expect(
      positionlessLegAction({ positionQty: 0, positionlessForMs: 30_000 }),
    ).toBe('observe');
  });

  test('no position continuously past the confirmation duration → reap', () => {
    expect(
      positionlessLegAction({ positionQty: 0, positionlessForMs: 90_000 }),
    ).toBe('cancel');
    expect(
      positionlessLegAction({ positionQty: 0, positionlessForMs: 600_000 }),
    ).toBe('cancel');
  });
});

describe('how candidates are selected (reduce-only + still open + past grace)', () => {
  const TP_LEG = '00000000-0000-4000-8000-00000000bb01';
  const OPEN_ORDER = '00000000-0000-4000-8000-00000000bb02';
  const NOT_LIVE = '00000000-0000-4000-8000-00000000bb03';
  const FRESH = '00000000-0000-4000-8000-00000000bb04';
  const ACK_UNKNOWN = '00000000-0000-4000-8000-00000000bb05';
  const NO_INTENT = '00000000-0000-4000-8000-00000000bb06';
  const SHORT_LEG = '00000000-0000-4000-8000-00000000bb07';

  t('只取 reduceOnly、还在途、过了宽限期的 placed 行', async () => {
    // ① Positive case: the "TP added later" from the complaint — single leg,
    //    no group, still resting on the exchange
    await seedLedger(TP_LEG, 'hkTp', 'ex-tp');
    // ② Opening order: having no position is its normal state; never touch it
    await seedLedger(OPEN_ORDER, 'hkOpen', 'ex-open', {
      request: { symbol: SYMBOL, side: 'buy', quantity: '0.001' },
    });
    // ③ No longer in flight: triggered or canceled, unrelated to this section
    await seedLedger(NOT_LIVE, 'hkGone', 'ex-gone');
    // ④ Just stored: the in-flight list has visibility lag; neither positions
    //    nor list mean anything yet
    await seedLedger(FRESH, 'hkFresh', 'ex-fresh', { ageMs: 10_000 });
    // ⑤ ack_unknown: not even sure it was placed
    await seedLedger(ACK_UNKNOWN, 'hkAck', 'ex-ack', {
      status: 'ack_unknown',
    });
    // ⑥ Old row with no intent snapshot: reduceOnly can't be confirmed;
    //    better to miss it than guess
    await seedLedger(NO_INTENT, 'hkNoIntent', 'ex-nointent', {
      request: null,
    });
    // ⑦ A close-short leg: the side must be inferred back to short from side
    await seedLedger(SHORT_LEG, 'hkShort', 'ex-short', {
      request: {
        symbol: SYMBOL,
        side: 'buy',
        quantity: '0.001',
        reduceOnly: true,
      },
    });

    const live = new Set([
      'ex-tp',
      'ex-open',
      'ex-fresh',
      'ex-ack',
      'ex-nointent',
      'ex-short',
    ]);
    const got = await plan.positionlessProtectionCandidates(ACC, live);
    expect(got.map((c) => c.id).sort()).toEqual([TP_LEG, SHORT_LEG].sort());
    expect(got.find((c) => c.id === TP_LEG)?.positionSide).toBe('long');
    expect(got.find((c) => c.id === SHORT_LEG)?.positionSide).toBe('short');
    // The trigger price goes only into the notification copy (the only way to
    // tell "which one was canceled"); if missing, it's not mentioned
    expect(got.find((c) => c.id === TP_LEG)?.triggerPrice).toBe('97000');
  });

  /**
   * An empty in-flight set doesn't make every leg a candidate — unlike orphan
   * reaping, "in flight" here is a **necessary condition**, not an exclusion.
   * On a failed read this section is a complete no-op, rather than canceling
   * every protection leg.
   */
  t('在途全集为空 → 一条都不取（读失败时是空转，不是全撤）', async () => {
    expect(await plan.positionlessProtectionCandidates(ACC, new Set())).toEqual(
      [],
    );
  });
});

/**
 * **The timer must span processes** (medium severity in the pre-release
 * review of 2026-09-17).
 *
 * This timer used to be an in-process Map, with a comment saying "timing
 * restarts after an instance switch, at most a round or two late". That only
 * holds for a single instance: once api runs multiple instances, sync rounds
 * rotate among them (scheduled scans grab the Redis leader lock, whoever wins
 * scans; panel polling counts on whichever instance it hits), each instance
 * keeps its own count, and none ever accumulates `POSITIONLESS_CONFIRM_MS` —
 * reaping isn't late, it **never fires**, silently. It is exactly the fix for
 * the complaint "after the stop-loss closed the position, the leftover
 * reduceOnly TP closed a same-side position the user opened later".
 */
describe('where the timer is stored (cross-process contract)', () => {
  test('key format is fixed as perp-sync:positionless:{ledger row id}', () => {
    expect(positionlessSinceKey('req-1')).toBe('perp-sync:positionless:req-1');
    // One key per row: two legs' timers must not overwrite each other
    expect(positionlessSinceKey('a')).not.toBe(positionlessSinceKey('b'));
  });

  /**
   * Static check: timer reads/writes must land on Redis. The in-process Map
   * has only two roles left — degraded storage when Redis can't be read, and
   * the "this process saw a position" used to correct dirty timers; neither
   * is the timer itself.
   */
  test('reap reads the timer from Redis, no longer using a module-level Map as the timer', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/perp-plan.ts', import.meta.url),
    ).text();
    // The unbounded version verbatim: the module-level Map is the timer
    expect(src).not.toContain('const positionlessSince = new Map');
    expect(src).toContain('redis.mget(...ids.map(positionlessSinceKey))');
    // The degraded path must leave a trace: if it keeps appearing = the whole
    // fleet is back on single-instance semantics and reaping can't
    // accumulate again
    expect(src).toContain('falling back to in-process timing');
  });

  /**
   * **Clearing must not degrade along with the fallback**: degradation only
   * means "the shared timer couldn't be read this round", not that it
   * doesn't exist — the key is quite possibly still there, and what this
   * round saw is **a position**. Deleting only the in-process copy leaves a
   * dirty start on Redis that nobody knows to invalidate: this process can
   * still correct it via `positionSeenAt`, but another instance reading it
   * starts canceling right away. Hence both paths share one `clear`.
   */
  test.skipIf(PAPER_ONLY_BUILD)(
    'degraded or not, the same clear is shared (clearing always hits Redis)',
    async () => {
      const src = await Bun.file(
        new URL('../apps/api/src/lib/perp-plan.ts', import.meta.url),
      ).text();
      const from = src.indexOf('async function positionlessClock');
      const to = src.indexOf('**无仓保护腿收割**', from);
      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);
      const body = src.slice(from, to);
      // One in each of the two return branches (degraded / normal), both
      // pointing at the same function
      expect(body.split('clear: clearPositionlessClock').length - 1).toBe(2);
      // The degraded branch must not have an inline "delete in-process only"
      // implementation again
      expect(body).not.toContain('clear: async (id) => {');
    },
  );
});

/**
 * #1587 (#1539 third review 4): a round that sees the position resets the
 * timer, and in a **degraded** round that reset must still reach Redis — the
 * rule above. #1584's "nothing to clear" skip read `since` / `dirty`, which
 * are blank in a degraded round exactly when the shared key may still hold a
 * start; after a restart one momentary empty read then reaped a live stop.
 */
describe('positionlessResetClears (#1587)', () => {
  test('a degraded round always clears; a normal round only when there is something to clear', () => {
    expect(
      positionlessResetClears({
        since: undefined,
        dirty: false,
        degraded: true,
      }),
    ).toBe(true);
    expect(
      positionlessResetClears({
        since: undefined,
        dirty: false,
        degraded: false,
      }),
    ).toBe(false);
    expect(
      positionlessResetClears({ since: 1, dirty: false, degraded: false }),
    ).toBe(true);
    expect(
      positionlessResetClears({
        since: undefined,
        dirty: true,
        degraded: false,
      }),
    ).toBe(true);
  });

  test('the reset branch asks it, and both clock branches say whether they are degraded', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/perp-plan.ts', import.meta.url),
    ).text();
    const clock = src.slice(
      src.indexOf('async function positionlessClock'),
      src.indexOf('**无仓保护腿收割**'),
    );
    expect(clock).toContain('degraded: true');
    expect(clock).toContain('degraded: false');
    const reset = src.slice(src.indexOf("case 'reset':"));
    expect(reset.slice(0, 900)).toContain(
      'positionlessResetClears({ since, dirty, degraded: clock.degraded })',
    );
  });
});

/**
 * **When the shared timer can't be trusted**: clearing uses `DEL`, and `DEL`
 * can fail (a Redis hiccup). After a failure the key holds a start earlier
 * than "there was clearly a position just now", and the next round, on
 * hitting a momentary empty list from `getPositions`, would judge
 * "positionless for 90s straight" and cancel **a live position's
 * stop-loss** — the one thing this gate exists to prevent. This process saw
 * that "position" with its own eyes, and restarts the timer on the spot
 * based on it.
 */
describe('positionlessStreakStart (correcting a dirty timer)', () => {
  test('no shared timer → observe from scratch this round', () => {
    expect(
      positionlessStreakStart({ shared: undefined, positionSeenAt: 1_000 }),
    ).toEqual({ since: undefined, dirty: false });
  });

  test('this process never saw a position → trust the shared timer directly (a new instance may not veto it)', () => {
    expect(
      positionlessStreakStart({ shared: 5_000, positionSeenAt: undefined }),
    ).toEqual({ since: 5_000, dirty: false });
  });

  test('shared start later than "saw a position" → restarted after that, still trusted', () => {
    expect(
      positionlessStreakStart({ shared: 5_000, positionSeenAt: 4_000 }),
    ).toEqual({ since: 5_000, dirty: false });
  });

  test('shared start earlier than "saw a position" → the clear never reached Redis; discard and restart', () => {
    expect(
      positionlessStreakStart({ shared: 4_000, positionSeenAt: 5_000 }),
    ).toEqual({ since: undefined, dirty: true });
  });

  /**
   * The same instant isn't dirty: when the start and "saw a position" fall in
   * the same millisecond, the `DEL` and the following restart are two steps
   * of one round, and the timer should start from that moment anyway.
   * Judging more strictly would make the normal path wait two extra rounds
   * for nothing.
   */
  test('start at the same instant as "saw a position" → not dirty', () => {
    expect(
      positionlessStreakStart({ shared: 5_000, positionSeenAt: 5_000 }),
    ).toEqual({ since: 5_000, dirty: false });
  });
});

/**
 * After a dirty timer is corrected, the shared start must be **overwritten**
 * (`dirty` → no `NX`): with `NX` the write doesn't go in, and that start 90s
 * too early stays on Redis as is, so the next round read by another
 * instance reaps immediately all the same.
 */
describe('how writes happen after correction', () => {
  test('the observe branch passes dirty through to mark, which picks NX / overwrite by it', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/perp-plan.ts', import.meta.url),
    ).text();
    expect(src).toContain('await clock.mark(c.id, now, dirty)');
    // Both write forms exist: overwrite (correcting a dirty timer) and NX
    // (normal observation, not stealing the first arrival's start)
    expect(src).toContain(
      "redis.set(key, String(at), 'PX', POSITIONLESS_PRUNE_MS)",
    );
    expect(src).toContain(
      "redis.set(key, String(at), 'PX', POSITIONLESS_PRUNE_MS, 'NX')",
    );
  });
});

/**
 * **"No timer" must parse as "none", not 0**.
 *
 * `MGET` returns `null` for missing keys, and both `Number(null)` and
 * `Number('')` are `0` — 0 is a valid millisecond instant, and `now - 0` is
 * always greater than the confirm duration. Miss this and **the leg seen for
 * the first time is canceled on the spot**; the "first round only observes"
 * gate fails entirely, and in the worst possible direction (canceling a
 * stop-loss still protecting a real position).
 *
 * Not hypothetical: on 2026-09-17 smoke-positionless-reap on OKX demo
 * trading went red exactly like this — in scenario 3, three freshly placed
 * legs were all canceled in the first reap round. The pure-function check
 * is pinned here so the next change to this parsing doesn't need two
 * minutes of waiting for a smoke round to find out.
 */
describe('parsePositionlessClock (missing key ≠ timer starting at 0)', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];

  test('null / empty string / 0 / non-numeric all parse as "no timer"', () => {
    const got = parsePositionlessClock(ids, ['', null, '0', 'x', '-1']);
    expect([...got.keys()]).toEqual([]);
  });

  test('normal millisecond instants come back as is, aligned to ids position by position', () => {
    const got = parsePositionlessClock(ids, [
      '1700000000000',
      null,
      '1700000000001',
      null,
      null,
    ]);
    expect(got.get('a')).toBe(1_700_000_000_000);
    expect(got.get('c')).toBe(1_700_000_000_001);
    expect(got.has('b')).toBe(false);
    expect(got.size).toBe(2);
  });

  /**
   * Parses to undefined, which in the three-tier decision is observe — the
   * first round only records
   */
  test('unparseable timer → the three-tier decision lands on observe (not cancel)', () => {
    const since = parsePositionlessClock(['a'], [null]).get('a');
    expect(
      positionlessLegAction({
        positionQty: 0,
        positionlessForMs: since === undefined ? undefined : Date.now() - since,
      }),
    ).toBe('observe');
  });
});
