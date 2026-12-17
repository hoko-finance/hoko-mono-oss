import { AuthError } from '@hoko/exchange-adapters';
import {
  clearAccountFault,
  inFaultBackoff,
  recordAccountFault,
} from '@hoko/notifications';
import { authFailureCode } from './auth-failure';
import { db } from './db';

/**
 * The three api-side hooks for the account auth-fault period (the state
 * machine itself is in account-fault.ts of @hoko/notifications, shared with
 * engine). Issue #416.
 */

type FaultRow = {
  id: string;
  authFaultCode: string | null;
  authFaultLastAt: Date | null;
  authFaultCount: number;
};

/**
 * Whether auto sync should skip: during backoff returns the fault code (the
 * caller hands it back to the panel as this round's sync result without
 * hitting the exchange). `force` (user clicks "同步" (Sync)) always passes
 * through — the recovery channel must stay open; after fixing the whitelist
 * on the exchange, one click should show the result, not wait out the
 * backoff window.
 */
export function autoSyncBlockedBy(
  account: FaultRow,
  force: boolean | undefined,
): string | undefined {
  if (force) return undefined;
  return inFaultBackoff(account, Date.now())
    ? (account.authFaultCode ?? undefined)
    : undefined;
}

/**
 * Sync failed: only auth-type failures (Key invalid / IP not whitelisted)
 * enter the fault period. Not awaited — bookkeeping may also send a
 * notification (Telegram has an outbound timeout) and shouldn't hold up the
 * sync response; it never throws itself.
 *
 * `background`: only paths where the **user isn't present** (timers etc.)
 * pass true, and only then is a notification sent (when the user is present
 * the error is already shown in place).
 */
export function noteSyncFailure(
  accountId: string,
  err: unknown,
  background: boolean,
): void {
  if (!(err instanceof AuthError)) return;
  void recordAccountFault(db, {
    accountId,
    code: authFailureCode(err),
    background,
  });
}

/**
 * One success proves auth recovered: end the fault period. No writes on
 * healthy accounts
 */
export function noteSyncSuccess(account: FaultRow): void {
  if (account.authFaultCode) void clearAccountFault(db, account.id);
}
