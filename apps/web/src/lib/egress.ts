import { type ExchangeAccount, missingEgressIps } from '@hoko/schemas';

/**
 * Our fixed egress IPs (VITE_EGRESS_IP, comma-separated) — the ones users
 * must add to the exchange's IP allowlist.
 *
 * They differ per environment (local dev has no fixed egress at all), hence
 * an env var; when unset, the related hint isn't shown at all — showing a
 * wrong IP is worse than showing none. When api and engine run on separate
 * machines, list both: engine is the one sending trigger-order executions
 * and chase amends, and missing its IP only blows up the moment a TP/SL
 * actually triggers.
 *
 * The api side reads the same VITE_-prefixed key (see configuredEgressIps in
 * apps/api/src/lib/egress.ts): the IPs shown to users for allowlisting and
 * the IPs the gateway uses to judge "who's missing from the allowlist" must
 * be the same list. Note this is injected at build time; changing the value
 * takes a frontend rebuild.
 */
export const EGRESS_IPS = (
  (import.meta.env.VITE_EGRESS_IP as string | undefined) ?? ''
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * Our egress IPs missing from this account's exchange allowlist.
 * The whole definition (including the cases that "return empty when it
 * can't tell") is in schemas' missingEgressIps, and the binding gateway uses
 * the same function — blocking at binding and alerting after binding can't
 * each have their own standard.
 */
export function missingIpsFor(account: ExchangeAccount): string[] {
  return account.check ? missingEgressIps(account.check, EGRESS_IPS) : [];
}

/**
 * One exchange may have several bound accounts; merged and deduped for the
 * UI
 */
export function mergeMissingIps(accounts: ExchangeAccount[]): string[] {
  return [...new Set(accounts.flatMap(missingIpsFor))];
}
