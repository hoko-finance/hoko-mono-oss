import { sql } from 'drizzle-orm';
import { boolean, check, text, timestamp } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';

/**
 * The **current round** of each perp position slot: when it began, who
 * opened it, and which message its notifications hang under (see
 * `@hoko/notifications` thread-key.ts, "Position threads for perps", and
 * position-thread.ts for the rules that write this table).
 *
 * A position's identity `(account, symbol, side, marginMode)` is reused
 * forever: close a short today, open another tomorrow, and both have the same
 * key. Threading on that key alone made every later message quote the very
 * first one ever sent for the slot — a liquidation alert from a short closed
 * long ago, with its stale liquidation price, hung above the new short's
 * alerts, stop-loss and auto-cancel (2026-11-02, #1346).
 *
 * ## Why a table of its own, not a column on perp_positions
 * The snapshot row is deleted the moment the position goes flat, but the
 * events that close a position's story arrive **after** that: the exchange-
 * executed stop-loss is claimed in the round that sees it flat, and the
 * auto-cancel of its leftover protection runs later still. Both must land in
 * the round that just ended, so the round has to outlive the snapshot row.
 * Rows are never deleted — one per position slot ever held, tiny.
 *
 * ## Keyed on perpPositionKey, not the four columns
 * Every producer already holds the string, and parsing it back apart is not
 * safe (Hyperliquid builder-deployed perps carry a `:` in the symbol).
 *
 * ## When a round starts and ends
 * - starts: the first sign that the slot went from flat to held — the first
 *   fill of a Hoko opening order (market / limit / plan-order entry), or the
 *   snapshot showing the position, whichever comes first;
 * - ends: the snapshot no longer shows it (`held` = false). The row stays,
 *   so events arriving after the close still find the round that ended.
 *
 * A position closed and reopened between two syncs, with no Hoko opening
 * fill in between, is never seen flat and stays in one round.
 */
export const perpPositionEpochs = hoko.table(
  'perp_position_epochs',
  {
    /** perpPositionKey(exchangeAccountId, symbol, side, marginMode) */
    positionKey: text('position_key').primaryKey(),
    /**
     * When the round's first sign arrived. Millisecond precision: a legacy
     * round's thread key carries it as epoch ms, and a value that reads back
     * differently from what was written would split the thread. It is also
     * what tells "the snapshot saw the position before Hoko's opening fill was
     * recorded" (an external round that gets upgraded, see origin) from "Hoko
     * added to a position opened elsewhere" (it stays external).
     */
    epoch: timestamp('epoch', { withTimezone: true, precision: 3 }).notNull(),
    /**
     * Whether the round is still open. The next "flat → held" sign starts a
     * new round only when this is false; while true, an opening fill and the
     * snapshot that later shows the same position are one round, whichever
     * arrived first.
     */
    held: boolean('held').notNull().default(true),
    /**
     * Who opened this round — it decides whether the round's position notices
     * (liquidation alert, wrong-side stop-loss, exchange-executed protection,
     * positionless auto-cancel) go out at all:
     * - `hoko`: a Hoko order's fill opened it → sent, under `anchor_thread_key`;
     * - `external`: the snapshot showed it with no Hoko opening fill behind it
     *   (opened in the exchange's own app) → **not sent** (user decision,
     *   #1346: Hoko only speaks for positions it opened);
     * - `legacy`: already held when this table shipped, so who opened it can't
     *   be proven → sent, ungrouped-by-order on the epoch key. Silencing the
     *   liquidation alert of a position a Hoko user is holding right now would
     *   be the costlier mistake; the class dies out as those positions close.
     */
    origin: text('origin', { enum: ['hoko', 'external', 'legacy'] }).notNull(),
    /**
     * For `hoko` rounds: the thread of the order that opened the round —
     * exactly the key that order's fill notice went out on (`order:{id}`, or
     * its parent's for a claimed exchange child). Every later position notice
     * of the round replies under that opening message.
     *
     * Stored as the resolved thread key rather than the order id: the fill
     * notice's thread is found by following hops (conditional leg → group /
     * source order, claimed child → parent), and re-deriving it at every read
     * would mean each producer walking those hops again — two walks that can
     * disagree once one of them changes. Recording the key the opening notice
     * actually used makes "same thread" true by construction. Only the first
     * opening order counts; orders that add to the round don't move it.
     */
    anchorThreadKey: text('anchor_thread_key'),
  },
  (t) => [
    check(
      'perp_position_epochs_origin_chk',
      sql`${t.origin} in ('hoko','external','legacy')`,
    ),
    // A hoko round without its anchor would silently fall back to "no
    // thread"; refuse the write instead of shipping that quietly
    check(
      'perp_position_epochs_anchor_chk',
      sql`${t.origin} <> 'hoko' or ${t.anchorThreadKey} is not null`,
    ),
  ],
);
