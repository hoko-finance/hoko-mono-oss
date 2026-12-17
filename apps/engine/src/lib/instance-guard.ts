import { randomBytes } from 'node:crypto';
import { redis } from './redis';
import { errMsg } from './util';

/**
 * Single-instance guard (2026-09-25 review item 5): the conditional-order
 * monitor has **no** leader election. When two monitors overlap during a
 * rolling deploy, fire's CAS and the cross-process `lock:close` keep them from
 * double-firing; Redis down + two instances + options (no reduceOnly) is the
 * only combination that can truly double-fire. This **only detects and
 * alerts, never changes behavior**: it turns "two monitors right now" from
 * "nobody knows" into an ALERT. Real mutual exclusion (don't monitor without
 * the lock) is deliberately not done — one Redis blip would halt every
 * conditional order, which is more dangerous than two instances.
 *
 * Mechanism: `SET <key> <owner> NX PX ttl`; on success hold it and renew
 * periodically (only our own); on failure another instance is alive, so ALERT
 * every period until it releases (DEL on shutdown) or expires.
 */
export class InstanceGuard {
  private readonly owner = `${process.pid}-${randomBytes(3).toString('hex')}`;
  private timer?: ReturnType<typeof setInterval>;
  private holding = false;

  constructor(
    private readonly key: string,
    private readonly ttlMs = 30_000,
    private readonly periodMs = 10_000,
  ) {}

  async start(): Promise<void> {
    await this.tick();
    this.timer = setInterval(() => void this.tick(), this.periodMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (!this.holding) return;
    try {
      // Delete only our own (atomic Lua compare) so we don't delete one a
      // successor just acquired
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        this.key,
        this.owner,
      );
    } catch {
      // Shutdown path; ignore
    }
  }

  private async tick(): Promise<void> {
    try {
      if (this.holding) {
        const renewed = await redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
          1,
          this.key,
          this.owner,
          String(this.ttlMs),
        );
        if (renewed) return;
        this.holding = false;
      }
      const got = await redis.set(this.key, this.owner, 'PX', this.ttlMs, 'NX');
      if (got === 'OK') {
        this.holding = true;
        return;
      }
      const other = await redis.get(this.key);
      console.error(
        `[ALERT][instance-guard] another instance holds ${this.key} (owner=${other ?? '?'}, me=${this.owner})：两个进程同时在跑同一套监控，滚动发布重叠期之外这不该发生`,
      );
    } catch (e) {
      // Redis down: the guard goes blind but monitoring keeps running (see
      // file header)
      console.warn(`[instance-guard] ${this.key} check failed: ${errMsg(e)}`);
    }
  }
}
