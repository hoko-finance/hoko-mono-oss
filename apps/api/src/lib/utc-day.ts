/**
 * UTC day boundary (matching exchange statement definitions): `YYYY-MM-DD`.
 *
 * A separate module: the day-rollover task (equity-snapshots) and today's PnL
 * (today-pnl) both need it, and equity-snapshots depends on
 * routes/exchange-accounts, which in turn depends on today-pnl — putting it
 * on either side would create an import cycle.
 */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}
