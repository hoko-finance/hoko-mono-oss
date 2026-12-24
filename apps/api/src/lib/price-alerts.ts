import { schema } from '@hoko/db';
import { moveLineAnchors } from '@hoko/price-alerts';
import {
  PRICE_ALERT_ENDED_STATUSES,
  PRICE_ALERT_FIRINGS_MAX,
  PRICE_ALERT_MAX_PER_USER,
  PRICE_ALERTS_VERSION_KEY,
  type PriceAlert,
  type PriceAlertCreateRequest,
  type PriceAlertDrawingAnchorsRequest,
  type PriceAlertDrawingRemoveRequest,
  type PriceAlertFiring,
  type PriceAlertImportResult,
  type PriceAlertListResult,
  priceAlert,
} from '@hoko/schemas';
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from './db';
import { redis } from './redis';

const { priceAlerts, priceAlertFirings } = schema;

/**
 * Chart price alerts on the server (#2025): the user's writes. engine
 * (apps/engine/src/price-alerts) is the other writer — it records firings
 * and expiries on the same rows under a row lock, re-checking the current
 * record (`recordAlertFiring`), so an edit here that lands after a tick
 * wins over that tick.
 *
 * Every write goes through `rowOf` (the doc plus its projection columns,
 * one statement) and bumps `revision`; every read parses the doc with
 * `priceAlert` and skips (logs) a row that fails rather than throwing — one
 * bad record must not take the user's whole list down.
 *
 * Ownership: every query filters by `user_id`; another user's id is a 404
 * like a missing one.
 */

/** The columns a write sets from the record */
function rowOf(a: PriceAlert) {
  return {
    exchange: a.exchange,
    env: a.env,
    symbol: a.symbol,
    status: a.status,
    doc: a,
  };
}

function parseDoc(doc: unknown, id: string): PriceAlert | undefined {
  const r = priceAlert.safeParse(doc);
  if (r.success) return r.data;
  console.warn(`[price-alerts] stored alert ${id} fails the schema; skipped`);
  return undefined;
}

/**
 * Tells engine the set changed (see PRICE_ALERTS_VERSION_KEY). Best effort:
 * a lost bump only delays the change to engine's periodic reload, and must
 * not fail the user's write.
 */
export async function bumpVersion(): Promise<void> {
  await redis
    .incr(PRICE_ALERTS_VERSION_KEY)
    .catch((e: unknown) =>
      console.warn(
        `[price-alerts] version bump failed: ${e instanceof Error ? e.message : e}`,
      ),
    );
}

export async function listPriceAlerts(
  userId: string,
): Promise<PriceAlertListResult> {
  const [rows, firings] = await Promise.all([
    db
      .select({ id: priceAlerts.id, doc: priceAlerts.doc })
      .from(priceAlerts)
      .where(eq(priceAlerts.userId, userId))
      .orderBy(asc(priceAlerts.createdAt), asc(priceAlerts.id)),
    db
      .select()
      .from(priceAlertFirings)
      .where(eq(priceAlertFirings.userId, userId))
      .orderBy(desc(priceAlertFirings.firedAt))
      .limit(PRICE_ALERT_FIRINGS_MAX),
  ]);
  const alerts: PriceAlert[] = [];
  for (const r of rows) {
    const a = parseDoc(r.doc, r.id);
    if (a) alerts.push(a);
  }
  return {
    alerts,
    firings: firings.map(
      (f): PriceAlertFiring => ({
        id: f.id,
        alertId: f.alertId,
        firedAt: f.firedAt.getTime(),
        exchange: f.exchange as PriceAlertFiring['exchange'],
        env: f.env as PriceAlertFiring['env'],
        symbol: f.symbol,
        price: f.price,
        level: f.level,
        direction: f.direction === 'down' ? 'down' : 'up',
        late: f.late,
      }),
    ),
  };
}

async function countOf(userId: string): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(priceAlerts)
    .where(eq(priceAlerts.userId, userId));
  return r?.n ?? 0;
}

export type WriteResult =
  | { ok: true; alert: PriceAlert }
  | {
      ok: false;
      status: 404 | 409 | 422;
      error:
        | 'not_found'
        | 'limit_reached'
        | 'id_taken'
        | 'not_applicable'
        | 'invalid_alert';
    };

/**
 * Creates an active alert under the client's id. The same id again (a
 * retried request) returns the alert already there instead of a second one;
 * an id another account holds is refused, never overwritten.
 */
