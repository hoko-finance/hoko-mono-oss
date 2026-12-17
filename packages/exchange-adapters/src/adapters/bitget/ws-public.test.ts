import { describe, expect, test } from 'bun:test';
import { drainPending, type PendingOp } from './ws-public';

const arg = (symbol: string) => ({
  instType: 'usdt-futures',
  topic: 'books',
  symbol,
});

describe('drainPending', () => {
  test('consecutive same-op messages are batched; a different op breaks the batch', () => {
    const pending: PendingOp[] = [
      { op: 'subscribe', arg: arg('A') },
      { op: 'subscribe', arg: arg('B') },
      { op: 'unsubscribe', arg: arg('A') },
    ];
    expect(drainPending(pending, 10)).toEqual([
      { op: 'subscribe', args: [arg('A'), arg('B')] },
      { op: 'unsubscribe', args: [arg('A')] },
    ]);
    expect(pending).toHaveLength(0);
  });

  /**
   * Book break self-healing: unsubscribe then resubscribe within the same
   * tick. If the order flips or the pair gets "cancelled out", the net result
   * on the exchange is unsubscribed while the local subscription table still
   * says subscribed — the stream stays silent until the next reconnect.
   */
  test('unsubscribe immediately followed by resubscribe: order preserved, not cancelled out by merging', () => {
    const pending: PendingOp[] = [
      { op: 'unsubscribe', arg: arg('A') },
      { op: 'subscribe', arg: arg('A') },
    ];
    expect(drainPending(pending, 10)).toEqual([
      { op: 'unsubscribe', args: [arg('A')] },
      { op: 'subscribe', args: [arg('A')] },
    ]);
  });

  test('messages per round are capped; the rest stay queued for the next round', () => {
    const pending: PendingOp[] = [
      { op: 'subscribe', arg: arg('A') },
      { op: 'unsubscribe', arg: arg('B') },
      { op: 'subscribe', arg: arg('C') },
    ];
    expect(drainPending(pending, 2)).toHaveLength(2);
    expect(pending).toEqual([{ op: 'subscribe', arg: arg('C') }]);
  });

  test('args per message are capped (same op is split into several messages)', () => {
    const pending: PendingOp[] = ['A', 'B', 'C'].map((s) => ({
      op: 'subscribe' as const,
      arg: arg(s),
    }));
    const msgs = drainPending(pending, 10, 2);
    expect(msgs.map((m) => m.args.length)).toEqual([2, 1]);
  });
});
