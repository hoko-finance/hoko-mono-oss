import type { NormalizedError } from './errors';

/**
 * Subscription model (conventions covered by the conformance suite):
 * 1. Auto-reconnect + auto-resubscribe: disconnects are handled inside the
 *    adapter, transparent to consumers.
 * 2. Private-stream gap compensation: after reconnect, the gap is
 *    backfilled via REST and replayed in order, so no events are lost (there
 *    may be duplicates; consumers dedupe idempotently by fillId/orderId).
 * 3. Events must carry the exchange timestamp; local receive time must not
 *    be substituted.
 */
export interface Subscription<T> {
  [Symbol.asyncIterator](): AsyncIterator<T>;
  unsubscribe(): void;
}

export interface ConnectionStatus {
  state: 'connecting' | 'connected' | 'degraded' | 'disconnected';
  since: number;
  lastError?: NormalizedError;
}

/** Simple push-queue implementation, reused by the adapters */
export class PushSubscription<T> implements Subscription<T> {
  private queue: T[] = [];
  private waiters: Array<{
    resolve: (r: IteratorResult<T>) => void;
    reject: (e: unknown) => void;
  }> = [];
  private closed = false;
  /**
   * Error passed in by fail() not yet handed to the consumer (cleared once
   * handed over)
   */
  private failure: NormalizedError | undefined;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.queue.push(value);
  }

  unsubscribe(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
    this.onUnsubscribe?.();
  }

  /**
   * End the subscription with an error: the consumer's `for await` throws
   * err (#420).
   *
   * Separate from unsubscribe because the two endings mean different things
   * to the consumer: unsubscribe is "someone closed it deliberately", fail
   * is "the exchange won't let us subscribe; the reason is in err". When a
   * private-stream login was rejected, it used to go through unsubscribe
   * too, and consumers couldn't tell "key invalid", "login failed for
   * unknown reasons" and "subscribe ack timed out" apart, so couldn't record
   * the account fault window from it.
   *
   * Frames already queued are delivered first as usual, with the error after
   * them; fail on an already-ended subscription is a no-op.
   */
  fail(err: NormalizedError): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiters.shift();
    if (waiter) waiter.reject(err);
    else this.failure = err;
    for (const rest of this.waiters.splice(0)) {
      rest.resolve({ value: undefined, done: true });
    }
    this.onUnsubscribe?.();
  }

  /**
   * Cleanup hook mounted by the adapter (cancel the exchange-side
   * subscription, etc.)
   */
  onUnsubscribe?: () => void;

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const value = this.queue.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.failure) {
          const err = this.failure;
          this.failure = undefined;
          return Promise.reject(err);
        }
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      },
      return: (): Promise<IteratorResult<T>> => {
        this.unsubscribe();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
