/**
 * Pending subscribe / unsubscribe queue for public WS (shared by OKX and
 * Bitget, #621).
 *
 * The queue is kept **in insertion order**, not split into separate sub /
 * unsub queues. Splitting reverses the order when, within one flush window,
 * a topic is unsubscribed and then resubscribed: book self-healing after a
 * broken chain and engine `resilientPump` rebuilds take exactly that path
 * (unsubscribe → resubscribe for a fresh snapshot), yet subscribe would go
 * out first and unsubscribe second, so the exchange, processing in order,
 * ends up **unsubscribed** — while the local topics table still says
 * subscribed, and the stream stays silent until the next reconnect replays
 * the whole table. Bitget moved to a single queue in #593, OKX only caught up
 * in #621; both share this one copy — don't write separate ones again.
 */
export interface PendingOp<A> {
  op: 'subscribe' | 'unsubscribe';
  arg: A;
}

/**
 * Take this round's messages from the pending queue (**consumes** pending in
 * place; pure logic for easy unit testing).
 *
 * Batches the run of consecutive same-op items from the head, so order is
 * strictly preserved. Must not regroup by op; see the file header for why.
 */
export function drainPending<A>(
  pending: PendingOp<A>[],
  maxMessages: number,
  argsPerMessage: number,
): { op: PendingOp<A>['op']; args: A[] }[] {
  const out: { op: PendingOp<A>['op']; args: A[] }[] = [];
  while (pending.length && out.length < maxMessages) {
    const op = pending[0]?.op;
    if (op === undefined) break;
    const args: A[] = [];
    while (
      pending.length &&
      args.length < argsPerMessage &&
      pending[0]?.op === op
    ) {
      const item = pending.shift();
      if (item) args.push(item.arg);
    }
    out.push({ op, args });
  }
  return out;
}
