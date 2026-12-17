import { create } from 'zustand';
// Relative path rather than the `@/i18n` alias: this file is imported
// directly by the repo-root tests/, and bun only applies paths mapping to
// "files covered by the cwd's tsconfig" (same reason as ./auth).
import { t } from '../i18n';
import { resolvePrivyAppId } from './runtime-config';

/**
 * The single source of auth state (REST / WS / route guards share one
 * check).
 *
 * The Privy App ID is the site-wide auth master switch, same check as the
 * server's `PRIVY_APP_ID`. It comes from `VITE_PRIVY_APP_ID` at build time,
 * or from the runtime `/config.js` a self-hosted image writes at start
 * (resolvePrivyAppId, #2104):
 * - set: uses Privy (email / Google / X); when logged out, AuthGate blocks
 *   the whole site at the login page;
 * - unset: dev fallback — with `ALLOW_DEV_FALLBACKS=1` the server treats
 *   every request as a fixed test identity, so the frontend has no login at
 *   all (`authenticated` always true).
 *   Self-hosted `AUTH_MODE=local` (#895) takes this branch too: the server
 *   treats every request as the local owner, and the frontend likewise sends
 *   no token and /ws is ready on connect. No separate frontend switch — to
 *   the frontend both are the same thing ("the server doesn't want me to log
 *   in"), and in local mode the api refuses to start if `VITE_PRIVY_APP_ID`
 *   is set, so a frontend and backend built from the same .env can't have
 *   one requiring login while the other doesn't verify.
 *
 * Why "pick one of two implementations" rather than an `if` in components:
 * the switch is a constant, chosen once at module load, and the
 * dev-fallback branch needs no store subscription at all.
 *
 * This file **doesn't import Privy** (#1117): Privy plus its wallet stack is
 * about half of first-screen JS and appears only in the lazily loaded
 * privy-bridge.tsx; once that mounts PrivyProvider it pushes usePrivy's
 * result into the store below via publishPrivyAuth, and useAuth reads the
 * store. Until the bridge loads, `ready` is false — the same state as the
 * SDK itself not being ready, so AuthGate's handling is unchanged.
 */
export const AUTH_ENABLED = Boolean(resolvePrivyAppId());

export interface AuthState {
  /**
   * Whether real login is enabled (false = dev fallback, no notion of
   * login)
   */
  enabled: boolean;
  /** Whether the SDK is ready; until then `authenticated` can't be trusted */
  ready: boolean;
  authenticated: boolean;
  /**
   * Display identity (email > third-party account > DID tail); undefined
   * when logged out
   */
  label?: string;
  /**
   * Privy DID (did:privy:...); undefined when logged out.
   * Used only as the distinct_id for error reporting (the server's
   * captureError userId is the same value; only with the same value on both
   * sides can one incident's frontend and backend be linked). Display always
   * uses label; the DID never enters the UI.
   */
  did?: string;
  login: () => void;
  logout: () => Promise<void>;
}

/**
 * State before the bridge finishes loading. `login` is a no-op rather than
 * queued: the login page itself records clicks before `ready` and replays
 * them once ready (pages/login.tsx); queuing here too would open it twice.
 */
const PRIVY_PENDING: AuthState = {
  enabled: true,
  ready: false,
  authenticated: false,
  login: () => {},
  logout: async () => {},
};

const usePrivyAuthStore = create<{ state: AuthState }>()(() => ({
  state: PRIVY_PENDING,
}));

/**
 * Called by privy-bridge.tsx whenever usePrivy's result changes. The object
 * is replaced only after a field-by-field comparison: any change in
 * useAuth's return reference reruns AuthGate's effect that lists `logout` as
 * a dependency (same reason DEV_AUTH is a module-level constant).
 */
export function publishPrivyAuth(next: Omit<AuthState, 'enabled'>): void {
  const prev = usePrivyAuthStore.getState().state;
  if (
    prev.ready === next.ready &&
    prev.authenticated === next.authenticated &&
    prev.label === next.label &&
    prev.did === next.did &&
    prev.login === next.login &&
    prev.logout === next.logout
  ) {
    return;
  }
  usePrivyAuthStore.setState({ state: { enabled: true, ...next } });
}

function usePrivyAuth(): AuthState {
  return usePrivyAuthStore((s) => s.state);
}

/**
 * Dev fallback: no such thing as login, let everything through (aligned with
 * the server's requireAuth bypass).
 *
 * A module-level constant rather than a new object each time: AuthGate's 401
 * effect lists `logout` as a dependency, and a new return reference on every
 * render would rerun that effect every frame (it includes
 * queryClient.clear()).
 */
const DEV_AUTH: AuthState = {
  enabled: false,
  ready: true,
  authenticated: true,
  label: t('auth-local-dev-user'),
  login: () => {},
  logout: async () => {},
};

