import {
  installLiveNotificationPublisher,
  warmTelegramOutbound,
} from '@hoko/notifications';
import { flushErrorTelemetry, installErrorTelemetry } from '@hoko/telemetry';
import { app } from './app';
import {
  startEditionSchedulers,
  stopEditionSchedulers,
} from './edition-schedulers';
import { publishAccountEvent } from './lib/account-events';
import { db } from './lib/db';
import { env, localAuthMode, paperScrubbedNotificationKeys } from './lib/env';
import {
  startEquitySnapshotScheduler,
  stopEquitySnapshotScheduler,
} from './lib/equity-snapshots';
import {
  startExpiryReminderScheduler,
  stopExpiryReminderScheduler,
} from './lib/expiry-reminder';
import { beginShutdown } from './lib/lifecycle';
import { LOCAL_OWNER_DID } from './lib/local-auth';
import {
  startOptionActivityScheduler,
  stopOptionActivityScheduler,
} from './lib/option-activity';
import {
  startPerpActivityScheduler,
  stopPerpActivityScheduler,
} from './lib/perp-activity';
import {
  startPlanTtlScheduler,
  stopPlanTtlScheduler,
} from './lib/perp-plan-ttl';
import {
  startPerpPositionsStream,
  stopPerpPositionsStream,
} from './lib/perp-positions-stream';
import { warnLivePlatformCredentials } from './lib/platform-credentials';
import {
  startQuietDigestScheduler,
  stopQuietDigestScheduler,
} from './lib/quiet-digest-scheduler';
import { closeRedis, redis } from './lib/redis';
import { startTelegramBot, stopTelegramBot } from './lib/telegram-link';
import { installTraceContext } from './middleware/trace';
import { bootInstance } from './paper/boot';
import { startRedisFanout, stopRedisFanout, websocket } from './ws/hub';

// Error reporting (PostHog) is installed before any side effect: it hooks
// console.error/warn and process-level uncaught exceptions, and installed
// late, errors thrown in between stay only in stdout. A no-op without
// POSTHOG_PROJECT_TOKEN. The env import above already loaded the root .env
// into process.env.
// The paper deployment (#1899) reports as its own service and tags every
// event, so fake-money errors never mix into the live api's dashboards
installErrorTelemetry(
  env.HOKO_PAPER
    ? { service: 'api-paper', properties: { paper: true } }
    : { service: 'api' },
);
// Wire the request-level trace id into reporting (AsyncLocalStorage → event
// property trace_id). Must come after install: the provider registers into
// telemetry
installTraceContext();
// Warn loudly when live platform credentials and the dev fallback coexist
// (criteria from the same table as hosting, #219)
warnLivePlatformCredentials();

// Instance identity (#1899): a paper process only on a database stamped
// `paper`, a live process never on one — before any scheduler, route or
// exchange client exists. In paper mode this also installs the paper
// adapters, so every private client built from here on is a paper one.
// Live mode only reads (unstamped = live, never stamped from here); see
// paper/boot.ts for the full table and what HOKO_PAPER switches
try {
  await bootInstance({
    paper: env.HOKO_PAPER,
    db,
    redis,
    scrubbedNotificationKeys: paperScrubbedNotificationKeys,
  });
} catch (err) {
  console.error(
    '[api] refusing to start:',
    err instanceof Error ? err.message : err,
  );
  await flushErrorTelemetry(800);
  process.exit(1);
}

startRedisFanout();
// Periodic reconcile fallback for option orders/positions (until engine's
// private stream lands, local final states converge through it)
startOptionActivityScheduler();
// Same for perps: local snapshots of orders/positions/conditional
// orders/fills converge to final states through it even when the user is
// offline
startPerpActivityScheduler();
// Plan orders past their TTL are canceled here: the exchanges take no expiry
// on them (engine's TTL scan covers rows of `orders`, plan orders have none)
startPlanTtlScheduler();
// Private WS position changes (published by engine account-stream) → fast
// sync → push to frontend (#353)
startPerpPositionsStream();
// Telegram Bot inbound path (bind/unbind commands). A no-op without a Token;
// in long-polling form a Redis leader election means only one instance
// actually consumes updates
void startTelegramBot();
/**
 * Telegram outbound warm-up. Not redundant with `startTelegramBot()`: that
 * creates the instance only when it **wins the polling leader** (or in
 * webhook mode); non-leader instances receive no inbound at all but must
 * still send notifications outbound — the initialize before the first send
 * (including a getMe) would block all notifications.
 * See the comment on warmTelegramOutbound. Not awaited.
 */
