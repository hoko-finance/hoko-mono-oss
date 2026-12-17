import { createEmailAllowlist } from './email-allowlist';

/**
 * Allowlist of accounts (internal) permitted to bind demo-trading API keys,
 * from env var `SIMULATED_ALLOWED_EMAILS` (comma-separated, case- and
 * surrounding-whitespace-insensitive; mechanics in lib/email-allowlist.ts).
 *
 * Demo trading is a channel for our own integration work and smoke tests, not
 * a product feature: demo accounts' assets, fills and stats are all fake; a
 * regular user binding one only gets a screen of numbers matching no real
 * funds, and plants the most damaging doubt of all — "is this platform's data
 * real?". So only live binding is offered publicly.
 *
 * Unset / empty is treated as an empty list (fail-closed): this channel is
 * closed to the public anyway; a missing config at worst sends internal
 * accounts back to live binding, never the reverse of opening demo trading to
 * everyone. The frontend does **not** embed this list (the emails would ship
 * in the build output); it asks the server for the verdict instead, see
 * GET /exchange-accounts/capabilities.
 */
const allowlist = createEmailAllowlist('SIMULATED_ALLOWED_EMAILS');

/**
 * Whether the normalized email is on the allowlist (casing and surrounding
 * whitespace shouldn't decide permissions)
 */
export function isSimulatedAllowedEmail(email: string): boolean {
  return allowlist.isAllowedEmail(email);
}

/**
 * Whether this user may bind demo-trading keys.
 *
 * Three call sites must share the same check (otherwise you get "UI shows the
 * checkbox, submit is rejected" or the reverse): the bind endpoint, the detect
 * endpoint, and the capabilities endpoint the frontend uses to decide whether
 * to show the checkbox.
 *
 * Returns false whenever the email can't be fetched (fail-closed): demo
 * trading is an optional channel; if undecidable, fall back to live. The cost
 * is only that internal accounts can't tick it while Privy is flaky; allowing
 * instead would make the list meaningless. Local dev runs almost entirely on
 * demo trading, so the dev fallback identity is allowed (email-allowlist.ts).
 */
export function canBindSimulated(privyDid: string): Promise<boolean> {
  return allowlist.isAllowed(privyDid);
}
