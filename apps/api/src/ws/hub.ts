import { schema } from '@hoko/db';
import { accountEventsChannel } from '@hoko/schemas';
import type { ServerWebSocket } from 'bun';
import { and, eq, ne } from 'drizzle-orm';
import type { Context } from 'hono';
import { createBunWebSocket } from 'hono/bun';
import { createMiddleware } from 'hono/factory';
import type { WSContext, WSEvents, WSMessageReceive } from 'hono/ws';
import { z } from 'zod';
import { allowedBrowserOrigins } from '../lib/browser-origins';
import { clientIp } from '../lib/client-ip';
import { db } from '../lib/db';
import { devFallbacksEnabled, env, localAuthMode } from '../lib/env';
import { LOCAL_OWNER_DID, localRequestRejection } from '../lib/local-auth';
import {
  closeRedisConnection,
  createSubscriber,
  redis,
  subscribeWithRetry,
} from '../lib/redis';
import {
  devAuthDid,
  reportAuthFailure,
  verifyAccessToken,
} from '../middleware/auth';
import { authGateRejection } from '../middleware/auth-gate';
import { publicRateLimit } from '../middleware/rate-limit';
import { UserChannelQuota } from './md-quota';

/**
 * Real-time push to the frontend: engine receives exchange market data and
 * fans it out via Redis pub/sub; this subscribes and forwards it to browsers
 * (Bun native WebSocket, no third-party push service).
 *
 * Channel conventions (kept in sync with engine):
 *   md:ticker:{exchange}:{env}:{symbol}
 *   md:option:{exchange}:{env}:{underlying}:{expiryTs}
 *   md:book:{exchange}:{env}:{symbol}
 *   md:candle:{exchange}:{env}:{symbol}:{interval}   (#601)
 *   acct:{userId}:orders | acct:{userId}:positions | acct:{userId}:positions:{accountId}
 *   acct:{userId}:events   (#2060: data-carrying account events, see @hoko/schemas account-events)
 * env ∈ live|demo: demo and live are two separate matching books, so channels
 * are split by environment (the frontend builds them from the bound account).
 *
 * Demand registration (retiring public REST polling): an md:* subscription
 * lands as `md:demand:{channel without the md: prefix}` (EX 30s + periodic
 * renewal), and engine starts/stops upstream subscriptions from the demand
 * keys. Unsubscribing doesn't delete the key — it's left to expire via TTL,
 * so page-switch jitter doesn't flap upstream subscriptions.
 *
 * Security model (audit M-1):
 * - Before upgrade (wsUpgradeGuard): Origin allowlist (CORS_ORIGINS plus the
 *   native app shells', lib/browser-origins.ts)
 *   + global connection cap + per-IP connection quota and handshake rate
 *   limit (audit L-6, see below);
 * - After upgrade: the first message {"op":"auth","token":"<privy access
 *   token>"} authenticates. Not via query param — the token would end up in
 *   access logs with the URL; unauthenticated past the timeout → disconnect.
 *   The dev fallback uses the same criterion as HTTP requireAuth
 *   (devFallbacksEnabled) and grants the fixed test identity directly;
 *   AUTH_MODE=local (#895) likewise grants the local owner identity
 *   directly, after first passing the same request-level gate as HTTP
 *   before upgrade (lib/local-auth's localRequestRejection);
 * - Subscriptions: only known channel formats are allowed; acct:* only for
 *   the user's own userId; per-connection subscription count is capped, and
 *   md:* has an additional per-user cap deduplicated across connections
 *   (#631, see ws/md-quota.ts).
 */
const { exchangeAccounts, users } = schema;

export const { upgradeWebSocket, websocket } =
  createBunWebSocket<ServerWebSocket>();

const AUTH_TIMEOUT_MS = 10_000;

type Conn = {
  /** privyDid once authenticated; null = awaiting the first auth message */
  userId: string | null;
  channels: Set<string>;
  ws: WSContext<ServerWebSocket>;
  /**
   * Client IP of the upgrade request (audit L-6): used to return the quota on
   * disconnect
   */
  ip: string;
  /**
   * Which quota bucket is currently held. Handed off from ip to user on
   * successful auth (see handoffToUser); onClose returns based on it —
   * inferring from whether userId is set would return to the wrong bucket on
   * a "disconnect mid-auth".
   */
  quota: 'ip' | 'user';
};

