import { type Db, schema, type Tx } from '@hoko/db';
import { POSITION_SNAPSHOT_SKEW_MS } from '@hoko/position-risk';
import { and, eq, like, lt, notInArray, sql } from 'drizzle-orm';
import {
  orderThreadKey,
  perpPositionKey,
  positionThreadKey,
} from './thread-key';

/**
 * Rounds of a perp position slot (`perp_position_epochs`): who opened the
 * current one, and which thread its position notices go on. **The only copy
 * for api and engine** — every producer of a position notice resolves through
 * resolvePositionThreadKey, every "flat → held" sign writes through the
 * functions below.
 *
 * ## The two decisions a round carries (#1346)
 * - **Thread**: a round opened by a Hoko order hangs all its position notices
 *   under that order's thread (the opening fill notice is the anchor). Before
 *   this, the slot identity alone was the thread, so a reopened short's
 *   liquidation alert, stop-loss and auto-cancel quoted the first message
 *   ever sent for the slot — a long-closed short's alert (2026-11-02).
 * - **Whether to speak at all**: a round opened outside Hoko (in the
 *   exchange's own app) gets no position notices — the user decided Hoko only
 *   speaks for positions it opened. Hoko's own orders keep their order-level
 *   notices (placed / filled / cancelled) regardless.
 */

const { perpPositionEpochs, perpPositions } = schema;

type Executor = Db | Tx;

/** One perp position slot — the four columns of perpPositionKey */
export interface PositionSlot {
  exchangeAccountId: string;
  symbol: string;
  side: 'long' | 'short';
  marginMode: 'cross' | 'isolated';
}

export function positionSlotKey(slot: PositionSlot): string {
  return perpPositionKey(
    slot.exchangeAccountId,
    slot.symbol,
    slot.side,
    slot.marginMode,
  );
}

/**
 * What a position notice of this slot should do:
 * - `send: false` — the round was opened outside Hoko; say nothing;
 * - `send: true` + threadKey — reply under that thread;
 * - `send: true`, no threadKey — send ungrouped.
 */
export type PositionThread =
  | { send: true; threadKey: string | undefined }
  | { send: false };

const SEND_UNGROUPED: PositionThread = { send: true, threadKey: undefined };

/**
 * The position thread of the round `positionKey` is in now — or, once it has
 * gone flat, the round that just ended (the row outlives the snapshot; a
 * late-claimed stop-loss and the auto-cancel of its leftovers belong there).
 *
 * - `hoko` round → its anchor: the opening order's thread;
 * - `external` round → don't send (see the module comment);
 * - `legacy` round (held before rounds existed) → the epoch key: who opened
 *   it can't be proven, and muting a liquidation alert on a position a Hoko
 *   user holds right now costs far more than one alert too many;
 * - no row → send ungrouped. Only a slot no sync has written since the table
 *   shipped (a pre-deploy snapshot read by engine) — the same "can't prove
 *   it" class as legacy, and quoting nothing beats falling back to the
 *   epoch-less key, which is the "first message ever" chain this replaced.
 *
 * Read failures send ungrouped too: the round is a refinement on top of the
 * notification, never a reason to lose a liquidation alert.
 */
