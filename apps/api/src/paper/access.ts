/**
 * Who may use the paper api (#2350): login emails in `PAPER_ALLOWED_EMAILS`
 * (comma-separated, case-insensitive; mechanics in lib/email-allowlist.ts).
 *
 * Hiding the live terminal's paper switch (`PAPER_SWITCH_EMAILS`) isn't
 * enough on its own: anyone signed in to the same Privy app can call
 * `/api-paper/...` by hand, and `/paper/ensure` would give them a wallet in
 * the paper database. This is the server-side half.
 *
 * - **Unset / empty = everyone.** The opposite of the other email lists, on
 *   purpose: the open-source paper edition and the standalone paper host
 *   are open to every signed-in user today, and must stay so without new
 *   config.
 * - Set: only listed emails. An email Privy can't return is "not allowed"
 *   (and not cached) — with a list in place, a Privy hiccup must not open
 *   the door.
 * - The dev bypass identity is always allowed (email-allowlist.ts), and so
 *   is the `AUTH_MODE=local` owner: there's no Privy to ask for an email,
 *   and that mode is one person on loopback by construction, so a list
 *   could only lock the owner out of their own install.
 *
 * Enforced through the auth gate (middleware/auth-gate.ts), installed by
 * paper/mount.ts only when HOKO_PAPER is on, so it runs inside requireAuth
 * before any handler — `/paper/ensure` included — and at WebSocket auth.
 */

import type { PaperNotAllowedError } from '@hoko/schemas';
import { createEmailAllowlist } from '../lib/email-allowlist';
import { localAuthMode } from '../lib/env';
import { LOCAL_OWNER_DID } from '../lib/local-auth';
import { fetchPrivyEmails } from '../middleware/auth';
import type { AuthGate } from '../middleware/auth-gate';

export const PAPER_ALLOWED_EMAILS_ENV = 'PAPER_ALLOWED_EMAILS';

/**
 * Factory so tests can pass a fake email lookup (and a local-mode flag);
 * production uses `paperAccessGate` below
 */
export function createPaperAccessGate(
  fetchEmails: (
    privyDid: string,
  ) => Promise<string[] | null> = fetchPrivyEmails,
  local: boolean = localAuthMode,
): AuthGate {
  const allowlist = createEmailAllowlist(
    PAPER_ALLOWED_EMAILS_ENV,
    fetchEmails,
    {
      emptyMeans: 'everyone',
    },
  );
  return async (privyDid) => {
    if (local && privyDid === LOCAL_OWNER_DID) return null;
    if (await allowlist.isAllowed(privyDid)) return null;
    const body: PaperNotAllowedError = { error: 'paper_not_allowed' };
    return { status: 403, body };
  };
}

export const paperAccessGate: AuthGate = createPaperAccessGate();
