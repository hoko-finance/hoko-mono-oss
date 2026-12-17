import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { errMsg } from './util';

/** The two commands this needs (tests pass a fake) */
export type LivenessRedis = Pick<Redis, 'set' | 'eval'>;

/**
 * Delete the key only while its value is still ours (`<owner>|<ts>`): during
 * a rolling deploy the successor writes the same key, and the old process's
 * shutdown must not wipe the successor's beat
 */
const DEL_IF_OURS_LUA =
  "local v = redis.call('get', KEYS[1]) if v and string.sub(v, 1, string.len(ARGV[1])) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * Minimum gap between writes. The monitor beats after its scan and after
 * every row; a round of a thousand rows must not become a thousand SETs.
 * 5s against a 30s TTL still leaves several writes per TTL window
 */
const MIN_BEAT_INTERVAL_MS = 5_000;

/**
 * A liveness key a loop refreshes as it makes progress (#1856): present =
 * the loop moved forward within `ttlMs`.
 *
 * Driven by the loop (`beat()` at each step of progress), never by its own
 * timer — a timer would keep beating while the loop it vouches for is
 * stuck. Beats are throttled (one write per `minIntervalMs`), so the caller
 * can beat as often as it progresses: a slow round that keeps moving never
 * lapses, a loop stuck in one step stops beating and the key expires.
 *
 * Never throws and never blocks the caller: with Redis down, ioredis queues
 * a command for up to ~10s of reconnects, and the monitor loop must not wait
 * on that (nor die from it). A beat still pending skips the next one rather
 * than stacking them in the offline queue.
 */
export class LivenessKey {
  private readonly owner = `${process.pid}-${randomBytes(3).toString('hex')}`;
  private pending?: Promise<void>;
  private stopped = false;
  private lastErrorLogAt = 0;
  /** When the last write was sent; -Infinity = never, so the first goes */
  private lastBeatAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly redis: LivenessRedis,
    private readonly key: string,
    private readonly ttlMs: number,
    private readonly minIntervalMs = MIN_BEAT_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Fire and forget; returns the write only so tests can await it */
  beat(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pending) return this.pending;
    const now = this.now();
    if (now - this.lastBeatAt < this.minIntervalMs) return Promise.resolve();
    // Counted when sent, failed or not: a Redis outage retries every
    // interval, not on every row
    this.lastBeatAt = now;
    const p = this.redis
      .set(this.key, `${this.owner}|${now}`, 'PX', this.ttlMs)
      .then(
        () => {},
        (e: unknown) => {
          // One line per 30s at most: Redis down means a failed beat every 3s
          const at = this.now();
          if (at - this.lastErrorLogAt > 30_000) {
            this.lastErrorLogAt = at;
            console.warn(`[liveness] ${this.key} write failed: ${errMsg(e)}`);
          }
        },
      )
      .finally(() => {
        if (this.pending === p) this.pending = undefined;
      });
    this.pending = p;
    return p;
  }

  /**
   * Graceful shutdown: stop beating, let a beat in flight land, then delete
   * the key if it's still ours — so the status reads "down" at once rather
   * than after the TTL. Awaiting the pending beat matters: a SET landing
   * after the DEL would resurrect the key for a full TTL.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.pending;
    try {
      await this.redis.eval(DEL_IF_OURS_LUA, 1, this.key, `${this.owner}|`);
    } catch {
      // Shutdown path; the key expires on its own
    }
  }
}
