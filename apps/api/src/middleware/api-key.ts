import type { ApiKeyScope } from '@hoko/schemas';
import { trackEvent } from '@hoko/telemetry';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { authenticateApiKey, touchApiKeyLastUsed } from '../lib/api-keys';
import { apiKeyRateLimit } from './rate-limit';
import { annotateTelemetryContext } from './trace';

/**
 * What `requireApiKey` puts on the context.
 *
 * Deliberately **no `privyDid`**: every existing route resolves its user from
 * `privyDid` (via `requireAuth`), so a request that only passed this
 * middleware can't reach any of them — "read-only" holds by construction,
 * not by auditing each route (Discussion #2180). `/agent/v1/*` handlers take
 * the platform user id directly from `userId`.
 */
export type ApiKeyEnv = {
  Variables: {
    /** hoko.users.id of the key's owner (not a Privy DID) */
    userId: string;
    /** hoko.api_keys.id; the rate-limit bucket and telemetry subject */
    apiKeyId: string;
    /** The key's scopes as stored (always includes `read`) */
    scopes: readonly ApiKeyScope[];
    /**
     * The owner's Privy DID **for error reports only** (`app.onError` files
     * 5xx under it, same identity as the web's requests; #2183). Named apart
     * from `privyDid` on purpose: nothing may resolve a user from it
     */
    telemetryUserId: string;
  };
};

/**
 * 60 requests / min / key, across all `/agent/v1` routes and `/mcp` (one
 * series, see agentCredentialRateLimit)
 */
const perKeyLimit = apiKeyRateLimit();

/** `Authorization: Bearer <key>`; undefined when absent or another scheme */
export function bearerToken(c: Context): string | undefined {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('Authorization') ?? '');
  return m?.[1];
}

/**
 * Authenticates a Hoko API Key (`Authorization: Bearer hk_…`) and requires
 * `scope` of it:
 * - missing / malformed / unknown → 401 `invalid_api_key`
 * - revoked → 401 `api_key_revoked`; expired → 401 `api_key_expired`
 * - lacking `scope` → 403 `insufficient_scope`
 * - over 60 / min for this key → 429 `rate_limited` (with Retry-After)
 *
 * Safe to stack (a router-wide `requireApiKey('read')` plus a route's
 * `requireApiKey('read:notes')`): once a request is authenticated, later
 * instances only check their scope — no second lookup, and the request is
 * counted against the key's quota once.
 *
 * Privy tokens are not accepted here, and `requireAuth` refuses `hk_` keys:
 * the two route trees never share a credential.
 */
export function requireApiKey(scope: ApiKeyScope) {
  return createMiddleware<ApiKeyEnv>(async (c, next) => {
    if (c.var.apiKeyId === undefined) {
      const r = await authenticateApiKey(bearerToken(c));
      if (!r.ok) {
        // Only the reason and route — never any fragment of the key (see
        // reportAuthFailure in ./auth for the same rule)
        trackEvent('api_key_auth_failed', {
          reason: r.error,
          path: c.req.routePath || c.req.path,
        });
        return c.json({ error: r.error }, 401);
      }
      c.set('userId', r.userId);
      c.set('apiKeyId', r.apiKeyId);
      c.set('scopes', r.scopes);
      // Reports from this request (console-hooked errors via the trace
      // context, 5xx via app.onError) name the key's owner — never the key
      c.set('telemetryUserId', r.ownerDid);
      annotateTelemetryContext({ userId: r.ownerDid });
      // Not awaited: bookkeeping must not slow or fail the read
      void touchApiKeyLastUsed(r.apiKeyId);
      // The quota counts before the scope check: a key hammering an
      // endpoint it can't read is still hammering us
      let denied: Response | undefined;
      const limited = await perKeyLimit(c, async () => {
        if (!r.scopes.includes(scope)) {
          denied = scopeDenied(c, scope);
          return;
        }
        await next();
      });
      return denied ?? limited;
    }
    if (!c.var.scopes.includes(scope)) return scopeDenied(c, scope);
    await next();
  });
}

function scopeDenied(c: Context<ApiKeyEnv>, scope: ApiKeyScope) {
  return c.json({ error: 'insufficient_scope' as const, required: scope }, 403);
}
