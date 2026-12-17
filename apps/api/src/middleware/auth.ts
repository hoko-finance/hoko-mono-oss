import { createPublicKey } from 'node:crypto';
import {
  API_KEY_PREFIX,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
} from '@hoko/schemas';
import { trackEvent } from '@hoko/telemetry';
import { PrivyClient } from '@privy-io/server-auth';
import { createMiddleware } from 'hono/factory';
import { collectDailyUserSignals } from '../cloud-hooks';
import { devFallbacksEnabled, env, localAuthMode } from '../lib/env';
import { LOCAL_OWNER_DID, localRequestRejection } from '../lib/local-auth';
import { authGateRejection } from './auth-gate';
import { annotateTelemetryContext } from './trace';

export type AuthEnv = {
  Variables: {
    /**
     * Privy DID (did:privy:...); routes exchange it for the platform user.
     * Under AUTH_MODE=local it's always LOCAL_OWNER_DID (did:local:owner,
     * see lib/local-auth)
     */
    privyDid: string;
  };
};

/**
 * Default test identity for the dev auth bypass (the rate limiter recognizes
 * it as a shared identity and buckets by IP instead)
 */
export const DEV_LOCAL_DID = 'did:privy:dev-local';

/**
 * The identity the dev auth bypass actually uses: DEV_LOCAL_DID by default;
 * DEV_AUTH_DID can point it at another user (e.g. the one owning an
 * already-bound demo Key). Neither constraint is relaxed — this value is read
 * only in the branch where devFallbacksEnabled is true, and that flag itself
 * requires non-production + loopback listen.
 */
export const devAuthDid = env.DEV_AUTH_DID || DEV_LOCAL_DID;

const privy = new PrivyClient(env.PRIVY_APP_ID, env.PRIVY_APP_SECRET);

/**
 * Local verification public key (undefined = fall back to the SDK's default
 * of fetching the key remotely).
 *
 * Without this parameter, `verifyAuthToken` first fetches this app's public
 * key from auth.privy.io before verifying. That hop is the only external
 * dependency in the whole auth chain, and the worst kind of failure: when it
 * slows or drops, **every request with a valid token becomes 401 invalid
 * token**, and the frontend's handling force-logs-out the active user, clears
 * the cache and kicks them back to the login page — the server is fine, yet
 * the user is "logged in but 401 everywhere". It really happened on a local
 * dev server: /health still 2ms, every route needing egress 9~10s+, token
 * verification timing out each time. With the key configured this hop
 * disappears entirely (measured 700ms → 1ms, and no egress dependency).
 *
 * A parse failure doesn't refuse to start; it warns and falls back to
 * fetching remotely: the cost of a misconfigured key is "401 site-wide",
 * versus not configuring it (401 site-wide when the network flakes) — the
 * former is deterministic and recovers only by fixing config. Stay on the
 * path that works and shout about the problem.
 */
const verificationKey = resolveVerificationKey();

/**
 * PEM tolerance: in `.env` it's a single line "wrapped in double quotes with
 * \n escapes" (this repo's loadRootDotenv deliberately doesn't expand
 * escapes), while the Privy console/API gives one string with no line breaks
 * at all. Always split into the base64 body and re-lay it out as standard
 * PEM, so both sources can be pasted directly.
 */