/**
 * Registry of live connections: the basis for the connection cap, and for
 * forwarding in the future Redis fanout
 */
const connections = new Set<Conn>();

/**
 * Quota counters (audit L-6): keys are deleted on reaching zero so the Map
 * doesn't grow unboundedly over a long run.
 *
 * Two-stage (a connection holds only one of the buckets):
 * - `connectionsByIp` counts only **unauthenticated** connections. It guards
 *   against anonymous clients grabbing slots on connect and filling
 *   WS_MAX_CONNECTIONS so everyone gets 503; unauthenticated connections live
 *   at most AUTH_TIMEOUT_MS, so this bucket is inherently short-lived.
 * - `connectionsByUser` holds **authenticated** connections; that's the
 *   real quota basis for "how many tabs one user can open". The connections
 *   themselves rather than a number, so that telling a user's windows how
 *   many there are doesn't walk everyone else's.
 *
 * Why not purely per IP: everyone behind the same NAT / office egress (beta
 * testers, company networks, mobile CGNAT) shares one IP, and a per-IP cap
 * makes logged-in users evict each other — one person opening a few tabs
 * could push colleagues offline. Once identity is known, account by
 * identity.
 */
const connectionsByIp = new Map<string, number>();
const connectionsByUser = new Map<string, Set<Conn>>();

function acquire(bucket: Map<string, number>, key: string): void {
  bucket.set(key, (bucket.get(key) ?? 0) + 1);
}

function release(bucket: Map<string, number>, key: string): void {
  const left = (bucket.get(key) ?? 1) - 1;
  if (left > 0) bucket.set(key, left);
  else bucket.delete(key);
}

/**
 * Tells each of a user's connections how many there are, on every change
 * (#2497): the web shows "5 / 8" — every window, browser and device counts,
 * which no window can see for itself. Older web versions ignore the op.
 * A new connection gets it before its `auth` ok: clients must take the two
 * in either order
 */
function announceConnections(userId: string): void {
  const mine = connectionsByUser.get(userId);
  if (!mine) return;
  const frame = JSON.stringify({
    op: 'connections',
    count: mine.size,
    max: env.WS_MAX_CONNECTIONS_PER_USER,
  });
  for (const c of mine) c.ws.send(frame);
}

// The same list as the REST CORS allowlist, native app shells included
// (lib/browser-origins.ts): the iOS app's bundled page opens this socket
// from capacitor://localhost
const allowedOrigins = new Set(allowedBrowserOrigins());

/**
 * /ws handshake rate limit (audit L-6): reuses the public endpoints' per-IP
 * sliding-window limiter (applies to GET; the handshake itself is a GET).
 * Stops "connect, drop, reconnect" loops from spinning the connection quota
 * checks.
 */
export const wsHandshakeRateLimit = publicRateLimit({
  windowMs: 60_000,
  max: 60,
});

/**
 * Pre-upgrade guard: Origin allowlist + global connection cap + per-IP
 * **unauthenticated** connection quota (if it fails, no protocol upgrade
 * happens at all).
 *
 * At upgrade time identity isn't known yet (the token comes in the first
 * message after upgrade, not a query param — that would write the token into
 * access logs), so only IP can be judged here. The real per-user quota takes
 * effect after successful auth; see handoffToUser.
 */