warmTelegramOutbound();
// Every notification this process delivers also goes out on the user's
// account-event channel, for the desktop app (#2336; Electron gets no Web
// Push). Engine installs its own publisher the same way
installLiveNotificationPublisher(publishAccountEvent);
// Option expiry reminders (24h/4h tiers): reads only the local position
// snapshot, never touches the exchange
startExpiryReminderScheduler();
// Telegram / Web Push messages held back by quiet hours go out as one digest
// per chat / device once its quiet hours end (#1962)
startQuietDigestScheduler();
// Daily equity snapshots (baseline for the equity curve and "today's PnL"):
// one round per hour; the first success of the day is the daily cutoff,
// converged by the (user_id, day) unique constraint
startEquitySnapshotScheduler();
// Edition-specific daily tasks (seam, #903): in the hosted edition jobs
// triggers them via internal endpoints and they don't start here; the
// open-source edition has no jobs, so this process runs them on the same
// schedule (one-off strategy reaping, push subscription UA cleanup)
startEditionSchedulers();

/**
 * HTTP connection idle limit (seconds, #863). **Unset means Bun's default of
 * 10 seconds**: if a handler writes no bytes for about 10–12 seconds, Bun
 * drops the connection and the client gets an empty response, with not a
 * word logged on the server; behind a reverse proxy it becomes a 502.
 * Several request paths in this repo have budgets over 10 seconds — placing
 * orders (the exchange hop alone gets 10 seconds; cut here, the order may
 * have filled while the user sees only failure), the pre-rebind reconcile at
 * 12 seconds, deep reads at 30 seconds, cancel-all TP/SL at 60 seconds plus
 * the last read timeout — all were cut early by this default. In production
 * it showed up as 300+ "同步失败" (Sync failed) per day with zero server
 * 5xx (#861).
 *
 * 120 is chosen: covers the longest in-request budget (cancel-all 60s +
 * headroom) and stays within Bun's cap of 255. The reverse proxy's read
 * timeout must be no smaller, or the longest few would get 504 from the
 * proxy instead.
 * The "don't use Bun.serve" comments in `scripts/probe-*` refer to this same
 * default.
 */
const HTTP_IDLE_TIMEOUT_S = 120;

const server = Bun.serve({
  port: env.PORT,
  hostname: env.HOST,
  fetch: app.fetch,
  idleTimeout: HTTP_IDLE_TIMEOUT_S,
  // Client upstream is only small auth/subscribe JSON, 16KB is plenty;
  // guards against memory pressure from huge frames (audit M-1)
  websocket: { ...websocket, maxPayloadLength: 16 * 1024 },
});

console.log(`[api] listening on ${server.url}`);
// local mode (#895) is announced on every start: it's a "no identity check"
// mode, and deployers must see at a glance in the logs which mode they're in
// and its usage boundaries. console.log rather than warn: warn would be sent
// to PostHog as an exception by the reporting hook, one per restart
if (localAuthMode) {
  console.log(
    `[api] AUTH_MODE=local：不经 Privy，所有请求都以本机所有者 ${LOCAL_OWNER_DID} 身份处理。` +
      '只适合本机使用——不要在前面套反向代理 / 隧道（nginx、Caddy、cloudflared、ngrok…）把它暴露出去',
  );
}