export async function resolvePositionThreadKey(
  db: Executor,
  positionKey: string,
): Promise<PositionThread> {
  let row:
    | {
        epoch: Date;
        origin: 'hoko' | 'external' | 'legacy';
        anchorThreadKey: string | null;
      }
    | undefined;
  try {
    [row] = await db
      .select({
        epoch: perpPositionEpochs.epoch,
        origin: perpPositionEpochs.origin,
        anchorThreadKey: perpPositionEpochs.anchorThreadKey,
      })
      .from(perpPositionEpochs)
      .where(eq(perpPositionEpochs.positionKey, positionKey))
      .limit(1);
  } catch (error) {
    console.warn(
      `[notify] position round lookup failed key=${positionKey}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return SEND_UNGROUPED;
  }
  if (!row) return SEND_UNGROUPED;
  switch (row.origin) {
    case 'external':
      return { send: false };
    case 'hoko':
      // The CHECK constraint keeps a hoko round's anchor non-null
      return { send: true, threadKey: row.anchorThreadKey ?? undefined };
    default:
      return {
        send: true,
        threadKey: positionThreadKey(positionKey, row.epoch),
      };
  }
}

/**
 * The snapshot shows these slots held. A slot without a round, or whose last
 * round ended, starts one here **as external** — no Hoko opening fill got
 * there first (that path writes before or races this one, see
 * openPositionRoundByOrder's upgrade rule). A held round is kept as is,
 * whoever opened it.
 *
 * `preexisting`: the slot already had a snapshot row before this write. With
 * no round on record that can only mean it was held before rounds existed
 * (a round is written in the same transaction as every snapshot row since):
 * `legacy`, not `external`.
 */
export async function holdPositionRoundsFromSnapshot(
  tx: Executor,
  slots: { positionKey: string; preexisting: boolean }[],
  at: Date,
): Promise<void> {
  if (slots.length === 0) return;
  const t = perpPositionEpochs;
  await tx
    .insert(t)
    .values(
      slots.map((s) => ({
        positionKey: s.positionKey,
        epoch: at,
        held: true,
        origin: s.preexisting ? ('legacy' as const) : ('external' as const),
        anchorThreadKey: null,
      })),
    )
    .onConflictDoUpdate({
      target: t.positionKey,
      set: {
        epoch: sql`case when ${t.held} then ${t.epoch} else excluded.epoch end`,
        origin: sql`case when ${t.held} then ${t.origin} else 'external' end`,
        anchorThreadKey: sql`case when ${t.held} then ${t.anchorThreadKey} else null end`,
        held: true,
      },
    });
}

/**
 * The snapshot read at `readAt` doesn't show these accounts' other slots:
 * their rounds end. Every held round of the account not in `heldKeys` is
 * ended — not only the slots whose snapshot row this write deletes: a round
 * opened by a Hoko fill whose position closed before any snapshot saw it has
 * no snapshot row, and left held it would swallow the next real opening as
 * an "add".
 *
 * Rounds that may be newer than what the reading can show are left alone:
 * those whose epoch is within POSITION_SNAPSHOT_SKEW_MS before `readAt`, or
 * after it. `readAt` is when the positions request was **sent**, and the
 * positions endpoint can lag the fills by up to that skew (Bitget) — a
 * round opened by a fill at T, read at T + 1s, may well not be in that
 * response yet. Ending it there was not a harmless flicker: the next
 * snapshot, seeing the slot held with no held round, records it `external`,
 * and every position notice of that Hoko-opened position was muted for its
 * whole life. Keeping a round that really did end costs one more snapshot
 * of being held.
 *
 * The row is kept (held = false): a stop-loss claimed late and the
 * auto-cancel of leftover protection still belong to the round that ended.
 */
export async function endPositionRounds(
  tx: Executor,
  exchangeAccountId: string,
  heldKeys: string[],
  readAt: Date,
): Promise<void> {
  const t = perpPositionEpochs;
  await tx
    .update(t)
    .set({ held: false })
    .where(
      and(
        // The account id is a uuid followed by ':' — no LIKE wildcards in it
        like(t.positionKey, `${exchangeAccountId}:%`),
        eq(t.held, true),
        lt(t.epoch, new Date(readAt.getTime() - POSITION_SNAPSHOT_SKEW_MS)),
        heldKeys.length ? notInArray(t.positionKey, heldKeys) : undefined,
      ),
    );
}

/**
 * The account row stops describing the positions its rounds were about —
 * its credentials point at another exchange account, or at the other
 * environment, or it was unbound: end every held round of it, whatever its
 * age (the skew guard of endPositionRounds is about a snapshot's view; here
 * there is no snapshot that could still show the old positions).
 *
 * Run in the transaction that deletes the account's `perp_positions`. The
 * row id survives a rebind, so held rounds left behind were inherited by the
 * new account's first snapshot (its conflict branch keeps held rows as they
 * are): a live position opened in the exchange's app took a `hoko` origin
 * and threaded under a deleted simulated order, or a stale `external` round
 * muted a position Hoko opened. Ended, the next snapshot starts each slot
 * over as `external` and a Hoko opening fill upgrades it as usual.
 */
export async function endAccountPositionRounds(
  tx: Executor,
  exchangeAccountId: string,
): Promise<void> {
  const t = perpPositionEpochs;
  await tx
    .update(t)
    .set({ held: false })
    .where(
      and(
        // The account id is a uuid followed by ':' — no LIKE wildcards in it
        like(t.positionKey, `${exchangeAccountId}:%`),
        eq(t.held, true),
      ),
    );
}

/**
 * A Hoko order on `slot`'s side just got its first fill: it opens the slot's
 * round, anchored on `anchorThreadKey` — the thread that order's own fill
 * notice goes on — so the round's position notices reply under it.
 *
 * Returns the slot's key (the round the order's notices resolve through).
 *
 * `at.filledAt` (exchange-side, ms) is a new round's epoch when known — what
 * endPositionRounds compares with a snapshot's read time is when the position
 * came to exist, not when we got round to writing it down (a fill observed by
 * a sync minutes late would otherwise look newer than snapshots that already
 * saw it closed). Unknown → now.
 *
 * The **opposite** side is deliberately not consulted, in either position
 * mode. It used to be: in one-way mode a held opposite-side snapshot row meant
 * "this fill reduced that position, open nothing". But the snapshot row is
 * only as fresh as the last sync, and two common cases made that rule lose
 * every alert of a real Hoko position for its whole life (the next snapshot
 * recorded it as external):
 * - **stale row**: the long was closed in the exchange's app, then a short
 *   opened through Hoko before the next sync removed the long's row;
 * - **flip**: buy 2 against a short of 1 — it reduced the short *and*
 *   opened a long of 1.
 * Opening a round on a fill that only reduced costs far less: the round is
 * held with no position behind it until the next snapshot, whose
 * endPositionRounds ends it (the slot isn't shown). Within that window the
 * slot has no position, so no position notice reads it; the residual errors
 * are a wrong anchor (a real opening on that side before the next sync reads
 * as an add) or speaking for a position the user then opened in the
 * exchange's app before the next sync — both err toward sending, never
 * toward muting.
 *
 * Against the round on record:
 * - none, or ended → a new `hoko` round. With no row but a snapshot row on
 *   the same side, the position predates rounds: `legacy` (Hoko is adding
 *   to it, not opening it);
 * - held and `hoko` / `legacy` → an add; the round keeps its first anchor;
 * - held and `external`, started **at or after the order was placed**
 *   (`epoch >= at.placedAt`) → the snapshot saw the position while this order
 *   was live and before its fill was recorded here; this order is what opened
 *   it → upgraded to `hoko`. Started before the order existed → the position
 *   was opened elsewhere and Hoko is adding to it; it stays external.
 *
 *   Placement time, not fill time: no adapter reports an order's **first**
 *   fill time. The `updatedTs` every producer passes as the fill time is the
 *   last update (OKX `uTime`, Bitget `updatedTime`, Deribit
 *   `last_update_timestamp`), and an opening is only noticed here on the
 *   first observed 0 → N. So a partial fill nobody observed at T1, a snapshot
 *   recording `external` at T2, and a second partial at T3 (first seen here,
 *   reported as T3) used to compare T2 >= T3 — false, and the Hoko-opened
 *   position stayed muted for life. The order's placement precedes every one
 *   of its fills, so the comparison holds whichever fill was first.
 *
 *   What it gives up: a resting Hoko order placed before the user opened the
 *   same side in the exchange's app, then filling into it, upgrades that
 *   position to `hoko`. That errs toward sending (as below), never toward
 *   muting.
 *
 * Known blind spot: a position closed and reopened by Hoko between two
 * syncs is still "held" when the reopening fill lands, so it reads as an add
 * and keeps the previous round's anchor (it used to keep the slot's very
 * first message; now at least it's a recent one of the same slot).
 */
export async function openPositionRoundByOrder(
  db: Executor,
  slot: PositionSlot,
  anchorThreadKey: string,
  at: {
    /** When the order was placed — the upgrade bound (see above) */
    placedAt: Date;
    /** Exchange-side fill time (ms); a new round's epoch. Unknown → now */
    filledAt: number | undefined;
  },
): Promise<string> {
  const sameSide = await db
    .select({ side: perpPositions.side })
    .from(perpPositions)
    .where(
      and(
        eq(perpPositions.exchangeAccountId, slot.exchangeAccountId),
        eq(perpPositions.symbol, slot.symbol),
        eq(perpPositions.side, slot.side),
        eq(perpPositions.marginMode, slot.marginMode),
      ),
    )
    .limit(1);
  const sameSideHeld = sameSide.length > 0;
  const positionKey = positionSlotKey(slot);
  const t = perpPositionEpochs;
  const restart = sql`not ${t.held}`;
  const upgrade = sql`(${t.held} and ${t.origin} = 'external' and ${t.epoch} >= ${at.placedAt.toISOString()}::timestamptz)`;
  await db
    .insert(t)
    .values({
      positionKey,
      epoch: new Date(at.filledAt ?? Date.now()),
      held: true,
      origin: sameSideHeld ? 'legacy' : 'hoko',
      anchorThreadKey: sameSideHeld ? null : anchorThreadKey,
    })
    .onConflictDoUpdate({
      target: t.positionKey,
      set: {
        epoch: sql`case when ${restart} then excluded.epoch else ${t.epoch} end`,
        origin: sql`case when ${restart} or ${upgrade} then 'hoko' else ${t.origin} end`,
        anchorThreadKey: sql`case when ${restart} or ${upgrade} then ${anchorThreadKey} else ${t.anchorThreadKey} end`,
        held: true,
      },
    });
  return positionKey;
}

/**
 * The slot a claimed exchange child order with **no parent order** belongs
 * to (plan orders placed on the position, entry plan orders). Pure.
 *
 * - reduce-only: the position it closed — a sell closes the long;
 * - entry: the position it opens — a buy opens the long.
 *
 * Margin mode comes from the child order when the exchange reports it
 * (Bitget order history, #1273), otherwise from the plan ledger's intent
 * snapshot (the mode we placed it with). Unknown → undefined = ungrouped.
 */
export function claimedChildPositionSlot(
  exchangeAccountId: string,
  o: {
    ref: { marketType: string; symbol: string };
    side: 'buy' | 'sell';
    reduceOnly: boolean;
    marginMode?: 'cross' | 'isolated' | undefined;
  },
  planRequest: unknown,
): PositionSlot | undefined {
  if (o.ref.marketType !== 'perp') return undefined;
  const marginMode = o.marginMode ?? planIntentMarginMode(planRequest);
  if (!marginMode) return undefined;
  const long = o.reduceOnly ? o.side === 'sell' : o.side === 'buy';
  return {
    exchangeAccountId,
    symbol: o.ref.symbol,
    side: long ? 'long' : 'short',
    marginMode,
  };
}

/** marginMode from a plan ledger row's `request` (jsonb, untyped) */
export function planIntentMarginMode(
  request: unknown,
): 'cross' | 'isolated' | undefined {
  if (!request || typeof request !== 'object') return undefined;
  const mode = (request as { marginMode?: unknown }).marginMode;
  return mode === 'cross' || mode === 'isolated' ? mode : undefined;
}

/**
 * A claimed entry filled longer ago than this doesn't touch the rounds. The
 * first claim pass of an account backfills 90 days of history, and an entry
 * from weeks ago would upgrade whatever `external` round the slot holds today
 * (its placement precedes any round started since) — adopting a position the
 * user opened in the exchange's app long after. A week covers any outage we'd
 * still be catching up from; the claim notice gate is far shorter (two hours).
 */
export const CLAIMED_ENTRY_ROUND_MAX_AGE_MS = 7 * 24 * 3_600_000;

/**
 * The position thread for the notice of a **claimed, parentless** exchange
 * child (api's sync claim and engine's OKX fast path share it; whichever
 * claims first sends).
 *
 * - reduce-only (protection placed on the position, executed by the
 *   exchange): a position notice — the round decides, external rounds stay
 *   silent;
 * - filled entry (a plan order opening a position): opens the round first,
 *   anchored on the claimed row's own thread, so this notice **is** the
 *   anchor. It's Hoko's own order, so it always goes out: if it only added
 *   to a round opened elsewhere, it goes on its own order thread;
 * - an unfilled entry, or slot unknown → ungrouped.
 *
 * `claimedOrderId` is the inserted orders row id; its thread is the one its
 * fill notice would use (no parent → itself).
 *
 * **Call it for every claimed child, notified or not.** The claim paths only
 * notify children filled within the last two hours; the round must not sit
 * behind that gate. After an outage longer than that, the snapshot has
 * already recorded the position a plan order opened as `external`, and the
 * claim is the only thing that would ever say otherwise — skipping it muted
 * that position's notices for life. An entry filled longer ago than
 * CLAIMED_ENTRY_ROUND_MAX_AGE_MS is left alone instead (see there).
 */
export async function claimedChildPositionThread(
  db: Executor,
  args: {
    slot: PositionSlot | undefined;
    reduceOnly: boolean;
    filledQuantity: string;
    claimedOrderId: string;
    /** Exchange-side fill time (ms); unknown → now */
    filledAt: number | undefined;
    /** Exchange-side creation time (ms); unknown → the fill time */
    placedAt: number | undefined;
  },
): Promise<PositionThread> {
  if (!args.slot) return SEND_UNGROUPED;
  if (args.reduceOnly) {
    return resolvePositionThreadKey(db, positionSlotKey(args.slot));
  }
  if (!(Number(args.filledQuantity) > 0)) return SEND_UNGROUPED;
  const own = orderThreadKey(args.claimedOrderId);
  if (!own) return SEND_UNGROUPED;
  const filledAt = args.filledAt ?? Date.now();
  if (Date.now() - filledAt > CLAIMED_ENTRY_ROUND_MAX_AGE_MS) {
    return SEND_UNGROUPED;
  }
  const positionKey = await openPositionRoundByOrder(db, args.slot, own, {
    placedAt: new Date(args.placedAt ?? filledAt),
    filledAt,
  });
  const thread = await resolvePositionThreadKey(db, positionKey);
  return thread.send ? thread : { send: true, threadKey: own };
}