export const wsUpgradeGuard = createMiddleware(async (c, next) => {
  // Browsers always send Origin; anything outside the allowlist is rejected
  // (prevents cross-site WebSocket hijacking); non-browser clients may omit
  // Origin and are let through to token auth after upgrade
  const origin = c.req.header('origin');
  if (origin && !allowedOrigins.has(origin)) {
    return c.json({ error: 'origin not allowed' }, 403);
  }
  // In local mode the connection is the owner right after upgrade with no
  // first message, so the same gate as HTTP requireAuth must be passed
  // before upgrade: the Origin allowlist above only covers browsers, and it
  // lets clients without Origin through
  if (localAuthMode) {
    const rejected = localRequestRejection((name) => c.req.header(name));
    if (rejected) {
      reportAuthFailure('local_request_rejected', 'websocket');
      return c.json({ error: 'forbidden', reason: rejected }, 403);
    }
  }
  if (connections.size >= env.WS_MAX_CONNECTIONS) {
    return c.json({ error: 'too many connections' }, 503);
  }
  // Audit L-6: with only a global cap, a single raw WS client filling
  // WS_MAX_CONNECTIONS could 503 everyone; add a per-IP quota, taking the IP
  // the same way as the rate limiter (forgeable XFF not trusted).
  // Counts only unauthenticated connections, so logged-in users behind the
  // same egress don't evict each other.
  if (
    (connectionsByIp.get(clientIp(c)) ?? 0) >= env.WS_MAX_CONNECTIONS_PER_IP
  ) {
    return c.json({ error: 'too many unauthenticated connections' }, 429);
  }
  await next();
});

const clientMessage = z.discriminatedUnion('op', [
  z.object({ op: z.literal('auth'), token: z.string().min(1).max(8192) }),
  z.object({ op: z.literal('subscribe'), channel: z.string().min(1).max(256) }),
  z.object({
    op: z.literal('unsubscribe'),
    channel: z.string().min(1).max(256),
  }),
]);

/**
 * Market-data channel allowlist. Anonymously reachable (subscriptions turn
 * into engine upstream subscriptions), so each segment is strictly
 * constrained, and intervals allow only the 6 literals of candleInterval in
 * schemas — loosening it to any string would let anyone stuff arbitrarily
 * many upstream subscriptions into engine. Pairs with parseDemand in engine's
 * publisher.
 * The candle arm's symbol segment follows perpSymbol's shape
 * (coin-quote-PERP) rather than a generic charset: a string like `-PERP`
 * passes a generic charset, only for engine to find it can't build upstream
 * params (#615); the ticker/book arms must also accept spot and options,
 * with varied shapes, so they rely on engine-side validation.
 */
export const MD_CHANNEL_RE =
  /^md:(?:(?:ticker|book):[a-z0-9]{1,16}:(?:live|demo):[A-Za-z0-9._-]{1,64}|option:[a-z0-9]{1,16}:(?:live|demo):[A-Za-z0-9._-]{1,32}:\d{1,16}|candle:[a-z0-9]{1,16}:(?:live|demo):[A-Z0-9]{1,16}-[A-Z]{1,8}-PERP:(?:1m|5m|15m|1H|4H|1D))$/;

// ---- Market-data demand registration: aggregated md:* subscription counts
// → md:demand:* TTL keys (scanned and consumed by engine) ----

const DEMAND_TTL_S = 30;
const DEMAND_REFRESH_MS = 10_000;

/**
 * Per-user md:* channel quota across connections (#631): per-connection cap ×
 * connections per user = 256, above engine's 200-feed dynamic budget for one
 * live exchange — a single person could crowd out others' new-contract
 * pushes.
 */
const mdQuota = new UserChannelQuota(env.WS_MAX_MD_CHANNELS_PER_USER);

/**
 * Aggregated subscription counts per md:* channel across connections
 * (channels with count > 0 keep renewing their demand keys)
 */
const demandCounts = new Map<string, number>();

function demandKey(channel: string): string {
  return `md:demand:${channel.slice('md:'.length)}`;
}

/**
 * The demand key's value = the deduplicated number of users on this instance
 * subscribed to the channel (#644); engine sorts by it when the budget is
 * full: channels farmed by multiple accounts have 1 person each and rank
 * behind genuinely popular contracts. Write at least 1 — the key's existence
 * is itself the demand, and 0 would be treated as a dirty value and handled
 * as 1 by engine; writing 1 saves both sides guessing.
 *
 * Compatibility: old engine reads only key names, not values; new engine
 * treats the old value '1' as weight 1; no deploy order between api and
 * engine.
 *
 * ⚠️ Single-instance assumption: with multiple api instances writing the same
 * key, the last write wins, so the count can only be low (one instance's
 * number), never high. Same pending item as connectionsByUser; with multiple
 * instances, switch to per-instance keys or Redis-side summation.
 */
