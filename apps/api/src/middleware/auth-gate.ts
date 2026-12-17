/**
 * A deployment-wide "who may use this backend at all" check that runs right
 * after authentication, on every authenticated HTTP route (requireAuth) and
 * the WebSocket's first-message auth (ws/hub.ts). Today its one user is the
 * paper api's `PAPER_ALLOWED_EMAILS` (paper/access.ts, #2350).
 *
 * Why a slot rather than auth.ts importing the paper check directly: that
 * check is built on lib/email-allowlist.ts, which itself imports
 * `fetchPrivyEmails` / `devAuthDid` from auth.ts — a direct import would be
 * an import cycle (Biome `noImportCycles`). This module imports nothing, the
 * paper side installs into it (paper/mount.ts, only under HOKO_PAPER), and
 * the live api never installs anything, so requireAuth there is unchanged.
 *
 * Inside requireAuth rather than as an app-level middleware because only
 * requireAuth knows who the caller is, and it runs before every
 * authenticated handler — in particular before `/paper/ensure` creates the
 * user row and the wallet.
 */

export interface AuthGateRejection {
  status: 403;
  body: { error: string };
}

export type AuthGate = (privyDid: string) => Promise<AuthGateRejection | null>;

let installed: AuthGate | null = null;

/**
 * Install the gate; returns the uninstall (tests). One gate per process:
 * installing a second one while one is in place is a wiring mistake and
 * throws instead of silently dropping the first
 */
export function installAuthGate(gate: AuthGate): () => void {
  if (installed && installed !== gate) {
    throw new Error('[auth-gate] a gate is already installed');
  }
  installed = gate;
  return () => {
    if (installed === gate) installed = null;
  };
}

/** null = let through (also when no gate is installed) */
export function authGateRejection(
  privyDid: string,
): Promise<AuthGateRejection | null> {
  return installed ? installed(privyDid) : Promise.resolve(null);
}
