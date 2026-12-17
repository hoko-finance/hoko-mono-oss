import { sql } from 'drizzle-orm';
import {
  check,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Drawings and indicators of the basic chart (Vela), tied to the account
 * (#1006).
 *
 * Since #972 they lived in browser localStorage: not cross-device, gone after
 * switching browsers / clearing site data, and the same set shown when
 * switching accounts in one browser. Like the watchlist (watchlist_items) this
 * is "must survive a device switch" data, so it is stored on the account; the
 * local copy is demoted to cache and offline fallback (web's
 * lib/vela/chart-persistence.ts).
 *
 * **A key-value table rather than two dedicated tables**: values are Vela
 * documents verbatim (drawings `drawings.toJSON()`, the indicator ledger's
 * natives); their shape is owned by Vela and changes with its versions; the
 * server only checks key shape and size, never parses values. Keys follow the
 * localStorage scheme (minus the `hoko-vela-` prefix) with the version in the
 * key: when the shape changes a new key is used and old values simply lapse,
 * no data migration needed. The key whitelist is chartStateKey in schemas.
 *
 * No trading / account data is stored: fill markers, entry price, liquidation
 * price and order lines are not Vela drawings (they are indicator output and
 * renderer layers) and don't enter `drawings.toJSON()`; the two internal
 * indicator layers are filtered out by type on the web side.
 */
export const chartStates = hoko.table(
  'chart_states',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /**
     * `drawings:v2:{live|demo}:{symbol}`,
     * `drawings:v1:{exchange}:{live|demo}:{symbol}` (pre-#1025, read-only
     * migration), `indicators:v1`, `layers:v1`
     */
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // One value per key, overwritten whole: the primary key is the source of
    // truth for idempotency (concurrent writes from two clients: last wins)
    primaryKey({ name: 'chart_states_pk', columns: [t.userId, t.key] }),
    // Shape is validated at the API layer; this only backstops a length cap so
    // writes bypassing the API can't insert oversized keys
    check('chart_states_key_len_chk', sql`char_length(${t.key}) <= 128`),
  ],
);
