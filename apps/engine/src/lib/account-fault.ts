import { AuthError, authFailureCode } from '@hoko/exchange-adapters';
import { recordAccountFault } from '@hoko/notifications';
import { db } from './db';

/**
 * Conditional-order execution hit an auth failure (key revoked / egress IP not
 * allowlisted) → record an account fault period (#416).
 *
 * engine is the path where **the user is not present**: triggers fire while
 * nobody is watching, and a broken key means this TP/SL — and every other
 * platform-managed leg on the account — can't execute. That is exactly when
 * the user most needs to be told, hence `background: true`. The state machine
 * and notification live in @hoko/notifications (shared with api's sync).
 * Not awaited: it may send a notification on the side, which must not hold up
 * the execution path's failure handling; it never throws itself.
 */
export function noteEngineAuthFailure(
  accountId: string,
  err: unknown,
  opts: { background?: boolean } = {},
): void {
  if (!(err instanceof AuthError)) return;
  void recordAccountFault(db, {
    accountId,
    code: authFailureCode(err),
    // Default true is the conditional-order execution path's definition. The
    // on-demand private WS only opens while the user is watching — they are
    // present and api's sync shows the error on the spot — so that caller
    // passes false: record the fault period, send no notification (#420)
    background: opts.background ?? true,
  });
}