function resolveVerificationKey(): string | undefined {
  const raw = env.PRIVY_VERIFICATION_KEY;
  if (!raw) return undefined;
  const body = raw
    .replace(/\\n/g, '\n')
    .replace(/-----(?:BEGIN|END) PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const pem = `-----BEGIN PUBLIC KEY-----\n${(body.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----\n`;
  try {
    createPublicKey(pem);
    return pem;
  } catch (e) {
    console.error(
      `[auth] ⚠️ PRIVY_VERIFICATION_KEY 解析失败，回落到远端取公钥（该链路一断即全站 401）：${e instanceof Error ? e.message : e}`,
    );
    return undefined;
  }
}

/**
 * Verifies a Privy access token and returns the privyDid. Reused where the
 * Authorization header can't be used (WebSocket first-message auth, see
 * ws/hub.ts). Same basis as requireAuth: with Privy unconfigured, only the
 * explicit dev fallback returns the fixed test identity; otherwise always
 * null (fail-closed).
 */
export async function verifyAccessToken(
  token: string | undefined,
): Promise<string | null> {
  // local mode (#895): no token verification; the same fixed identity as
  // requireAuth. The request-level gate (Host / Origin / forwarding headers)
  // was already passed before the /ws upgrade; see wsUpgradeGuard in
  // ws/hub.ts
  if (localAuthMode) return LOCAL_OWNER_DID;
  if (!env.PRIVY_APP_ID) {
    if (devFallbacksEnabled) return devAuthDid;
    reportAuthFailure('privy_unconfigured', 'websocket');
    return null;
  }
  if (!token) {
    reportAuthFailure('no_token', 'websocket');
    return null;
  }
  try {
    return (await privy.verifyAuthToken(token, verificationKey)).userId;
  } catch {
    reportAuthFailure('invalid_token', 'websocket');
    return null;
  }
}

/**
 * Reporting of auth failures.
 *
 * Previously the three 401 branches **didn't log a single line**; they just
 * returned. The cost: when the Privy hop broke and caused 401 site-wide, the
 * server had no signal at all — the `privy-local-verify-and-401` incident
 * had exactly this shape, and we relied on users saying "logged in but 401
 * everywhere".
 *
 * `reason` separates two cases completely, because what to do about them is
 * opposite:
 * - **Normal fluctuation** of `no_token` / `invalid_token` is token expiry;
 *   the user just logs in again;
 * - the same reason **suddenly spiking across the board** means the
 *   verification chain is broken and someone must look.
 * A single "401 count" can't tell the two apart.
 *
 * ⚠️ Never include any fragment of the token, DID or Authorization header —
 * these leave our process. Only reason, path and source type, enough to
 * answer "is this a systemic failure".
 */
type AuthFailureReason =
  | 'privy_unconfigured'
  | 'no_token'
  | 'invalid_token'
  | 'local_request_rejected'
  | 'api_key_on_privy_route';

export function reportAuthFailure(
  reason: AuthFailureReason,
  source: 'http' | 'websocket',
  path?: string,
): void {
  trackEvent('auth_failed', { reason, source, ...(path ? { path } : {}) });
}

/**
 * `Bearer hk_…` — or an OAuth access / refresh token (`hkoa_` / `hkor_`,
 * #2201), which are just as read-only and must be just as unable to log in —
 * in any letter case (see requireAuth)
 */
const API_KEY_BEARER_RE = new RegExp(
  `^bearer\\s+(${API_KEY_PREFIX}|${OAUTH_ACCESS_TOKEN_PREFIX}|${OAUTH_REFRESH_TOKEN_PREFIX})`,
  'i',
);

/** Verifies the Privy access token (email / Google / X login) */
export const requireAuth = createMiddleware<AuthEnv>(async (c, next) => {
  // A Hoko API Key (#2182) is never a login, in any auth mode: these routes
  // include every write, and the key's whole promise is "read-only". Privy
  // would reject it anyway, but the dev fallback and local mode don't look
  // at the token at all — refusing it by shape here makes the guarantee
  // independent of how this deployment authenticates.
  if (API_KEY_BEARER_RE.test(c.req.header('Authorization') ?? '')) {
    reportAuthFailure('api_key_on_privy_route', 'http', c.req.path);
    return c.json({ error: 'unauthorized' }, 401);
  }
  // AUTH_MODE=local (#895): no credentials; always the local owner. Placed
  // before the Privy branch — env already guarantees PRIVY_APP_ID is empty
  // and the dev fallback is off here, so the two branches below are
  // unreachable anyway.
  // The side-channel signal collection hook isn't called: there's only one
  // owner, no second person to compare against
  if (localAuthMode) {
    const rejected = localRequestRejection((name) => c.req.header(name));
    if (rejected) {
      reportAuthFailure('local_request_rejected', 'http', c.req.path);
      // 403 rather than 401: the frontend treats 401 as "login expired",
      // and there's no login here; the reason is returned as is so the
      // deployer can see why in the browser's network panel
      return c.json({ error: 'forbidden', reason: rejected }, 403);
    }
    c.set('privyDid', LOCAL_OWNER_DID);
    annotateTelemetryContext({ userId: LOCAL_OWNER_DID });
    const gated = await authGateRejection(LOCAL_OWNER_DID);
    if (gated) return c.json(gated.body, gated.status);
    await next();
    return;
  }
  // With Privy unconfigured: only with the dev fallback explicitly enabled
  // (ALLOW_DEV_FALLBACKS=1 + loopback listen) is the fixed test identity
  // used; otherwise fail-closed, rejecting all requests.
  // Note: with PRIVY_APP_ID configured, a token verification failure never
  // falls back to the test identity
  if (!env.PRIVY_APP_ID) {
    if (devFallbacksEnabled) {
      c.set('privyDid', devAuthDid);
      annotateTelemetryContext({ userId: devAuthDid });
      const gated = await authGateRejection(devAuthDid);
      if (gated) return c.json(gated.body, gated.status);
      await next();
      return;
    }
    reportAuthFailure('privy_unconfigured', 'http', c.req.path);
    return c.json({ error: 'unauthorized' }, 401);
  }

  const authorization = c.req.header('Authorization');
  const token = authorization?.replace(/^Bearer /, '');
  if (!token) {
    reportAuthFailure('no_token', 'http', c.req.path);
    return c.json({ error: 'unauthorized' }, 401);
  }

  try {
    const claims = await privy.verifyAuthToken(token, verificationKey);
    c.set('privyDid', claims.userId);
    // Exceptions reported later in this request are attributed to this
    // person (Issue #411); app.onError is outside the context and reads
    // c.var separately
    annotateTelemetryContext({ userId: claims.userId });
  } catch {
    reportAuthFailure('invalid_token', 'http', c.req.path);
    return c.json({ error: 'invalid token' }, 401);
  }
  // Deployment-wide admission (middleware/auth-gate.ts; on the paper api,
  // PAPER_ALLOWED_EMAILS, #2350). After verification — an unknown caller
  // still gets the 401 above, not a 403 that would confirm the deployment
  // gates by person — and before the handler, so a refused caller gets no
  // user row and no wallet. Each branch above runs it too
  const gated = await authGateRejection(c.var.privyDid);
  if (gated) return c.json(gated.body, gated.status);
  await next();
  // Side-channel signal collection (#869, edition hook; no-op in the
  // open-source edition): the hosted edition collects device / network
  // signals once on each person's first authenticated request per day,
  // storing only HMAC hashes. Placed after next(): ensureUser in the route
  // has already created the user row; not awaited — the side feature doesn't
  // slow the request, failures are only reported. The dev fallback identity
  // branch doesn't collect (locally there's no real device or network)
  void collectDailyUserSignals(c, c.var.privyDid);
});

/**
 * Outcome of deleting a Privy user: `deleted` (Privy took it), `gone`
 * (Privy answered 404 — already deleted, e.g. by an earlier attempt whose
 * answer timed out here), `failed` (anything else: network, timeout, 5xx,
 * rate limit, Privy unconfigured). Callers treat the first two alike.
 */
export type PrivyUserDeletion = 'deleted' | 'gone' | 'failed';

/**
 * Upper bound for one deleteUser call. The SDK's own request timeout is
 * 10s; this one doesn't depend on it and keeps the deletion response (which
 * has already spent up to 8s reconciling) from hanging on Privy.
 */
export const PRIVY_DELETE_TIMEOUT_MS = 8_000;

/**
 * Deletes the Privy user behind this DID (#2399: account deletion takes the
 * login email out of Privy too). Never throws, never retries — the callers
 * decide when a later attempt is worth it (lib/privy-user-deletion.ts).
 *
 * Deleting a Privy user doesn't revoke access tokens it already issued (up
 * to about an hour), which is why the local tombstone and 401
 * `account_deleted` stay. If the Privy embedded wallet ever becomes an
 * account (Hyperliquid master account), deleting the Privy user destroys
 * that wallet: the account deletion must stop before getting here.
 */
export function deletePrivyUser(privyDid: string): Promise<PrivyUserDeletion> {
  if (!env.PRIVY_APP_ID) return Promise.resolve('failed');
  return deletePrivyUserVia(privy, privyDid);
}

/** deletePrivyUser over a given client (the tests pass a fake one) */
export async function deletePrivyUserVia(
  client: Pick<PrivyClient, 'deleteUser'>,
  privyDid: string,
  timeoutMs = PRIVY_DELETE_TIMEOUT_MS,
): Promise<PrivyUserDeletion> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.deleteUser(privyDid),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return 'deleted';
  } catch (e) {
    // The SDK's PrivyApiError carries the HTTP status (it isn't exported,
    // so read it by shape)
    const status = (e as { status?: unknown } | null)?.status;
    if (status === 404) return 'gone';
    // Never the DID: console output is forwarded to error reporting
    console.error(
      `[auth] 删除 Privy 用户失败：${typeof status === 'number' ? `HTTP ${status} ` : ''}${e instanceof Error ? e.message : e}`,
    );
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gets the email(s) for this DID from Privy (possibly two: one from email
 * login, one from Google login); returns null when unavailable —
 * **"couldn't look it up" and "looked it up and not on the list" must be
 * distinguishable**, so the caller can fail-closed and not treat a Privy
 * hiccup as anything other than "this person lacks permission".
 *
 * The access token's claims carry only the DID, so emails come from Privy.
 * users.email is a copy written once at signup (lib/users.ts) for display
 * joins; it can be stale or empty, so access policy keeps asking Privy.
 *
 * ⚠️ Privy explicitly marks `getUserById` as strictly rate limited; it must
 * never be on a per-request path. Callers today: the email allowlists
 * (lib/email-allowlist.ts: 5-minute per-DID cache, no lookup while the list
 * is empty) behind the demo allowlist (lib/simulated-access.ts) and the
 * hosted Markets page gate (cloud/lib/markets-access.ts, asked by the live
 * terminal's wide-screen top bar on page load), and ensureUser's create
 * branch (once per person); think through call frequency before adding a
 * caller.
 */
export async function fetchPrivyEmails(
  privyDid: string,
): Promise<string[] | null> {
  if (!env.PRIVY_APP_ID) return null;
  try {
    const user = await privy.getUserById(privyDid);
    return [user.email?.address, user.google?.email].filter(
      (e): e is string => typeof e === 'string' && e.trim() !== '',
    );
  } catch (e) {
    console.error(
      `[auth] 取 Privy 用户邮箱失败：${e instanceof Error ? e.message : e}`,
    );
    return null;
  }
}