/**
 * Upper bound for draining in-flight HTTP requests. 20s: the slowest request
 * is the order path (persist pending → submit to exchange → TP/SL lookback →
 * write back), which can reach a dozen-plus seconds when exchange RTT is bad.
 * Hard-killing such requests leaves dangling orders "pending locally, filled
 * on the exchange" — invisible locally and uncancellable by the user.
 * If still unfinished at the deadline, force-close (`stop(true)`); the
 * process can't refuse to exit indefinitely.
 */
const HTTP_DRAIN_TIMEOUT_MS = 20_000;

/**
 * Overall cap for the shutdown flow: no stuck step may drag past it; force
 * exit at the deadline
 */
const SHUTDOWN_TIMEOUT_MS = 30_000;

/**
 * Graceful exit (aligned with the reverse-order shutdown in
 * engine/src/index.ts).
 *
 * Order matters for rolling deploys; reverse order = close entry points
 * first, dependencies last:
 * 1. Set the shutdown flag → `/health` turns 503, the LB takes this instance
 *    out of rotation, and new traffic stops coming in;
 * 2. Close WS (1001 going away) — long-lived connections not closed actively
 *    would keep step 4's draining from ever finishing; the frontend
 *    reconnects with its existing backoff, lands on the new instance,
 *    invisible to users;
 * 3. Stop timers and wait for in-flight syncs to settle (dropping a sync
 *    midway leaves local orders stuck in old states);
 * 4. Drain in-flight HTTP: `server.stop()` stops accepting new connections
 *    and waits for accepted requests to finish, force-closing only on
 *    timeout (hard-killed order requests leave dangling orders, see above);
 * 5. Close Redis / DB last — every step above still needs them, and closing
 *    them first would fail requests that are draining.
 */
async function shutdown(signal: string): Promise<void> {
  if (!beginShutdown()) {
    // Another signal mid-shutdown = ops is hurrying (or the K8s grace period
    // is nearly over); exit immediately
    console.warn(`[api] ${signal} during shutdown, forcing exit`);
    process.exit(1);
  }
  console.log(`[api] ${signal} received, shutting down`);

  const forceExit = setTimeout(() => {
    console.error('[api] shutdown timed out, forcing exit');
    // "Shutdown stuck" is exactly the one that most needs to be seen; give it
    // 800ms to get out. The cap is deliberately short: this path is already
    // the fallback forced exit and mustn't in turn drag it out
    void flushErrorTelemetry(800).finally(() => process.exit(1));
  }, SHUTDOWN_TIMEOUT_MS);
  // The fallback timer itself shouldn't pin the process in the event loop
  forceExit.unref?.();

  await stopRedisFanout();
  await stopPerpPositionsStream();
  // Stop the Bot first: its inbound handling writes to the DB, so it goes
  // before closing the DB; and in polling form it must actively release the
  // leader lock so the successor needn't wait 90s for natural expiry
  await stopTelegramBot();
  stopExpiryReminderScheduler();
  stopQuietDigestScheduler();
  stopEquitySnapshotScheduler();
  // Wait for the in-flight round to settle: reaping / cleanup are each one
  // UPDATE, so this goes before closing the DB
  await stopEditionSchedulers();
  await stopOptionActivityScheduler();
  await stopPlanTtlScheduler();
  await stopPerpActivityScheduler();

  const drained = await Promise.race([
    server.stop().then(() => true),
    new Promise<false>((resolve) =>
      setTimeout(() => resolve(false), HTTP_DRAIN_TIMEOUT_MS),
    ),
  ]);
  if (!drained) {
    console.warn(
      `[api] http drain exceeded ${HTTP_DRAIN_TIMEOUT_MS}ms, closing active connections`,
    );
    await server.stop(true);
  }

  await Promise.allSettled([
    closeRedis(),
    // The underlying pool of drizzle(postgres-js): $client.end waits for
    // in-flight queries before disconnecting
    db.$client.end({ timeout: 5 }),
  ]);

  // Error reporting flushes last: every step above may log errors (the hook
  // has queued them), and flushing first would leave the real problems from
  // shutdown in the queue to vanish with the process
  await flushErrorTelemetry();

  clearTimeout(forceExit);
  console.log('[api] shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
