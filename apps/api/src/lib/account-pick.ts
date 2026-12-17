/**
 * Decides which row to use from "the account selected in the request + the
 * candidate rows found" (resolveOptionAccount and the boundAccountId of
 * perp-tpsl-amendments-query share one definition, #829).
 *
 * `rows` are candidates already filtered by ownership (userId + exchange +
 * status) and `accountId` (if given); at most two rows suffice to decide. No
 * account selected and more than one candidate → `account_required`, **never
 * fall back to the first row**: previously `findFirst` had no orderBy, so with
 * multiple rows it was undefined which account an order / cancel / close
 * landed on.
 */
export function pickAccountRow<R>(
  rows: readonly R[],
  accountId: string | undefined,
): R | 'account_required' | undefined {
  if (!accountId && rows.length > 1) return 'account_required';
  return rows[0];
}
