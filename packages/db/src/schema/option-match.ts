import type {
  MatchRejectionReason,
  NoviceMatchCard,
  NoviceMatchRequest,
} from '@hoko/schemas';
import { jsonb, numeric, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Audit records of novice-mode automatic contract matching (PRD P0
 * explainability and audit): the parameters used, candidate set, final
 * selection and no-match reason are all persisted for replay, audit and
 * customer complaint handling.
 */
export const optionMatchRecords = hoko.table('option_match_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  request: jsonb('request').$type<NoviceMatchRequest>().notNull(),
  /** Candidates that passed the filter pipeline (with each scoring basis) */
  candidates: jsonb('candidates').notNull(),
  /**
   * Candidate cards returned to the frontend ([0] is the top recommendation);
   * order placement validates the symbol against this set
   */
  cards: jsonb('cards').$type<NoviceMatchCard[]>(),
  selected: jsonb('selected').$type<NoviceMatchCard>(),
  rejectionReason: text('rejection_reason').$type<MatchRejectionReason>(),
  /**
   * Scoring parameter snapshot (delta deviation / spread / budget-fit
   * weights), so results can be replayed
   */
  scoringParams: jsonb('scoring_params').notNull(),
  impliedExpectedMovePct: numeric('implied_expected_move_pct'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