function demandWeight(channel: string): string {
  return String(Math.max(1, mdQuota.watchers(channel)));
}

/**
 * Redis being unavailable is a degradable fault: a failed demand
 * registration just means no fanout, with frontend REST polling as fallback
 */
function addDemand(channel: string): void {
  if (!channel.startsWith('md:')) return;
  demandCounts.set(channel, (demandCounts.get(channel) ?? 0) + 1);
  redis
    .set(demandKey(channel), demandWeight(channel), 'EX', DEMAND_TTL_S)
    .catch(() => {});
}

/**
 * Unsubscribe only decrements the count; the key is left to TTL expiry
 * (page-switch jitter doesn't interrupt upstream subscriptions)
 */
function removeDemand(channel: string): void {
  const count = demandCounts.get(channel);
  if (count === undefined) return;
  if (count <= 1) demandCounts.delete(channel);
  else demandCounts.set(channel, count - 1);
}

/** Demand renewal timer handle: stopped on shutdown (see stopRedisFanout) */
let demandTimer: ReturnType<typeof setInterval> | undefined;

function startDemandRefresher(): void {
  demandTimer = setInterval(() => {
    if (
      demandCounts.size === 0 &&
      acctDemandCounts.size === 0 &&
      acctAccountDemandCounts.size === 0
    )
      return;
    const pipeline = redis.pipeline();
    for (const channel of demandCounts.keys()) {
      pipeline.set(
        demandKey(channel),
        demandWeight(channel),
        'EX',
        DEMAND_TTL_S,
      );
    }
    for (const userId of acctDemandCounts.keys()) {
      pipeline.set(`${ACCT_DEMAND_PREFIX}${userId}`, '1', 'EX', DEMAND_TTL_S);
    }
    for (const accountId of acctAccountDemandCounts.keys()) {
      pipeline.set(
        `${ACCT_ACCOUNT_DEMAND_PREFIX}${accountId}`,
        '1',
        'EX',
        DEMAND_TTL_S,
      );
    }
    pipeline.exec().catch(() => {});
  }, DEMAND_REFRESH_MS);
}

// ---- Account stream demand registration: acct:{userId}:positions
// subscription → acct:demand:positions:{userId} ----
// engine's account-stream opens private WS for that user's accounts based on
// it (Issue #353); same conventions as md:demand: TTL 30s, renewed while
// present, unsubscribe only decrements without deleting the key (tab-switch
// jitter shouldn't flap the private connections on the exchange side;
// engine has its own hysteresis too)

const ACCT_DEMAND_PREFIX = 'acct:demand:positions:';
const acctDemandCounts = new Map<string, number>();

function acctPositionsUser(channel: string): string | undefined {
  const m = /^acct:(.+):positions$/.exec(channel);
  return m?.[1];
}

function addAcctDemand(userId: string): void {
  acctDemandCounts.set(userId, (acctDemandCounts.get(userId) ?? 0) + 1);
  redis
    .set(`${ACCT_DEMAND_PREFIX}${userId}`, '1', 'EX', DEMAND_TTL_S)
    .catch(() => {});
}

function removeAcctDemand(userId: string): void {
  const count = acctDemandCounts.get(userId);
  if (count === undefined) return;
  if (count <= 1) acctDemandCounts.delete(userId);
  else acctDemandCounts.set(userId, count - 1);
}

// ---- Per-account account stream demand (#837):
// acct:{userId}:positions:{accountId} →
// acct:demand:positions-acct:{accountId} ----
// The per-user one (above) has engine open one private WS for **every**
// account of the user; once one exchange can have several bound accounts, a
// single person watching means up to 10, and reconnecting them all together
// on engine restart hits Bitget's 300 connections per IP per 5 minutes. The
// new frontend subscribes this one only for the **selected account**; old
// frontends (PWA cache) still subscribe the one above, kept for one release
// then removed. The prefix isn't an extension of the one above
// (`positions-acct:` ≠ `positions:`); engine scans the two prefixes
// separately.

