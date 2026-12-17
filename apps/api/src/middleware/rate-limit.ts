import { trackEvent } from '@hoko/telemetry';
import type { Context, Env } from 'hono';
import { createMiddleware } from 'hono/factory';
import { matchedRoutes } from 'hono/route';
import { clientIp } from '../lib/client-ip';
import { redis } from '../lib/redis';
import type { ApiKeyEnv } from './api-key';
import { type AuthEnv, devAuthDid } from './auth';

/**
 * Redis atomic implementation of sliding-window rate limiting (audit M-3):
 * with counts in Redis, multiple instances share one quota, so scaling out no
 * longer dilutes the limit on credential-verification oracles like
 * `/exchange-accounts/check`.
 * Returns -1 = allow; >= 0 = reject, the value being ms until the earliest
 * hit slides out of the window (basis for Retry-After).
 *
 * Split in two so the over-limit test exists once: `hokoRateLimit` checks
 * and, when allowed, records the hit; `hokoRateLimitPeek` only checks — for
 * a limit that counts some requests but refuses all of them (the agent
 * credential failure bucket, `agentAuthFailureLimit`).
 */
const WINDOW_FULL_LUA = `
local cutoff = tonumber(ARGV[1]) - tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, cutoff)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if oldest[2] then
    return math.max(1, math.ceil(tonumber(oldest[2]) - cutoff))
  end
  return tonumber(ARGV[2])
end
`;
const SLIDING_WINDOW_LUA = `${WINDOW_FULL_LUA}
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return -1
`;
const PEEK_LUA = `${WINDOW_FULL_LUA}
return -1
`;

redis.defineCommand('hokoRateLimit', {
  numberOfKeys: 1,
  lua: SLIDING_WINDOW_LUA,
});
redis.defineCommand('hokoRateLimitPeek', {
  numberOfKeys: 1,
  lua: PEEK_LUA,
});

const redisLimiter = redis as typeof redis & {
  hokoRateLimit(
    key: string,
    nowMs: number,
    windowMs: number,
    max: number,
    member: string,
  ): Promise<number>;
  hokoRateLimitPeek(
    key: string,
    nowMs: number,
    windowMs: number,
    max: number,
  ): Promise<number>;
};

// ZSET member dedupe suffix: concurrent hits in the same millisecond must not
// overwrite each other; the prefix distinguishes instances to avoid
// cross-process collisions
const memberPrefix = Math.random().toString(36).slice(2, 10);
let memberSeq = 0;

/**
 * Redis-side counting. Returns null = Redis unavailable (not connected /
 * command failed), and the caller falls back to in-memory counting — rate
 * limiting is an abuse guardrail, and a Redis failure mustn't reject every
 * request along with it.
 * With lazyConnect the connection is made on the first call; requests before
 * it connects use the in-memory fallback.
 * `record: false` = only ask whether the window is full (counts nothing).
 */
async function redisCheck(
  key: string,
  now: number,
  windowMs: number,
  max: number,
  record: boolean,
): Promise<number | null> {
  if (redis.status === 'wait' || redis.status === 'end') {
    void redis.connect().catch(() => {});
    return null;
  }
  if (redis.status !== 'ready') return null;
  try {
    if (!record) {
      return await redisLimiter.hokoRateLimitPeek(
        `rl:${key}`,
        now,
        windowMs,
        max,
      );
    }
    return await redisLimiter.hokoRateLimit(
      `rl:${key}`,
      now,
      windowMs,
      max,
      `${memberPrefix}:${memberSeq++}`,
    );
  } catch {
    return null;
  }
}

/**
 * One sliding window: Redis when ready, else this instance's own memory.
 * Returns -1 = under the limit (and, with `record`, the hit counted); >= 0 =
 * full, ms until a slot frees. A window full in Redis is never re-checked in
 * memory, and vice versa — the fallback is per call, not sticky.
 */
export function windowCounter(windowMs: number, max: number) {
  const hits = new Map<string, number[]>();
  return async (key: string, record: boolean): Promise<number> => {
    const now = Date.now();
    const viaRedis = await redisCheck(key, now, windowMs, max, record);
    if (viaRedis !== null) return viaRedis;

    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return (recent[0] ?? now) + windowMs - now;
    if (!record) return -1;
    recent.push(now);
    hits.set(key, recent);
    // Prevent keys accumulating without bound (different IP/path
    // combinations): clean up out-of-window entries past the threshold
    if (hits.size > 10_000) {
      for (const [k, v] of hits) {
        if (v.every((t) => now - t >= windowMs)) hits.delete(k);
      }
    }
    return -1;
  };
}

