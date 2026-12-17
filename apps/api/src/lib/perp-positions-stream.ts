import { z } from 'zod';
import { syncPerpPositions } from './perp-activity';
import {
  closeRedisConnection,
  createSubscriber,
  redis,
  subscribeWithRetry,
} from './redis';
import { privyDidOf } from './user-identity';

/**
 * Private WS position change → fast sync → push to frontend (Issue #353).
 *
 * When engine's account-stream receives a frame on the exchange's positions
 * channel, it only publishes one `perp-positions:changed`; this module does
 * the remaining two steps:
 * 1. **force** a run of the fast path that only reads getPositions (#352) —
 *    skipping the staleness check and cooldown window: the frame is evidence
 *    that "it just changed" and must not be blocked by "synced within 2.5s";
 * 2. after the snapshot is written, publish `acct:{privyDid}:positions` so the
 *    hub fans it out to the frontend, which invalidates its positions query —
 *    the refetch then reads the snapshot just written. **The order must not
 *    be reversed**: push to the frontend first and its refetch still reads
 *    the old snapshot.
 *
 * Multiple instances: every api instance subscribes to this channel; events
 * are deduped with Redis `SET NX` and only the instance that wins runs. When
 * an account gets several frames in quick succession (one order filled in
 * several parts), the fast path's inflight dedupe lets later frames ride the
 * running round, but that round's getPositions may already be on the wire —
 * so a "run once more when done" tail is recorded, guaranteeing a full
 * re-check after the last frame.
 */
export const POSITIONS_CHANGED_CHANNEL = 'perp-positions:changed';

const event = z.object({
  userId: z.string().min(1),
  accountId: z.string().min(1),
  exchange: z.enum([
    'okx',
    'bitget',
    'deribit',
    'binance',
    'bybit',
    'hyperliquid',
  ]),
  kind: z.enum(['update', 'resync']),
  symbol: z.string().optional(),
  ts: z.number(),
});
type PositionsChangedEvent = z.infer<typeof event>;

let subscriber: ReturnType<typeof createSubscriber> | undefined;
/**
 * accountId → the running round. `again` = run once more when done;
 * `latest` = payload of the last frame, which the extra round pushes with
 * (review item 1: the extra push used to carry the first frame's
 * kind/symbol).
 */
const running = new Map<
  string,
  { task: Promise<void>; again: boolean; latest: PositionsChangedEvent }
>();
/**
 * Max rounds per dispatch: if frames keep arriving during round N, add one
 * more round, up to the cap — frames after the cap are covered by the 3s
 * polling fallback. Without a cap this would chase forever while an account
 * keeps filling.
 */
const MAX_ROUNDS = 3;

/**
 * Event-level dedupe (only one copy runs across instances); passes when Redis
 * is unavailable — running a round twice is cheaper than missing one
 */
async function claimEvent(e: PositionsChangedEvent): Promise<boolean> {
  try {
    const key = `perp-positions:evt:${e.accountId}:${e.kind}:${e.ts}:${e.symbol ?? ''}`;
    return (await redis.set(key, '1', 'PX', 10_000, 'NX')) === 'OK';
  } catch {
    return true;
  }
}

async function refreshAndNotify(e: PositionsChangedEvent): Promise<void> {
  const outcome = await syncPerpPositions(e.userId, e.exchange, {
    accountId: e.accountId,
    force: true,
  });
  if (outcome.error) {
    console.warn(
      `[positions-stream] fast lane failed account=${e.accountId}: ${outcome.error}`,
    );
    return;
  }
  const did = await privyDidOf(e.userId);
  if (!did) return;
  await redis.publish(
    `acct:${did}:positions`,
    JSON.stringify({
      accountId: e.accountId,
      exchange: e.exchange,
      kind: e.kind,
      ...(e.symbol ? { symbol: e.symbol } : {}),
      ts: e.ts,
      syncedAt: outcome.syncedAt,
    }),
  );
}

/**
 * Exported to unit-test the "tail" semantics: if running, record again + the
 * latest payload; when done, run one more round with the latest payload. If
 * frames arrive during that extra round, add another, up to MAX_ROUNDS
 * rounds. Each round catches on its own: a throw in the first round must not
 * swallow the tail (a db / redis blip would mean one push fewer).
 */
export function scheduleRefresh(
  e: PositionsChangedEvent,
  run: (e: PositionsChangedEvent) => Promise<void> = refreshAndNotify,
): Promise<void> {
  const current = running.get(e.accountId);
  if (current) {
    current.again = true;
    current.latest = e;
    return current.task;
  }
  const entry = { again: false, latest: e, task: Promise.resolve() };
  entry.task = (async () => {
    try {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        entry.again = false;
        try {
          await run(entry.latest);
        } catch (err) {
          console.warn(
            `[positions-stream] refresh failed account=${e.accountId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!entry.again) break;
      }
    } finally {
      running.delete(e.accountId);
    }
  })();
  running.set(e.accountId, entry);
  return entry.task;
}

async function handle(message: string): Promise<void> {
  let parsed: PositionsChangedEvent;
  try {
    parsed = event.parse(JSON.parse(message));
  } catch {
    return;
  }
  if (!(await claimEvent(parsed))) return;
  await scheduleRefresh(parsed);
}

export function startPerpPositionsStream(): void {
  subscriber = createSubscriber();
  subscriber.on('error', () => {
    // ioredis reconnects by itself; attach a listener so an unhandled error
    // event doesn't crash the process
  });
  // Subscribe once Redis comes back even if it was unreachable at startup; see
  // the comment on subscribeWithRetry (#1099)
  subscribeWithRetry(subscriber, {
    kind: 'subscribe',
    channels: [POSITIONS_CHANGED_CHANNEL],
    label: 'positions-stream',
  });
  subscriber.on('message', (_channel: string, message: string) => {
    void handle(message);
  });
}

export async function stopPerpPositionsStream(): Promise<void> {
  if (!subscriber) return;
  await closeRedisConnection(subscriber);
  subscriber = undefined;
}
