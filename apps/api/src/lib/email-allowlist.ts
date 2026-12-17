import { devAuthDid, fetchPrivyEmails } from '../middleware/auth';
import { devFallbacksEnabled } from './env';

/**
 * An allowlist of accounts by login email, from one comma-separated env var
 * (case- and surrounding-whitespace-insensitive). Shared by every "only these
 * people" switch (demo-trading binding, `lib/simulated-access.ts`; hosted
 * pages opened to a few accounts first) so they all decide the same way:
 *
 * - **fail-closed**: unset / empty = nobody; an email that can't be fetched
 *   (Privy hiccup) = not allowed, and isn't cached;
 * - the frontend never embeds the list (the emails would ship in the build
 *   output): it asks the server for the verdict;
 * - process.env is read lazily, memoized by its raw string, so tests can swap
 *   the list by changing the env var whatever the module load order.
 *
 * One list reads an empty value the other way round: the paper api's
 * `PAPER_ALLOWED_EMAILS` (lib/paper-access.ts, #2350), where unset has to
 * mean "everyone" so the open-source paper edition and the existing paper
 * host keep working without new config (`emptyMeans: 'everyone'`). Only the
 * empty case flips: once the list has entries, a failed lookup is still
 * "not allowed".
 */
export interface EmailAllowlist {
  /** Whether a (normalized) email is on the list */
  isAllowedEmail(email: string): boolean;
  /**
   * Whether this user is allowed. Cached per DID for 5 minutes: upstream
   * `getUserById` is marked strictly rate-limited by Privy, and the answer
   * for one person doesn't change within minutes (the worst case is a list
   * change taking effect 5 minutes late)
   */
  isAllowed(privyDid: string): Promise<boolean>;
}

const TTL_MS = 5 * 60_000;
/**
 * Cache cap: leaving the number of DIDs a process has seen unbounded is a
 * memory leak that grows with connection count
 */
const MAX_ENTRIES = 1000;

export interface EmailAllowlistOptions {
  /**
   * What an unset / empty list means. Default `'nobody'` (fail-closed, every
   * existing list); see the header for the one `'everyone'` list
   */
  emptyMeans?: 'nobody' | 'everyone';
}

export function createEmailAllowlist(
  envVar: string,
  /** The email lookup; tests pass a fake to count calls */
  fetchEmails: (
    privyDid: string,
  ) => Promise<string[] | null> = fetchPrivyEmails,
  { emptyMeans = 'nobody' }: EmailAllowlistOptions = {},
): EmailAllowlist {
  let cachedRaw: string | undefined;
  let cachedEmails = new Set<string>();
  const cache = new Map<string, { allowed: boolean; expiresAt: number }>();

  function allowedEmails(): ReadonlySet<string> {
    const raw = process.env[envVar] ?? '';
    if (raw !== cachedRaw) {
      cachedRaw = raw;
      cachedEmails = new Set(
        raw
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      // A changed list invalidates every cached verdict
      cache.clear();
    }
    return cachedEmails;
  }

  function isAllowedEmail(email: string): boolean {
    const normalized = email.trim().toLowerCase();
    // An empty email must not match a config accident like "the list also
    // contains an empty string" (split already filters; belt and braces)
    return normalized !== '' && allowedEmails().has(normalized);
  }

  async function isAllowed(privyDid: string): Promise<boolean> {
    // Under dev fallback there's no Privy and all requests share one fixed
    // test identity, so no email can be fetched: rejecting would hide the
    // gated feature from local dev entirely. The check is exactly
    // requireAuth's bypass (explicit switch + that fixed DID), not loosened
    // one bit
    if (devFallbacksEnabled && privyDid === devAuthDid) return true;

    // Read the list first: a changed env var clears the verdicts below.
    // An empty list answers without Privy: nobody can match, and the hosted
    // Markets gate asks on every live page load (getUserById is strictly
    // rate-limited, middleware/auth.ts fetchPrivyEmails). Same for an
    // "empty = everyone" list: the answer is yes without a lookup
    if (allowedEmails().size === 0) return emptyMeans === 'everyone';
    const hit = cache.get(privyDid);
    if (hit && hit.expiresAt > Date.now()) return hit.allowed;

    const emails = await fetchEmails(privyDid);
    // Don't cache a failed lookup: it's transient; the next request asks again
    if (emails === null) return false;

    const allowed = emails.some(isAllowedEmail);
    if (cache.size >= MAX_ENTRIES) cache.clear();
    cache.set(privyDid, { allowed, expiresAt: Date.now() + TTL_MS });
    return allowed;
  }

  return { isAllowedEmail, isAllowed };
}
