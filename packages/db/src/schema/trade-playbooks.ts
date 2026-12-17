import type { TradePlaybookDoc } from '@hoko/schemas';
import { index, jsonb, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Trade playbooks (#2081, Discussion #2079): the user's own trading rules and
 * checklists, a titled rich-text document each, at most
 * `TRADE_PLAYBOOK_MAX_PER_USER` per user (enforced by api under a lock on the
 * user row, see apps/api lib/trade-playbooks.ts).
 *
 * Stored server-side so every device reads the same playbook. Edits are
 * guarded by `updated_at` (compare-and-set on PUT), which is why it is a
 * millisecond column: the api hands it out as epoch ms and compares it back
 * exactly — at the default microsecond precision the value the client holds
 * could never equal the stored one.
 *
 * Open-source object (not under schema/cloud/).
 */
export const tradePlaybooks = hoko.table(
  'trade_playbooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Trimmed, 1–60 characters (`tradePlaybookTitle`) */
    title: text('title').notNull(),
    /**
     * Tiptap JSON, already validated against `tradePlaybookDoc` (the
     * allowlist in @hoko/schemas) — readers render it as is
     */
    body: jsonb('body').$type<TradePlaybookDoc>().notNull(),
    /**
     * Plain-text projection (`tradePlaybookPlainText`): what the length rule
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
    // The list endpoint: one user's playbooks, newest edit first
    index('trade_playbooks_user_updated_idx').on(t.userId, t.updatedAt),
  ],
);
