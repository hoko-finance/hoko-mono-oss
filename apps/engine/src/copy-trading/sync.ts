import { DEFAULT_MAX_CONSECUTIVE_COPY_FAILURES } from '@hoko/schemas';

/**
 * Cross-exchange copy-trading signal sync:
 * leader-side watchFills() (reconnect backfill guarantees no missed orders) →
 * converted per the follower's risk settings (amount/ratio, per-trade/daily
 * max loss) → batch placeOrder on the follower's exchange, with failure
 * isolation.
 *
 * When on the same exchange and a native copy-trading API is available
 * (capabilities.copyTrading.nativeApi), native wins and this path isn't used.
 */
export class CopyTradingSync {
  async start(): Promise<void> {
    // TODO:
    // 1. Create a leader watchFills subscription for each active trader
    // 2. Dedupe with a Redis idempotency lock (leaderFillId × followId)
    // 3. On failure, write copy_executions with the reason; once consecutive
    //    failures hit the threshold (default
    //    DEFAULT_MAX_CONSECUTIVE_COPY_FAILURES), auto-terminate that copy and
    //    notify — call notifyCopyFailure in `lib/notify-events` directly
    //    (classification/copy/dedupe key are fixed there); don't build a
    //    second one

    void DEFAULT_MAX_CONSECUTIVE_COPY_FAILURES;
  }

  async stop(): Promise<void> {}
}
