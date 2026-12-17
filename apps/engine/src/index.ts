/**
 * engine: self-managed long-running Bun process.
 * All latency-sensitive and stateful paths converge here (not in a task
 * queue): the exchange public WS connection pool and market-data publishing,
 * platform-side conditional order monitoring and triggering, best-ask
 * chasing of resting orders, (P2) cross-exchange copy-trading signal sync.
 *
 * Security boundary: sits behind the same fixed egress IP as api, and may
 * access exchange APIs and user keys decrypted via KMS; plaintext keys exist
 * only briefly in memory and must never be written to disk or logs.
 */
import {
  installLiveNotificationPublisher,
  warmTelegramOutbound,
} from '@hoko/notifications';
import type { InstalledPaperVenue } from '@hoko/paper-venue';
import {
  captureError,
  flushErrorTelemetry,
  installErrorTelemetry,
} from '@hoko/telemetry';
import { AccountStreamManager } from './account-stream/manager';
import { ConditionalExecutor } from './conditional-orders/executor';
import { ConditionalOrderMonitor } from './conditional-orders/monitor';
import { PropagationWorker } from './conditional-orders/propagation-worker';
import { CopyTradingSync } from './copy-trading/sync';
import { publishAccountEvent } from './lib/account-events';
import { closePublicClients } from './lib/clients';
import { db } from './lib/db';
import { env, paperScrubbedNotificationKeys } from './lib/env';
import { startHealthFile } from './lib/health-file';
import { startEngineHeartbeat, stopEngineHeartbeat } from './lib/metrics';
import { redis, publisher as redisPublisher } from './lib/redis';
import { installEngineTelemetryContext } from './lib/telemetry-context';
import { LiquidationAlertMonitor } from './liq-alerts/monitor';
import { PriceBus } from './market-data/price-bus';
import { MarketDataPublisher } from './market-data/publisher';
import { OrderChaser } from './order-chasing/chaser';
import { OPTION_ASK_CHASE, PERP_BOOK_CHASE } from './order-chasing/policies';
import { bootEngineInstance } from './paper/boot';
import { createPaperMatcherModule } from './paper/module';
import { PriceAlertMonitor } from './price-alerts/monitor';

// Install error reporting (PostHog) before any side effect: it hooks
// console.error/warn and process-level uncaught exceptions, and if installed
// late, errors thrown in between end up only on stdout. A no-op when
// POSTHOG_PROJECT_TOKEN isn't set. `./lib/env` is imported indirectly by the
// modules below and has already loaded the root .env into process.env;
// telemetryConfig() reads lazily, so it doesn't race load order
// The paper deployment (#1900) reports as its own service and tags every
// event, so fake-money errors never mix into the live engine's dashboards
installErrorTelemetry(
  env.HOKO_PAPER
    ? { service: 'engine-paper', properties: { paper: true } }
    : { service: 'engine' },
);
// Per-account reporting context (conditional order execution carries
// account_id / user identity, Issue #411)
installEngineTelemetryContext();

// Instance identity (#1900, same table as the api's #1899): a paper engine
// only on a database stamped `paper`, a live engine never on one — before
// any module or exchange client exists. In paper mode this also installs
// the paper adapters, so every private client the modules build from here
// on is a PaperTradingClient. Live mode only reads; see paper/boot.ts
let paperVenue: InstalledPaperVenue | undefined;
try {
  paperVenue = await bootEngineInstance({
    paper: env.HOKO_PAPER,
    db,
    redis,
    scrubbedNotificationKeys: paperScrubbedNotificationKeys,
  });
} catch (e) {
  captureError(e, { source: 'engine:start', fatal: true });
  console.error(
    '[engine] refusing to start:',
    e instanceof Error ? e.message : e,
  );
  await flushErrorTelemetry();
  process.exit(1);
}

const bus = new PriceBus();
const executor = new ConditionalExecutor();

