import type { LegalConsentStatus } from '@hoko/schemas';

/**
 * Where the consent gate (components/auth-gate.tsx `ConsentGate`) stands,
 * as a pure function so the "a terms bump stops existing users" rule has a
 * test of its own (#1357 bumped the version for the trading-cashback §5).
 *
 * - settled: the account accepted the version in effect → let through.
 * - pre_accepted: not yet on the server, but this browser ticked the
 *   **current** version on the login page a moment ago (before an OAuth
 *   redirect) → record it silently.
 * - ask: everything else, notably an existing user whose accepted version
 *   (and whose localStorage trace) is an older one — they must read and
 *   tick again. A stale local trace must never count: it is exactly what a
 *   user who accepted the previous text has.
 */
export type ConsentState = 'settled' | 'pre_accepted' | 'ask';

export function consentState(
  data: Pick<LegalConsentStatus, 'acceptedVersion' | 'currentVersion'>,
  locallyAccepted: string | null,
): ConsentState {
  if (data.acceptedVersion === data.currentVersion) return 'settled';
  if (locallyAccepted === data.currentVersion) return 'pre_accepted';
  return 'ask';
}