const ACCT_ACCOUNT_DEMAND_PREFIX = 'acct:demand:positions-acct:';
const acctAccountDemandCounts = new Map<string, number>();
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The account id in `acct:{userId}:positions:{accountId}` (userId must be
 * this connection's own)
 */
export function perAccountPositionsId(
  channel: string,
  userId: string,
): string | undefined {
  const prefix = `acct:${userId}:positions:`;
  if (!channel.startsWith(prefix)) return undefined;
  const id = channel.slice(prefix.length);
  return UUID_RE.test(id) ? id : undefined;
}

function addAcctAccountDemand(accountId: string): void {
  acctAccountDemandCounts.set(
    accountId,
    (acctAccountDemandCounts.get(accountId) ?? 0) + 1,
  );
  redis
    .set(`${ACCT_ACCOUNT_DEMAND_PREFIX}${accountId}`, '1', 'EX', DEMAND_TTL_S)
    .catch(() => {});
}

function removeAcctAccountDemand(accountId: string): void {
  const count = acctAccountDemandCounts.get(accountId);
  if (count === undefined) return;
  if (count <= 1) acctAccountDemandCounts.delete(accountId);
  else acctAccountDemandCounts.set(accountId, count - 1);
}

/**
 * Ownership check: the account row must belong to this connection's user and
 * not be unbound. The demand key makes engine open a private exchange
 * connection with this account's credentials — someone else's accountId
 * must not ride through (engine no longer checks ownership).
 */
export async function accountOwnedBy(
  accountId: string,
  did: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: exchangeAccounts.id })
    .from(exchangeAccounts)
    .innerJoin(users, eq(exchangeAccounts.userId, users.id))
    .where(
      and(
        eq(exchangeAccounts.id, accountId),
        eq(users.privyDid, did),
        ne(exchangeAccounts.status, 'unbound'),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Registers and returns demand on subscribe / unsubscribe / disconnect (both
 * per user and per account)
 */
function addAcctDemands(channel: string, userId: string): void {
  const acctUser = acctPositionsUser(channel);
  if (acctUser) addAcctDemand(acctUser);
  const accountId = perAccountPositionsId(channel, userId);
  if (accountId) addAcctAccountDemand(accountId);
}

function removeAcctDemands(channel: string, userId: string): void {
  const acctUser = acctPositionsUser(channel);
  if (acctUser) removeAcctDemand(acctUser);
  const accountId = perAccountPositionsId(channel, userId);
  if (accountId) removeAcctAccountDemand(accountId);
}

/**
 * `acct:me:*` alias: the frontend doesn't necessarily know its own DID (under
 * the dev fallback there's no login state at all), so on subscribe `me` is
 * replaced with the connection's userId, and on fanout swapped back to `me`
 * (see startRedisFanout); the frontend only knows the one name
 * `acct:me:positions`.
 */
function resolveAlias(channel: string, userId: string): string {
  return channel.startsWith('acct:me:')
    ? `acct:${userId}:${channel.slice('acct:me:'.length)}`
    : channel;
}

export function aliasOf(channel: string): string {
  // `events` (#2060) too: without it the frame goes out under the raw DID
  // name and the page's `acct:me:events` listener never fires
  const m = /^acct:[^:]+(?::[^:]+)*:(orders|positions|events)$/.exec(channel);
  return m ? `acct:me:${m[1]}` : channel;
}

/**
 * Which per-account subscribed channels a position frame should be forwarded
 * to (#837): engine/api publish only one copy to `acct:{did}:positions`, and
 * connections subscribed to `acct:{did}:positions:{accountId}` must receive
 * it too — the position panel shows all accounts, and the frontend treats a
 * push only as a "snapshot just refreshed" signal (invalidate and refetch
 * the whole table), so frames aren't filtered by their accountId. Returns the
 * alias channels to send to (one per subscription, usually just one).
 */
export function perAccountForwards(
  channel: string,
  conn: { userId: string | null; channels: ReadonlySet<string> },
): string[] {
  if (!conn.userId || channel !== `acct:${conn.userId}:positions`) return [];
  const out: string[] = [];
  for (const sub of conn.channels) {
    const id = perAccountPositionsId(sub, conn.userId);
    if (id) out.push(`acct:me:positions:${id}`);
  }
  return out;
}

/**
 * Channel check: market-data channels are open to all authenticated
 * connections; acct:* only to the owner (userId contains colons, so compare
 * the whole string)
 */
export function channelAllowed(channel: string, userId: string): boolean {
  if (MD_CHANNEL_RE.test(channel)) return true;
  return (
    channel === `acct:${userId}:orders` ||
    channel === `acct:${userId}:positions` ||
    channel === accountEventsChannel(userId) ||
    // Per-account position channel: format checked here, ownership (is the
    // account the user's own) checked asynchronously again on subscribe
    perAccountPositionsId(channel, userId) !== undefined
  );
}

/**
 * One closure state per connection (the hono Bun adapter calls this factory
 * once per upgrade)
 */
export function createWsHandlers(c: Context): WSEvents<ServerWebSocket> {
  // Audit L-6: the original request isn't available after upgrade, so the IP
  // is taken when the factory is called (still in the HTTP context)
  const ip = clientIp(c);
  let conn: Conn | undefined;
  let authTimer: ReturnType<typeof setTimeout> | undefined;
  let authInFlight = false;
  /**
   * Whether this connection has already been rejected by the per-user
   * market-data quota (#642): log only the first time. After rejection the
   * frontend's subscription table still remembers these channels and
   * resubscribes the whole table on each reconnect, getting rejected again —
   * logging every time would flood, and console.warn goes into PostHog. One
   * line per connection is enough to answer "is anyone hitting 64".
   */
  let mdQuotaWarned = false;

  const fail = (
    ws: WSContext<ServerWebSocket>,
    error: string,
    close = false,
  ) => {
    ws.send(JSON.stringify({ op: 'error', error }));
    if (close) ws.close(1008, error);
  };

  /**
   * After successful auth, hands the connection off from the IP bucket to the
   * userId bucket and checks the per-user quota.
   * Returns false when over the cap (caller closes it) — **check before
   * handing off**, otherwise the rejection path would leak the count in the
   * user bucket.
   */
  const handoffToUser = (userId: string): boolean => {
    if (!conn) return false;
    const mine = connectionsByUser.get(userId) ?? new Set();
    if (mine.size >= env.WS_MAX_CONNECTIONS_PER_USER) return false;
    release(connectionsByIp, conn.ip);
    connectionsByUser.set(userId, mine.add(conn));
    conn.quota = 'user';
    conn.userId = userId;
    announceConnections(userId);
    return true;
  };

  /** Too many windows: says so, with the cap, for the web to explain */
  const refuseOverCap = (ws: WSContext<ServerWebSocket>) => {
    const error = 'connection limit reached';
    const max = env.WS_MAX_CONNECTIONS_PER_USER;
    ws.send(JSON.stringify({ op: 'error', error, max }));
    ws.close(1008, error);
  };

  return {
    onOpen(_evt, ws) {
      conn = { userId: null, channels: new Set(), ws, ip, quota: 'ip' };
      connections.add(conn);
      // Audit L-6: the unauthenticated quota is +1 here; on successful auth
      // it's handed off to the user bucket, otherwise onClose returns it
      acquire(connectionsByIp, ip);
      // local mode (#895) and dev fallback (explicit switch + loopback
      // listen): same identity as requireAuth, no first message needed —
      // with AUTH_ENABLED=false the frontend treats the connection as
      // authenticated on connect and sends no auth (hooks/use-market-ws).
      // Audit L-23: identity constants come from middleware/auth and
      // lib/local-auth, no longer hard-coded literals scattered around
      const implicitUser = localAuthMode
        ? LOCAL_OWNER_DID
        : !env.PRIVY_APP_ID && devFallbacksEnabled
          ? devAuthDid
          : null;
      if (implicitUser) {
        if (!handoffToUser(implicitUser)) refuseOverCap(ws);
        return;
      }
      authTimer = setTimeout(
        () => ws.close(1008, 'auth timeout'),
        AUTH_TIMEOUT_MS,
      );
    },

    async onMessage(evt: MessageEvent<WSMessageReceive>, ws) {
      if (!conn) return;
      if (typeof evt.data !== 'string') {
        return fail(ws, 'binary not supported', true);
      }
      let msg: z.infer<typeof clientMessage>;
      try {
        msg = clientMessage.parse(JSON.parse(evt.data));
      } catch {
        return fail(ws, 'malformed message');
      }

      if (msg.op === 'auth') {
        if (conn.userId) return fail(ws, 'already authenticated');
        if (authInFlight) return;
        authInFlight = true;
        const userId = await verifyAccessToken(msg.token);
        // Connection closed during verification
        if (!conn) return;
        if (!userId) {
          authInFlight = false;
          return fail(ws, 'invalid token', true);
        }
        // The same admission as HTTP requireAuth (middleware/auth-gate.ts;
        // on the paper api PAPER_ALLOWED_EMAILS, #2350): the pushes carry
        // account data, so someone refused on HTTP must not get them here.
        // The error is the gate's code, so the web can tell it from a bad
        // token. (The implicit identities in onOpen — local owner, dev
        // bypass — are ones the paper gate always admits, paper/access.ts)
        // Still in flight while it's asked: a second `auth` sent meanwhile
        // must not run a parallel handoff
        const gated = await authGateRejection(userId);
        authInFlight = false;
        if (!conn) return;
        if (gated) return fail(ws, gated.body.error, true);
        // Identity known → hand off from the IP bucket to the user bucket.
        // Only exceeding the user quota means "this person opened too many",
        // unrelated to other users behind the same egress
        if (!handoffToUser(userId)) return refuseOverCap(ws);
        if (authTimer) clearTimeout(authTimer);
        ws.send(JSON.stringify({ op: 'auth', ok: true }));
        return;
      }

      if (!conn.userId) return fail(ws, 'unauthenticated');
      const channel = resolveAlias(msg.channel, conn.userId);
      if (msg.op === 'subscribe') {
        if (!channelAllowed(channel, conn.userId)) {
          return fail(ws, 'channel not allowed');
        }
        const ownAccount = perAccountPositionsId(channel, conn.userId);
        if (ownAccount && !conn.channels.has(channel)) {
          const userId = conn.userId;
          let owned = false;
          try {
            owned = await accountOwnedBy(ownAccount, userId);
          } catch (e) {
            console.warn(
              `[ws] account ownership check failed: ${e instanceof Error ? e.message : e}`,
            );
          }
          // Connection closed during verification
          if (!conn || conn.userId !== userId) return;
          if (!owned) return fail(ws, 'channel not allowed');
        }
        if (
          !conn.channels.has(channel) &&
          conn.channels.size >= env.WS_MAX_SUBSCRIPTIONS
        ) {
          return fail(ws, 'subscription limit reached');
        }
        if (!conn.channels.has(channel)) {
          // Check the per-connection cap before taking user quota: in the
          // reverse order, a request rejected by the per-connection cap
          // would hold user quota and never return it (it's not in this
          // connection's channels, so disconnect won't return it either)
          if (
            channel.startsWith('md:') &&
            !mdQuota.tryAcquire(conn.userId, channel)
          ) {
            // Same treatment as the per-connection cap: return error, don't
            // register demand; the frontend falls back to REST as usual
            if (!mdQuotaWarned) {
              mdQuotaWarned = true;
              console.warn(
                `[ws] market channel quota reached user=${conn.userId} held=${mdQuota.size(conn.userId)} limit=${env.WS_MAX_MD_CHANNELS_PER_USER} first=${channel}`,
              );
            }
            return fail(ws, 'market channel limit reached');
          }
          conn.channels.add(channel);
          addDemand(channel);
          addAcctDemands(channel, conn.userId);
        }
      } else if (conn.channels.delete(channel)) {
        if (channel.startsWith('md:')) mdQuota.release(conn.userId, channel);
        removeDemand(channel);
        removeAcctDemands(channel, conn.userId);
      }
      // The ack uses the name the client sent (aliases aren't translated
      // back; the frontend's subscription table records its own names)
      ws.send(JSON.stringify({ op: msg.op, channel: msg.channel, ok: true }));
    },

    onClose() {
      if (authTimer) clearTimeout(authTimer);
      if (conn) {
        for (const channel of conn.channels) {
          // channels only gets content after auth, so userId is set here
          if (conn.userId && channel.startsWith('md:')) {
            mdQuota.release(conn.userId, channel);
          }
          removeDemand(channel);
          if (conn.userId) removeAcctDemands(channel, conn.userId);
        }
        connections.delete(conn);
        // Audit L-6: return to the bucket the connection currently holds
        // (delete keys on zero to prevent Map leaks).
        // Go by quota rather than userId: on a disconnect mid-auth, userId
        // may be written while the handoff hasn't happened
        if (conn.quota === 'user' && conn.userId) {
          const mine = connectionsByUser.get(conn.userId);
          mine?.delete(conn);
          if (mine?.size === 0) connectionsByUser.delete(conn.userId);
          announceConnections(conn.userId);
        } else {
          release(connectionsByIp, conn.ip);
        }
      }
      conn = undefined;
    },
  };
}

const subscriber = createSubscriber();

/**
 * Redis fanout → frontend forwarding: md:* market data published by engine
 * (market-data publisher) is forwarded per each connection's subscription
 * table; acct:* ownership was already checked at subscribe time, so the
 * forwarder needn't check again.
 * Redis being unavailable is a degradable fault: market pushes silently go
 * missing, and the frontend falls back to the existing REST polling.
 */
export function startRedisFanout(): void {
  startDemandRefresher();
  // Even if Redis is unreachable at startup, subscribe once it comes back;
  // see the comment on subscribeWithRetry (#1099)
  subscribeWithRetry(subscriber, {
    kind: 'psubscribe',
    channels: ['md:*', 'acct:*'],
    label: 'ws',
  });
  subscriber.on('error', () => {
    // Converged by ioredis's own reconnects; the listener prevents an
    // unhandled error event from crashing the process
  });
  subscriber.on(
    'pmessage',
    (_pattern: string, channel: string, message: string) => {
      // message is JSON serialized by engine; passing it through by string
      // concatenation saves a parse/serialize.
      // acct:* frames go out under the alias `acct:me:*` (reverse-translated
      // at subscribe time); ownership was checked against the connection's
      // userId at subscribe time, so this only forwards per subscription table
      const frame = `{"op":"push","channel":"${channel.startsWith('acct:') ? aliasOf(channel) : channel}","data":${message}}`;
      for (const conn of connections) {
        if (conn.userId && conn.channels.has(channel)) {
          try {
            conn.ws.send(frame);
          } catch {
            // One connection's send failure doesn't affect the rest;
            // disconnects are closed out by onClose
          }
        }
        // Per-account subscribed position channels (#837): send the same
        // frame again under each subscribed alias
        for (const alias of perAccountForwards(channel, conn)) {
          try {
            conn.ws.send(
              `{"op":"push","channel":"${alias}","data":${message}}`,
            );
          } catch {
            // Same as above
          }
        }
      }
    },
  );
}

/**
 * Fanout teardown on shutdown (graceful exit, see index.ts): stop the demand
 * renewal timer → close the subscriber connection → actively close all
 * frontend connections.
 *
 * Why connections must be closed actively: WebSocket connections are
 * long-lived, and `server.stop()` in non-forced mode waits for all active
 * connections to end — as long as one page stays open, draining never
 * finishes.
 *
 * Close code 1001 (going away) rather than 1008: the frontend's
 * `use-market-ws` reconnects on any disconnect with "exponential backoff +
 * full jitter", landing on the new instance during a rolling deploy,
 * invisible to users.
 * Demand keys (md:demand:*) aren't deleted — TTL 30s expires them naturally,
 * so engine's upstream subscriptions needn't flap while the new instance
 * takes over.
 */
export async function stopRedisFanout(): Promise<void> {
  if (demandTimer) clearInterval(demandTimer);
  demandTimer = undefined;
  for (const conn of [...connections]) {
    try {
      conn.ws.close(1001, 'server shutting down');
    } catch {
      // Ignore already-closed connections; the registry is cleaned up by
      // onClose
    }
  }
  await closeRedisConnection(subscriber);
}