function useDevAuth(): AuthState {
  return DEV_AUTH;
}

export const useAuth: () => AuthState = AUTH_ENABLED
  ? usePrivyAuth
  : useDevAuth;

const PRIVY_TOKEN_KEY = /^privy:(?:.+:)?(?:token|refresh_token|id-token|pat)$/;
const PRIVY_SESSION_COOKIE = /(?:^|;\s*)privy-(?:[^=]*-)?(?:session|token)=/;

/**
 * **Might** this device have a Privy session? — used only by AuthGate to
 * decide "what to draw before the SDK is ready".
 *
 * Why guess: `ready` waits for Privy's JS to run and then fetch the app
 * config from auth.privy.io (custom headers = an extra CORS preflight first;
 * the config is cached only 300s). Until then the whole site is one
 * "加载中" (Loading) screen, while what a logged-out visitor is waiting for
 * is really just a static login page — measured (slow 4G + 4x CPU) this
 * serial wait is 1–3s, landing right on the home page's LCP (#1114). So
 * when "this device clearly has no session", draw the login page first and
 * let the buttons take effect once the SDK is ready (see pages/login.tsx).
 *
 * The check only recognizes **token-type** keys (`privy:token` /
 * `privy:refresh_token` / `privy:<id>:token` etc.; key names in
 * @privy-io/js-sdk-core's session/keys): Privy deletes them on logout,
 * while `privy:caid` and `privy:connections` exist even when logged out.
 * During an OAuth redirect back (URL has `privy_oauth_*`) the token isn't
 * written yet, but the SDK is about to complete login, so it's also treated
 * as "has a session".
 *
 * The cost of a wrong guess is bounded: guessing "no session" when there is
 * one → the login page flashes before entering the app; guessing "has a
 * session" when there isn't → back to the old behavior (loading). If Privy
 * ever renames its keys, the worst case is logged-in users seeing the login
 * page flash every time — so better to recognize extra keys than miss one.
 */
export function mayHavePrivySession(
  search: string = window.location.search,
): boolean {
  try {
    if (/[?&]privy_oauth_/.test(search)) return true;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && PRIVY_TOKEN_KEY.test(key)) return true;
    }
    return PRIVY_SESSION_COOKIE.test(document.cookie);
  } catch {
    // Storage unreadable (private mode / disabled): can't tell, so wait for
    // the SDK as before
    return true;
  }
}

interface SessionState {
  /**
   * The server has deemed the session invalid (got a 401); re-login needed
   */
  expired: boolean;
  markExpired: () => void;
  clearExpired: () => void;
  /**
   * The login is fine but its Hoko account was deleted (401
   * `account_deleted`, #2333): a token from before the deletion, or a
   * Privy user not yet deleted (#2399). Not an expiry, so AuthGate explains
   * it on the "account deleted" screen (with a log-out) instead of silently
   * dropping to the login page
   */
  accountDeleted: boolean;
  markAccountDeleted: () => void;
  clearAccountDeleted: () => void;
}

export const useSessionStore = create<SessionState>()((set) => ({
  expired: false,
  markExpired: () => set({ expired: true }),
  clearExpired: () => set({ expired: false }),
  accountDeleted: false,
  markAccountDeleted: () => set({ accountDeleted: true }),
  clearAccountDeleted: () => set({ accountDeleted: false }),
}));

/**
 * Whether requests are pointless right now: the session expired or the
 * account is gone. Both stop query retries and keep their failures out of
 * error reporting (lib/query-defaults.ts, lib/telemetry-policy.ts)
 */
export function sessionUnusable(): boolean {
  const s = useSessionStore.getState();
  return s.expired || s.accountDeleted;
}

/**
 * Site-wide 401 funnel: REST (lib/api.ts's fetch wrapper) and WS (invalid
 * token error frames) both end up here. Once set, AuthGate immediately tears
 * down the app shell — with login enabled it forces logout and returns to
 * the login page with a "登录已失效" (Session expired) notice. Otherwise an
 * expired token shows up only as empty data site-wide + a reconnect every
 * 30s, while the only way out (the top-bar account menu) lives in that very
 * shell that no longer works.
 *
 * Set under dev fallback too: a 401 then can only mean the server doesn't
 * have `ALLOW_DEV_FALLBACKS` enabled, or the build is missing
 * `VITE_PRIVY_APP_ID` so the frontend wrongly thinks it's in fallback.
 * Neither has a login to go to, but users shouldn't be left on a
 * failed-to-load screen; AuthGate shows the reason and a reload entry.
 */
export function notifyUnauthorized(): void {
  useSessionStore.getState().markExpired();
}

/**
 * Funnel for 401 `account_deleted` (#2333): lib/api.ts calls it when a
 * response says the account behind this login was deleted
 */
export function notifyAccountDeleted(): void {
  useSessionStore.getState().markAccountDeleted();
}
