import { schema } from '@hoko/db';
import {
  CHART_STATES_MAX,
  type ChartStateEntry,
  type ChartStateKey,
  MARKETS_LAYOUTS_KEY,
  MARKETS_STATE_KEY,
  marketsLayoutsDoc,
  marketsStateKey,
} from '@hoko/schemas';
import { and, count, eq, inArray, like, lt, notInArray } from 'drizzle-orm';
import { db } from './db';

/**
 * Read/write of chart drawings / indicators (#1006, route in
 * routes/preferences.ts). Extracted so real-DB tests can hit the same logic
 * without the auth middleware (tests/chart-states.test.ts).
 */

const { chartStates } = schema;

/** The ones among these keys that have been stored; unstored keys are absent */
export async function readChartStates(
  userId: string,
  keys: readonly ChartStateKey[],
): Promise<ChartStateEntry[]> {
  if (keys.length === 0) return [];
  const rows = await db
    .select({
      key: chartStates.key,
      value: chartStates.value,
      updatedAt: chartStates.updatedAt,
    })
    .from(chartStates)
    .where(
      and(eq(chartStates.userId, userId), inArray(chartStates.key, [...keys])),
    );
  return rows.map((r) => ({
    key: r.key as ChartStateKey,
    value: r.value,
    updatedAt: r.updatedAt.getTime(),
  }));
}

export type WriteChartStateResult =
  | { ok: true; updatedAt: number | null }
  | { ok: false; error: 'chart_states_full' };

/**
 * Whole-value overwrite; `value === null` deletes the key. Deleting a missing
 * key also succeeds (idempotent)
 */
export async function writeChartState(
  userId: string,
  key: ChartStateKey,
  value: unknown,
  now: Date = new Date(),
): Promise<WriteChartStateResult> {
  const mine = and(eq(chartStates.userId, userId), eq(chartStates.key, key));
  if (value === null) {
    // Clearing drawings may happen on a contract that was never uploaded
    await db.delete(chartStates).where(mine);
    return { ok: true, updatedAt: null };
  }
  // The cap only blocks new keys; overwriting an existing key doesn't count
  // (same as the watchlist: an existing row isn't new). No lock, so
  // concurrency can overshoot by at most the concurrency count — the cap is
  // only a guard against "one account writing unlimited rows", not an exact
  // quota
  const [{ n } = { n: 0 }] = await db
    .select({ n: count() })
    .from(chartStates)
    .where(eq(chartStates.userId, userId));
  if (n >= CHART_STATES_MAX) {
    const existing = await db
      .select({ key: chartStates.key })
      .from(chartStates)
      .where(mine)
      .limit(1);
    if (existing.length === 0) return { ok: false, error: 'chart_states_full' };
  }
  await db
    .insert(chartStates)
    .values({ userId, key, value, updatedAt: now })
    .onConflictDoUpdate({
      target: [chartStates.userId, chartStates.key],
      set: { value, updatedAt: now },
    });
  if (key === MARKETS_LAYOUTS_KEY) {
    // Housekeeping: the list is saved, whatever becomes of this
    await dropUnlistedLayouts(userId, value, now).catch((e: unknown) =>
      console.error('[chart-states] dropUnlistedLayouts', e),
    );
  }
  return { ok: true, updatedAt: now.getTime() };
}

/** Longer than a layout can be on its way to the list (see below) */
const UNLISTED_KEPT_MS = 24 * 60 * 60_000;

/**
 * Deletes the Markets page's layouts that its list, just saved, doesn't have
 * (#2488). Nothing can open them, yet each counts towards CHART_STATES_MAX.
 * They are left by a copy whose list save failed, a deletion whose second
 * half did, or another device that still had a deleted layout open and saved
 * it again; the client can't tell for sure, and may be gone.
 *
 * Only ones untouched for a day: a new layout is saved before it is listed,
 * so another device's list, saved in between, doesn't have it either
 */
async function dropUnlistedLayouts(
  userId: string,
  list: unknown,
  now: Date,
): Promise<void> {
  const parsed = marketsLayoutsDoc.safeParse(list);
  if (!parsed.success) return;
  const listed = parsed.data.items.map((l) => marketsStateKey(l.id));
  await db
    .delete(chartStates)
    .where(
      and(
        eq(chartStates.userId, userId),
        like(chartStates.key, `${MARKETS_STATE_KEY}:%`),
        listed.length > 0 ? notInArray(chartStates.key, listed) : undefined,
        lt(chartStates.updatedAt, new Date(now.getTime() - UNLISTED_KEPT_MS)),
      ),
    );
}
