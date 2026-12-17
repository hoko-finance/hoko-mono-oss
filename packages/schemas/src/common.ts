import { z } from 'zod';

/**
 * All amounts/prices/quantities are decimals represented as strings, ruling
 * out floating-point error. Arithmetic always goes through this package's
 * decimal utilities (TODO: add a decimal arithmetic implementation).
 */
export const decimal = z
  .string()
  // Digit cap (audit L-3): huge digit counts overflow to Infinity via Number()
  .max(64, 'decimal string too long')
  .regex(/^-?\d+(\.\d+)?$/, 'must be a decimal string');
export type Decimal = z.infer<typeof decimal>;

/**
 * Request-side positive amounts/quantities (audit L-3): > 0 and Number()
 * finite. decimal itself allows a minus sign and any magnitude (response
 * fields like PnL genuinely need negatives); user-input budget-type fields
 * always use this type, keeping Infinity/negatives out of the matching
 * pipeline.
 */
export const positiveDecimal = decimal.refine((v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0;
}, 'must be a positive finite decimal');

/** ms timestamp (UTC) */
export const timestampMs = z.number().int().nonnegative();

/**
 * Date range on the history lists (fills, order history, review), as query
 * fields: half-open `[fromTs, toTs)`, ms UTC, either side optional.
 *
 * Plain timestamps rather than dates: "a day" is the **viewer's** day (the
 * asset page's picker works in the browser's zone), and only the browser
 * knows where its midnight falls — sending '2026-11-30' would leave the
 * server to guess a zone. Half-open so the frontend can pass "next midnight"
 * as the end: an inclusive 23:59:59.999 drops rows stored with microseconds
 * in that last millisecond.
 */
export const historyRangeQuery = {
  /** Inclusive */
  fromTs: z.coerce.number().int().nonnegative().optional(),
  /** Exclusive */
  toTs: z.coerce.number().int().nonnegative().optional(),
};

/**
 * Mandatory TTL (minutes) on the GTC close order engine places after a limit
 * execution triggers. On expiry ttlScan cancels it and closes it out as
 * expired, **no re-placing, no chasing** (a chase fallback awaits measured
 * adverse-selection data; see "Order Types & Tpsl Lifecycle Plan" Phase 1).
 * Lives in schemas because the frontend's expectation-setting copy
 * references this number — engine behavior and the minutes users see must
 * share a source; no writing 30 on each side.
 *
 * Lives in common rather than conditional-order: option plan orders' entry
 * placed orders (#792) also get this number as their default TTL, with the
 * criterion in option-match, and conditional-order imports option-match in
 * the other direction, so putting it there would create a cycle.
 */
export const CONDITIONAL_LIMIT_TTL_MINUTES = 30;