const marketData = new MarketDataPublisher();
const monitor = new ConditionalOrderMonitor(bus, executor);
// One instance per chase policy (same machinery; see
// order-chasing/policies.ts): the simple option ask_chase follows the
// counterparty price, the perp "追单" (chase order) follows our own side's
// top level
const chaser = new OrderChaser(bus, OPTION_ASK_CHASE);
const perpChaser = new OrderChaser(bus, PERP_BOOK_CHASE);
const copySync = new CopyTradingSync();
// Liquidation alerts: liquidation price from api's position snapshot, mark
// price from the live market-data stream (see that file's comment)
const liqAlerts = new LiquidationAlertMonitor(bus);
// Chart price alerts (#2025): the users' alerts from price_alerts, judged on
// the live ticker so they fire with no page open (see that file's comment)
const priceAlertMonitor = new PriceAlertMonitor(bus);
// Template edit propagation: api only creates the run and returns 202;
// per-order execution happens here (long-running process + lease/epoch)
const propagation = new PropagationWorker();
// On-demand private WS: opens the position channel for the user's accounts
// only while the frontend is on the positions tab; frames serve only as
// change notifications
const accountStream = new AccountStreamManager();

const modules: { start(): Promise<void>; stop(): Promise<void> }[] = [
  marketData,
  monitor,
  chaser,
  perpChaser,
  copySync,
  propagation,
  liqAlerts,
  priceAlertMonitor,
  accountStream,
];
// Paper mode only (#1900): the matcher that fills resting limits, fires
// triggers, liquidates and settles funding on the paper venue. Every module
// above keeps running unchanged against PaperTradingClient (the PR lists
// why each is safe on paper). Last, so it stops first
if (paperVenue) modules.push(createPaperMatcherModule(paperVenue));

// Task metrics heartbeat: high-frequency loops aggregate in process, one
// engine_heartbeat every 60s.
// Placed **before** module startup: if startup itself fails, that round's
// counts should still go out
startEngineHeartbeat();

// Telegram outbound warm-up: before its first send the SDK must initialize
// (including a getMe), and that network round trip **blocks all
// notifications**. Doing it here makes it happen while nothing is waiting to
// be sent. Not awaited — awaiting would just move the blocking from
// notifications to process startup. See warmTelegramOutbound's comment.
warmTelegramOutbound();

// Every notification engine delivers also goes out on the user's
// account-event channel, for the desktop app (#2336; Electron gets no Web
// Push). api installs its own publisher the same way
installLiveNotificationPublisher(publishAccountEvent);

for (const module of modules) {
  try {
    await module.start();
  } catch (e) {
    // A startup failure must be reported explicitly before exiting: engine
    // failing to start looks like "conditional orders, chasing and
    // liquidation alerts all silently not working", with no request failing,
    // and discovery via user feedback takes days.
    // Exit here before any cleanup other than the flush — a half-started
    // engine is more dangerous than none
    captureError(e, { source: 'engine:start', fatal: true });
    console.error('[engine] module start failed:', e);
    stopEngineHeartbeat();
    await flushErrorTelemetry();
    process.exit(1);
  }
}
console.log('[engine] started');
// After every module started: before that the probe must not pass (the
// platform's start period covers startup)
const stopHealthFile = env.ENGINE_HEALTH_FILE
  ? startHealthFile(env.ENGINE_HEALTH_FILE)
  : undefined;

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[engine] ${signal} received, shutting down`);
  // First: a stopping engine is no longer healthy
  stopHealthFile?.();
  // Stop in reverse order: trigger entry points (monitor/chaser) first,
  // market data and connections last
  await Promise.allSettled([...modules].reverse().map((m) => m.stop()));
  // Send the last partial window, or the data from the minute before
  // shutdown dies with the process
  stopEngineHeartbeat();
  bus.close();
  await closePublicClients();
  redis.disconnect();
  redisPublisher.disconnect();
  // Flush error reporting last: every step above may log errors (the hooks
  // have queued them), and flushing first would leave the real problems of
  // shutdown in the queue to die with the process

  await flushErrorTelemetry();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
