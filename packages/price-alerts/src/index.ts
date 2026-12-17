/**
 * `@hoko/price-alerts`: the single implementation of chart price alert
 * evaluation (epic #2019).
 *
 * Phase 1 runs it in the browser; phase 2 (#2025) runs the same functions
 * in engine against the same stored records. Two copies would drift on
 * exactly the details users notice — whether touching the line counts, how
 * a log-scale trend line is read — so both sides import this package.
 * Pure: no I/O, no clock, no dependency beyond `@hoko/schemas` types.
 * The record's other state changes (edit, pause, re-arm, a recorded
 * firing) are here too (`ops.ts`, #2025): api and engine write the same rows.
 */
export {
  type EvaluateResult,
  evaluate,
  expireIfDue,
  type PricePoint,
} from './evaluate';
export { channelLevels, lineValueAt, targetLevelAt } from './line-value';
export {
  applyAlertPatch,
  moveLineAnchors,
  pauseAlert,
  rearmAlert,
  recordAlertFiring,
  resumeAlert,
} from './ops';
export {
  alertActiveAt,
  alertSessionSpec,
  inCustomWindow,
  inRegularSession,
} from './window';