export async function createPriceAlert(
  userId: string,
  req: PriceAlertCreateRequest,
  now: number = Date.now(),
): Promise<WriteResult> {
  const parsed = priceAlert.safeParse({
    ...req,
    status: 'active',
    createdAt: now,
  });
  if (!parsed.success)
    return { ok: false, status: 422, error: 'invalid_alert' };
  const alert = parsed.data;
  const [have] = await db
    .select({ userId: priceAlerts.userId, doc: priceAlerts.doc })
    .from(priceAlerts)
    .where(eq(priceAlerts.id, alert.id));
  if (have) {
    if (have.userId !== userId)
      return { ok: false, status: 409, error: 'id_taken' };
    const existing = parseDoc(have.doc, alert.id);
    return existing
      ? { ok: true, alert: existing }
      : { ok: false, status: 409, error: 'id_taken' };
  }
  if ((await countOf(userId)) >= PRICE_ALERT_MAX_PER_USER)
    return { ok: false, status: 409, error: 'limit_reached' };
  const inserted = await db
    .insert(priceAlerts)
    .values({ id: alert.id, userId, ...rowOf(alert) })
    .onConflictDoNothing({ target: priceAlerts.id })
    .returning({ id: priceAlerts.id });
  // Lost a race with the same id: whoever won holds it now
  if (inserted.length === 0) return createPriceAlert(userId, req, now);
  await bumpVersion();
  return { ok: true, alert };
}

/**
 * Applies `fn` to the current record under a row lock and saves the result.
 * `fn` returning null = the change doesn't apply (409 `not_applicable`: a
 * pause of an alert that isn't active, a re-arm past its end time); a
 * result the schema rejects is a 422 and nothing is written.
 */