function tooManyRequests(c: Context, retryMs: number, scope: RateLimitScope) {
  c.header('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
  // Rate-limit hits used to leave no trace: who's being limited, on which
  // endpoint, attack or legitimate user caught by mistake — none of it was
  // visible. Deliberately **no IP or identity** — that's data leaving our
  // process; only "which limiter" and "bucketed by what", enough to answer
  // those three questions
  trackEvent('rate_limit_hit', {
    scope,
    // The template, as the bucket counts it (`c.req.routePath` here is the
    // middleware's own pattern, `*` under `router.use('*', …)`)
    path: rateLimitRoute(c),
    method: c.req.method,
    retry_after_ms: retryMs,
  });
  return c.json({ error: 'rate_limited' as const }, 429);
}

/**
 * The route a request is counted under: the **template** of the handler it
 * matched (`/positions/trigger-orders/:id/cancel`), not the path it carried
 * (#1550). Keyed by the path, every resource id got its own bucket — "30 /
 * min / user" was 30 per leg, a user with N legs had N × the quota, and the
 * amends / re-attaches that reach the exchange multiplied the same way onto
 * one API Key's exchange limit.
 *
 * Not `c.req.routePath`: inside a middleware that is the middleware's own
 * pattern (`*` for `router.use('*', …)`, which would fold a whole router into
 * one bucket). The handler is the last matched route with a method of its
 * own (middlewares match as `ALL`); with none (a 404), the path.
 */
export function rateLimitRoute(c: Context): string {
  const routes = matchedRoutes(c);
  for (let i = routes.length - 1; i >= 0; i--) {
    const r = routes[i];
    if (r && r.method !== 'ALL') return r.path;
  }
  return c.req.path;
}

/**
 * Sliding-window rate limit (counted per limiter × subject × method × route
 * template, or a named `bucket` shared by several routes).
 * With Redis ready, uses Lua atomic counting (quota shared across
 * instances); otherwise falls back to the in-process memory implementation
 * (single-instance basis).
 *
 * Including the limiter's own quota (`windowMs/max/methods`) in the bucket
 * key is required, not redundant: several limiters stack on the same path
 * (e.g. `/notifications/test` passes both the route-level write quota of
 * 60/min and its own 5/min); bucketed only by subject×method×path they'd
 * share one ZSET — each request recorded once by each middleware, leaving
 * the tightest tier only half its quota (5/min becomes 2/min), and the
 * looser tier filling the tighter one up early.
 */
/**
 * Limiter identity: reporting carries only this, **no IP, no DID** — that's
 * data leaving our process, and "who's being limited, on which endpoint,
 * attack or legitimate user caught by mistake" is answerable from scope +
 * path.
 */
type RateLimitScope =
  | 'authenticated'
  | 'public_ip'
  | 'internal_jobs'
  | 'api_key'
  | 'agent_oauth'
  | 'agent_auth_failure_ip';

function slidingWindow<E extends Env>(
  opts: {
    windowMs: number;
    max: number;
    methods: string[];
    /**
     * Count several routes as one (e.g. a route and the legacy alias of the
     * same operation): replaces the route template in the key. Prefixed so
     * it can never equal a template
     */
    bucket?: string;
    /**
     * Count every listed method in one series instead of one per method:
     * for a quota that is "requests by this credential", whatever the verb
     * (the agent credentials, whose REST reads are GETs and whose MCP calls
     * are POSTs, #2200)
     */
    anyMethod?: boolean;
  },
  who: (c: Context<E>) => string,
  scope: RateLimitScope,
) {
  const check = windowCounter(opts.windowMs, opts.max);
  // Use the quota itself rather than a random id: still points to the same
  // bucket across instances/restarts (the premise of the Redis-shared quota)
  const bucket = `${opts.windowMs}/${opts.max}/${opts.methods.join(',')}`;
  return createMiddleware<E>(async (c, next) => {
    if (!opts.methods.includes(c.req.method)) return next();

    const route = opts.bucket ? `bucket:${opts.bucket}` : rateLimitRoute(c);
    const method = opts.anyMethod ? '*' : c.req.method;
    const key = `${bucket}:${who(c)}:${method}:${route}`;
    const retryMs = await check(key, true);
    if (retryMs >= 0) return tooManyRequests(c, retryMs, scope);
    return next();
  });
}

/**
 * Rate limit for authenticated routes (counted per user).
 * Prevents using the credential check/bind endpoints as a bulk verification
 * oracle for stolen Keys.
 */
export function rateLimit(opts: {
  windowMs: number;
  max: number;
  methods: string[];
  bucket?: string;
}) {
  return slidingWindow<AuthEnv>(
    opts,
    (c) => {
      const did = c.get('privyDid');
      // When did is missing or is the dev bypass's shared test identity, mix
      // in the client IP for bucketing: never trust forgeable XFF as a
      // fallback, and avoid one person triggering the limit and 429ing
      // everyone in dev (audit M-3)
      if (!did || did === devAuthDid) return `${did ?? 'anon'}:${clientIp(c)}`;
      return did;
    },
    'authenticated',
  );
}

/**
 * Per-IP rate limit for public market-data endpoints (audit M-2): these
 * endpoints are unauthenticated and share the same public client and cache
 * with order/close pricing — an anonymous script pushing the server's egress
 * IP into the exchange's rate limit would take down trade execution pricing
 * for all users.
 */
export function publicRateLimit(opts: { windowMs: number; max: number }) {
  return slidingWindow({ ...opts, methods: ['GET'] }, clientIp, 'public_ip');
}

/**
 * Per-IP limit in front of the API Key check on the `/agent/v1` routes
 * (#2183). The per-key quota only counts requests whose key resolved, so a
 * caller cycling well-formed made-up keys costs one indexed lookup each and
 * is never limited — this bounds that. One series across the routes
 * (`bucket` + `anyMethod`), like the per-key one, and looser than it: an
 * office NAT or one machine running two assistants (two keys) must fit
 * under it. 180 / min: generous for a person's assistants, tight for a
 * key-guessing script.
 *
 * Counted on every request, authenticated or not, and that's acceptable
 * here only because of who calls `/agent/v1`: the user's own tools (the
 * agent-kit CLI / stdio MCP server, scripts) from the user's own address.
 * `/mcp` is also called by hosted connectors from a few shared egress
 * addresses on behalf of all their users, so it counts failures only
 * (`agentAuthFailureLimit`); if `/agent/v1` ever gets a hosted caller, it
 * needs the same change.
 */
export function agentIpRateLimit() {
  return slidingWindow(
    {
      windowMs: 60_000,
      max: 180,
      methods: ['GET', 'HEAD'],
      bucket: 'agent-ip',
      anyMethod: true,
    },
    clientIp,
    'public_ip',
  );
}

/**
 * Failed credential checks per IP on `/mcp` (#2187 review): 180 / min.
 * Exported for the tests, which must not hard-code it.
 */
export const AGENT_AUTH_FAILURE_QUOTA = { windowMs: 60_000, max: 180 };

/**
 * The per-IP bound on `/mcp`'s credential guessing, counting **failures
 * only**.
 *
 * Why not a plain per-IP limit before the token check (as `/agent/v1`
 * has): claude.ai and ChatGPT call from a handful of egress addresses on
 * behalf of every one of their users, and a 2025-era session spends 3–4
 * POSTs (initialize, initialized, tools/list) before its first tool call. A
 * per-IP count of all requests is then one quota shared by every Hoko user
 * of that connector — once it's spent, everyone on it gets 429, whoever is
 * guessing. Authenticated requests are already bounded per credential (60 /
 * min per key or grant, shared with `/agent/v1`); the IP only matters for
 * requests no credential answers for.
 *
 * So two calls around the lookup:
 * - `refuse(c)` **before** verifying: 429 when this IP's failure window is
 *   full, counting nothing — a guesser past the limit gets no lookup at all.
 *   It refuses everyone on that IP (we can't tell before the lookup who'd
 *   pass); a hosted connector's address only gets there with 180 failing
 *   tokens a minute from it.
 * - `record(c)` **after** a failed verification (unknown, malformed,
 *   expired, revoked or wrong-audience token). The request itself still
 *   gets its 401: the client needs the reason to refresh or re-authorize.
 *
 * A request with no token at all is not counted: it costs no lookup, and
 * it's the first step of discovery every connector takes per connection
 * (RFC 9728) — counting it would bring back the shared-egress problem.
 *
 * Its own key (`…/agent-auth-fail:<ip>`), apart from `/agent/v1`'s
 * `agent-ip` series: a user's local tools failing must not lock out a
 * connector on the same NAT, and vice versa, beyond what each one spends.
 */
export function agentAuthFailureLimit() {
  const { windowMs, max } = AGENT_AUTH_FAILURE_QUOTA;
  const check = windowCounter(windowMs, max);
  const key = (c: Context) =>
    `${windowMs}/${max}/agent-auth-fail:${clientIp(c)}`;
  return {
    async refuse(c: Context): Promise<Response | undefined> {
      const retryMs = await check(key(c), false);
      return retryMs >= 0
        ? tooManyRequests(c, retryMs, 'agent_auth_failure_ip')
        : undefined;
    },
    async record(c: Context): Promise<void> {
      await check(key(c), true);
    },
  };
}

/**
 * Per-IP limit for the OAuth protocol endpoints (#2201): authorize, token,
 * register and revoke are reached before anyone is logged in, so the IP is
 * the only thing to count by. Each endpoint keeps its own bucket (counted by
 * route template, like `publicRateLimit`): a client legitimately refreshing
 * must not be starved by its own registrations.
 */
export function oauthIpRateLimit(opts: {
  windowMs: number;
  max: number;
  methods: string[];
}) {
  return slidingWindow(opts, clientIp, 'public_ip');
}

/**
 * Rate limit for internal endpoints (called by the scheduled trigger side,
 * #242): there's only one caller, so one bucket overall, not per IP (the
 * trigger side's egress IP isn't fixed). The normal cadence is once a day /
 * week plus retries, so the quota is very tight — should the signing secret
 * leak, this layer keeps "repeated triggering" negligible.
 * The bucket key `jobs` and scope name `internal_jobs` are names already in
 * Redis and in reports; don't change them.
 */
export function jobsRateLimit(opts: { windowMs: number; max: number }) {
  return slidingWindow(
    { ...opts, methods: ['POST'] },
    () => 'jobs',
    'internal_jobs',
  );
}

/**
 * The quota of one agent credential (#2182, #2200): 60 requests / min, one
 * series across every `/agent/v1` route **and** `/mcp` (`bucket` + `anyMethod`
 * — the REST reads are GETs, the MCP calls POSTs; counted per verb, a key
 * would get the quota twice). Counted per credential, not per user, so one
 * runaway agent can't starve the user's other keys / connections.
 */
const AGENT_CREDENTIAL_QUOTA = {
  windowMs: 60_000,
  max: 60,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  bucket: 'agent',
  anyMethod: true,
};

/**
 * The agent-credential quota, keyed by `subject` (`apikey:<id>` /
 * `oauth:<grant>`, see `agentCredentialSubject`). Mounted after the
 * credential is resolved, never on its own.
 */
export function agentCredentialRateLimit<E extends Env>(
  subject: (c: Context<E>) => string,
  scope: 'api_key' | 'agent_oauth' = 'api_key',
) {
  return slidingWindow<E>(AGENT_CREDENTIAL_QUOTA, subject, scope);
}

/**
 * The rate-limit subject of an agent credential. A Hoko API Key and an OAuth
 * grant are separate quotas even for one user (same reason as per key); an
 * OAuth grant is the connection, so its refreshed access tokens share one
 */
export function agentCredentialSubject(p: {
  kind: 'api_key' | 'oauth';
  apiKeyId?: string;
  grantId?: string;
}): string {
  if (p.kind === 'api_key' && p.apiKeyId) return `apikey:${p.apiKeyId}`;
  if (p.kind === 'oauth' && p.grantId) return `oauth:${p.grantId}`;
  // A principal without its id is a verifier bug; one shared bucket for
  // all of them fails toward too strict, never toward unlimited
  return `${p.kind}:unidentified`;
}

/** Per-Hoko-API-Key quota on `/agent/v1`, mounted by `requireApiKey` */
export function apiKeyRateLimit() {
  return agentCredentialRateLimit<ApiKeyEnv>((c) =>
    agentCredentialSubject({ kind: 'api_key', apiKeyId: c.get('apiKeyId') }),
  );
}
