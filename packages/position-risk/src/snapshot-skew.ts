/**
 * Upper bound on how far an exchange's positions endpoint lags its fills:
 * a fill timed after "positions read time − this value" may not be in that
 * positions snapshot yet. Bitget has served fills before the position they
 * changed (seen reconciling the lot ledger against snapshots).
 *
 * One copy for every judgement made against a positions snapshot — the lot
 * ledger's reconciliation (api `position-lots.ts`) and the ending of
 * position rounds (`@hoko/notifications` `endPositionRounds`). Two copies
 * would let one widen while the other doesn't, and a round ended inside the
 * lag window is recorded external by the next snapshot: every position
 * notice of a Hoko-opened position muted for its whole life.
 */
export const POSITION_SNAPSHOT_SKEW_MS = 2_000;