export async function updatePriceAlert(
  userId: string,
  id: string,
  fn: (a: PriceAlert) => PriceAlert | null,
): Promise<WriteResult> {
  const r = await db.transaction(async (tx): Promise<WriteResult> => {
    const [row] = await tx
      .select({ doc: priceAlerts.doc })
      .from(priceAlerts)
      .where(and(eq(priceAlerts.id, id), eq(priceAlerts.userId, userId)))
      .for('update');
    if (!row) return { ok: false, status: 404, error: 'not_found' };
    const cur = parseDoc(row.doc, id);
    if (!cur) return { ok: false, status: 409, error: 'not_applicable' };
    const changed = fn(cur);
    if (!changed) return { ok: false, status: 409, error: 'not_applicable' };
    const parsed = priceAlert.safeParse({ ...changed, id: cur.id });
    if (!parsed.success)
      return { ok: false, status: 422, error: 'invalid_alert' };
    await tx
      .update(priceAlerts)
      .set({
        ...rowOf(parsed.data),
        revision: sql`${priceAlerts.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(priceAlerts.id, id));
    return { ok: true, alert: parsed.data };
  });
  if (r.ok) await bumpVersion();
  return r;
}

/** Deletes one alert. Idempotent: already gone is still ok */
export async function deletePriceAlert(
  userId: string,
  id: string,
): Promise<void> {
  const gone = await db
    .delete(priceAlerts)
    .where(and(eq(priceAlerts.id, id), eq(priceAlerts.userId, userId)))
    .returning({ id: priceAlerts.id });
  if (gone.length > 0) await bumpVersion();
}

/**
 * Deletes the ended (fired / expired) alerts among `ids`. The status is
 * checked in the same statement, not before it: one re-enabled meanwhile in
 * another tab is running again and stays. Returns the ids deleted, so the
 * page can tell that some were kept.
 */
export async function clearEndedPriceAlerts(
  userId: string,
  ids: readonly string[],
): Promise<string[]> {
  const gone = await db
    .delete(priceAlerts)
    .where(
      and(
        eq(priceAlerts.userId, userId),
        inArray(priceAlerts.id, [...ids]),
        inArray(priceAlerts.status, [...PRICE_ALERT_ENDED_STATUSES]),
      ),
    )
    .returning({ id: priceAlerts.id });
  if (gone.length > 0) await bumpVersion();
  return gone.map((r) => r.id);
}

/**
 * Writes records as they are (ids, status and history kept): the phase-1
 * import, and an undo putting back the alerts a drawing deletion took. An
 * id already there is left alone, so importing twice changes nothing; past
 * the per-user cap the rest are skipped (reported, not an error — the user
 * keeps them in the browser's backup).
 */
export async function importPriceAlerts(
  userId: string,
  alerts: readonly PriceAlert[],
): Promise<PriceAlertImportResult> {
  const out: PriceAlertImportResult = { added: [], existing: [], skipped: [] };
  if (alerts.length === 0) return out;
  const ids = [...new Set(alerts.map((a) => a.id))];
  const held = await db
    .select({ id: priceAlerts.id, userId: priceAlerts.userId })
    .from(priceAlerts)
    .where(inArray(priceAlerts.id, ids));
  const owner = new Map(held.map((h) => [h.id, h.userId]));
  let room = PRICE_ALERT_MAX_PER_USER - (await countOf(userId));
  const seen = new Set<string>();
  for (const a of alerts) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const o = owner.get(a.id);
    if (o === userId) {
      out.existing.push(a.id);
      continue;
    }
    if (o !== undefined || room <= 0) {
      out.skipped.push(a.id);
      continue;
    }
    const inserted = await db
      .insert(priceAlerts)
      .values({
        id: a.id,
        userId,
        ...rowOf(a),
        createdAt: new Date(a.createdAt),
      })
      .onConflictDoNothing({ target: priceAlerts.id })
      .returning({ id: priceAlerts.id });
    if (inserted.length > 0) {
      out.added.push(a.id);
      room -= 1;
    } else {
      // Raced with another tab's import of the same list
      out.existing.push(a.id);
    }
  }
  if (out.added.length > 0) await bumpVersion();
  return out;
}

/** This user's line alerts on one drawing (env + contract + drawing id) */
function onDrawing(
  userId: string,
  scope: { env: string; symbol: string; drawingId: string },
) {
  return and(
    eq(priceAlerts.userId, userId),
    eq(priceAlerts.env, scope.env),
    eq(priceAlerts.symbol, scope.symbol),
    sql`${priceAlerts.doc} -> 'target' ->> 'kind' = 'line'`,
    sql`${priceAlerts.doc} -> 'target' ->> 'drawingId' = ${scope.drawingId}`,
  );
}

/**
 * The drawing moved or was edited: every alert on it follows. A geometry
 * the schema rejects (a two-point line dragged vertical) leaves those
 * alerts on the old one, as in phase 1. Returns the alerts that changed.
 */
export async function moveDrawingAlerts(
  userId: string,
  req: PriceAlertDrawingAnchorsRequest,
): Promise<PriceAlert[]> {
  const extra = {
    ...(req.extend ? { extend: req.extend } : {}),
    ...(req.scale ? { scale: req.scale } : {}),
  };
  const moved = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: priceAlerts.id, doc: priceAlerts.doc })
      .from(priceAlerts)
      .where(onDrawing(userId, req))
      .for('update');
    const out: PriceAlert[] = [];
    for (const r of rows) {
      const cur = parseDoc(r.doc, r.id);
      if (!cur) continue;
      const next = moveLineAnchors(cur, req.anchors, extra);
      if (!next) continue;
      const parsed = priceAlert.safeParse(next);
      if (!parsed.success) continue;
      await tx
        .update(priceAlerts)
        .set({
          ...rowOf(parsed.data),
          revision: sql`${priceAlerts.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(priceAlerts.id, r.id));
      out.push(parsed.data);
    }
    return out;
  });
  if (moved.length > 0) await bumpVersion();
  return moved;
}

/**
 * The drawing was deleted: its alerts go with it. Returns the removed
 * records, so the page can say how many and put them back on undo
 * (`importPriceAlerts` with the same records).
 */
export async function removeDrawingAlerts(
  userId: string,
  req: PriceAlertDrawingRemoveRequest,
): Promise<PriceAlert[]> {
  const gone = await db
    .delete(priceAlerts)
    .where(onDrawing(userId, req))
    .returning({ id: priceAlerts.id, doc: priceAlerts.doc });
  if (gone.length > 0) await bumpVersion();
  return gone.flatMap((r) => parseDoc(r.doc, r.id) ?? []);
}

/** Empties the user's firing log (the panel's "clear") */
export async function clearPriceAlertFirings(userId: string): Promise<void> {
  await db
    .delete(priceAlertFirings)
    .where(eq(priceAlertFirings.userId, userId));
}
