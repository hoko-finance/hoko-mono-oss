import type { TradeNoteDoc } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  jsonb,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { orders } from './orders';
import { perpPlanOrderRequests } from './perp-plan-orders';
import { positionLots } from './position-lots';
import { users } from './users';

/**
 * "交易理由" (trade reason) notes (#1981, Discussion #1980): why an order was
 * placed / a position held, as the user wrote it.
 *
 * ## Two layers, one table
 * A review row is a closed position derived from the lot ledger, and at
 * placement time there is no lot yet, so a note hangs on whichever exists
 * when it's written:
 * - `order_id` — written with an order (or later, on its order-table row);
 * - `plan_request_id` — written with a perp plan order. The ledger row, not
 *   the `perp_plan_orders` snapshot: the snapshot is rebuilt every sync and
 *   its rows vanish on trigger, while the ledger row lives on and the
 *   triggered child order points back at it (`orders.plan_request_id`), which
 *   is how the note reaches the review;
 * - `anchor_lot_id` — written on the position (while held, or in review).
 *   The position's first lot: its id is exactly the review row's `id`.
 * Exactly one anchor per row (CHECK below), and each anchor at most one note
 * (the three uniques): a PUT is an upsert on the anchor.
 *
 * ## Why a table of its own, not a column on orders / lots
 * Only adds a table — nothing existing is rewritten, and the lot ledger stays
 * a pure projection of fills (its rows are deleted and re-made by the
 * reclaim paths in apps/api lib/position-lots.ts; a note column there would
 * be lost silently by every such rewrite instead of explicitly by a cascade).
 *
 * ## Cascades
 * All three anchors `ON DELETE CASCADE`: unbinding an account deletes its
 * orders / lots / plan ledger, and the ledger reclaim paths delete genesis or
 * phantom lots. A plain FK would make those deletes fail — breaking the
 * ledger to keep a note on a row that no longer exists. The cost: a position
 * note anchored to a lot the ledger later reclaims is gone with it (rare:
 * reclaim replaces seed/phantom lots, not lots from Hoko's own fills).
 *
 * Open-source object (not under schema/cloud/).
 */
export const tradeNotes = hoko.table(
  'trade_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * Owner. Redundant with each anchor's own user_id, kept so every read and
     * write filters by it directly: someone else's note is a 404 without a
     * join to prove ownership
     */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    orderId: uuid('order_id')
      .unique('trade_notes_order_uq')
      .references(() => orders.id, { onDelete: 'cascade' }),
    planRequestId: uuid('plan_request_id')
      .unique('trade_notes_plan_request_uq')
      .references(() => perpPlanOrderRequests.id, { onDelete: 'cascade' }),
    anchorLotId: uuid('anchor_lot_id')
      .unique('trade_notes_anchor_lot_uq')
      .references(() => positionLots.id, { onDelete: 'cascade' }),
    /**
     * Tiptap JSON, already validated against `tradeNoteDoc` (the allowlist in
     * @hoko/schemas) — readers render it as is
     */
    body: jsonb('body').$type<TradeNoteDoc>().notNull(),
    /**
     * Plain-text projection (`tradeNotePlainText`): what the length rule
     * counts, and the column a later search would read
     */
    plain: text('plain').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    /**
     * Exactly one anchor. Zero would be a note nobody can read back (every
     * read path goes by an anchor); two would show it twice, once per anchor
     */
    check(
      'trade_notes_one_anchor_chk',
      sql`num_nonnulls(${t.orderId}, ${t.planRequestId}, ${t.anchorLotId}) = 1`,
    ),
    /**
     * The agent API's note list (#2183): the user's notes newest first,
     * keyset on (created_at, id). Every other read goes by anchor through
     * the three uniques; without this one the list scans every user's notes
     */
    index('trade_notes_user_created_idx').on(
      t.userId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  ],
);
