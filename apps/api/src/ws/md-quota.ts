/**
 * Per-user market-data channel quota **across connections** (#631).
 *
 * Why the per-connection cap isn't enough: hub originally had only
 * `WS_MAX_SUBSCRIPTIONS` (32 per connection) and `WS_MAX_CONNECTIONS_PER_USER`
 * (8 per user), so one logged-in user could register 32 × 8 = 256 distinct
 * **valid** md:* channels, while engine's dynamic feeds then had a global cap
 * of 200, first come first served (since #642 bucketed per exchange ×
 * environment, still 200 per live exchange; see DYNAMIC_FEED_BUDGET in
 * publisher.ts). One person opening 8 connections subscribed to different
 * contracts/intervals would leave every other user's newly opened contracts
 * without pushes until they disconnect and the demand keys expire.
 *
 * The basis is "this user's md:* channel count **deduplicated** across all
 * connections":
 * - Deduplicated: two tabs subscribing the same contract are just one feed on
 *   engine's side and shouldn't cost two quota units;
 * - Only md:*: acct:* can only subscribe the user's own two channels, bounded
 *   already, and doesn't enter engine's dynamic feeds.
 *
 * Pure in-memory, per process: same basis as connectionsByUser (api
 * single-instance assumption; with multiple instances each gets its own
 * quota, and a global basis would require moving to Redis).
 */
export class UserChannelQuota {
  /**
   * userId → channel → number of connections holding it (keys deleted at
   * zero so the Map doesn't grow over time)
   */
  private readonly byUser = new Map<string, Map<string, number>>();
  /**
   * Channel → deduplicated number of users holding it (#644): hub writes it
   * into the demand key's value, and engine sorts by head count when the
   * budget is full. Kept in step with byUser — +1 when a user's holding of a
   * channel goes 0→1, −1 on 1→0; one user with several tabs isn't counted
   * twice.
   */
  private readonly usersByChannel = new Map<string, number>();

  constructor(private readonly max: number) {}

  /**
   * Registers a connection's holding of a channel. If the user already holds
   * this channel on another connection, no new quota is taken; otherwise,
   * reject when the deduplicated channel count is at the cap (returns false,
   * not registered).
   */
  tryAcquire(userId: string, channel: string): boolean {
    let channels = this.byUser.get(userId);
    const held = channels?.get(channel);
    if (held === undefined && (channels?.size ?? 0) >= this.max) return false;
    if (!channels) {
      channels = new Map();
      this.byUser.set(userId, channels);
    }
    channels.set(channel, (held ?? 0) + 1);
    if (held === undefined) {
      this.usersByChannel.set(
        channel,
        (this.usersByChannel.get(channel) ?? 0) + 1,
      );
    }
    return true;
  }

  /**
   * Returned when a connection unsubscribes or disconnects; a no-op for
   * channels never registered
   */
  release(userId: string, channel: string): void {
    const channels = this.byUser.get(userId);
    const held = channels?.get(channel);
    if (!channels || held === undefined) return;
    if (held > 1) {
      channels.set(channel, held - 1);
      return;
    }
    channels.delete(channel);
    if (channels.size === 0) this.byUser.delete(userId);
    const users = this.usersByChannel.get(channel) ?? 0;
    if (users > 1) this.usersByChannel.set(channel, users - 1);
    else this.usersByChannel.delete(channel);
  }

  /**
   * Deduplicated number of users holding the channel on this process (0 when
   * nobody holds it)
   */
  watchers(channel: string): number {
    return this.usersByChannel.get(channel) ?? 0;
  }

  /** The user's current deduplicated channel count (for tests and logs) */
  size(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }
}
