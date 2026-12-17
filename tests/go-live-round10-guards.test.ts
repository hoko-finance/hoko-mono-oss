/**
 * **Mechanized review checks** for the four items of the tenth pre-launch
 * audit round (static source reads, no DB).
 *
 * What the four share: remove the fix and the code still runs and tests stay
 * green; it only shows in real failures, with financial/security
 * consequences. Behavior on a real DB and real exchanges is covered by
 * pre-deploy smoke tests; this guards "whether code can still be written in
 * that shape" — ordering constraints especially can only be guarded this way
 * (they aren't some function's return value but the order between
 * statements).
 */
import { describe, expect, test } from 'bun:test';
import {
  functionBody as definitionUnder,
  ENGINE_CONDITIONAL_DIR,
} from './helpers/source-scan';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

const OPTION_ORDER = 'apps/api/src/lib/option-order.ts';
const PUBLISHER = 'apps/engine/src/market-data/publisher.ts';
const API_ENV = 'apps/api/src/lib/env.ts';
const TELEGRAM = 'packages/notifications/src/telegram.ts';

/**
 * Function body from `export async function <name>` to that function's
 * closing `\n}`
 */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

/**
 * The TTL-scan code is located by **definition**, anywhere under
 * apps/engine/src/conditional-orders/ (#1475): it used to be pinned to
 * monitor.ts and sliced "up to the next `private` member", which breaks — or,
 * for the `not.toMatch` checks below, goes vacuously green — the moment the
 * TTL sweeper moves into its own file. `definitionUnder` throws when the
 * definition is missing or ambiguous, and slices by balanced braces, so an
 * unrelated method inserted next to it changes nothing.
 */
function methodBody(name: string): string {
  const body = definitionUnder(ENGINE_CONDITIONAL_DIR, name);
  expect(body.length).toBeGreaterThan(0);
  return body;
}

/**
 * The two cancel branches of the TTL scan. Since #418 per-order handling is
 * extracted into ttlExpireRow / ttlExpireOrphan (to wrap the account's
 * reporting context); the check looks at the combined text of all three, and
 * pins that ttlScan calls both — otherwise deleting one branch's call while
 * leaving the method body would keep this all green.
 */
function ttlScanBranches(): string {
  const scan = methodBody('ttlScan');
  expect(scan).toContain('this.ttlExpireRow(row, account)');
  // Pin only "it's called", not the argument list: #547 added a third
  // argument (whether it's the first attempt)
  expect(scan).toContain('this.ttlExpireOrphan(row, account');
  return [scan, methodBody('ttlExpireRow'), methodBody('ttlExpireOrphan')].join(
    '\n',
  );
}

/** a must appear before b (both must exist) */
function expectOrder(body: string, a: string, b: string): void {
  const ia = body.indexOf(a);
  const ib = body.indexOf(b);
  expect(ia).toBeGreaterThan(-1);
  expect(ib).toBeGreaterThan(-1);
  expect(ia).toBeLessThan(ib);
}

/**
 * ① The only path to "protection legs silently vanish": after a
 * limit-executed stop-loss triggers it places a GTC limit sell, and the leg
 * settles as done as soon as the exchange accepts; if that order goes
 * unfilled for 30 minutes (most common in a sharp drop) and the TTL scan
 * cancels it as expired, the position has no protection left and no path
 * ever comes back to re-place it.
 */
describe('after TTL cancels the sell order placed by a protection leg, the leg must be put back under monitoring', () => {
  test('both cancel branches of ttlScan call rearmAfterLegExpired', () => {
    const scan = ttlScanBranches();
    // The batch with exchange order ids + the orphan batch (order-id
    // writeback lost)
    expect(scan.split('rearmAfterLegExpired(row)').length - 1).toBe(2);
    // Revive only if "it really was canceled": 'gone' can't tell "filled"
    // from "never existed on the exchange", and in the former case the
    // protection has already landed, so reviving would close twice. Both
    // branches must be **the same gate**: canceled / canceled_unverified
    // (canceled, fill quantity not read) revive, gone* never does. This used
    // to count `result === 'canceled'`; since #539 the no-order-id path also
    // has five outcomes, and a separate "clear throttle only when settled"
    // check uses the same substring, so the count no longer equals "the
    // revive gate"
    const gate =
      /if \(result === 'canceled' \|\| result === 'canceled_unverified'\) \{\s*await this\.rearmAfterLegExpired\(row\);/g;
    expect(scan.match(gate)?.length).toBe(2);
    expect(scan).not.toMatch(
      /'gone[a-z_]*'[^\n]*\)\s*\{?\s*await this\.rearmAfterLegExpired/,
    );
  });

  test('both cancel branches send the expiry notification, judged by whether it was closed out rather than whether this round canceled it', () => {
    const scan = ttlScanBranches();
    // The batch with exchange order ids + the orphan batch (order-id
    // writeback lost): miss either and users of that kind of order never get
    // "your resting order was canceled"
    expect(scan.split('notifyTtlExpired(row, account)').length - 1).toBe(2);
    /*
     * **Must not hang off `result === 'canceled'`**: when the cancel succeeds
     * but the read-back fails, the row stays in flight and only truly settles
     * when the next scan hits OrderGone, whose return value is 'gone'. If
     * both places hung off canceled, that order's user would get not a word
     * (2026-09-18 re-review). Truth is decided by the terminal state re-read
     * inside notifyTtlExpired; here we only pin that the gate must not be
     * tightened again.
     */
    expect(
      scan.split("if (result !== 'failed') await this.notifyTtlExpired")
        .length - 1,
    ).toBe(2);
    // Two reasons it can't settle × two branches: account not active, cancel
    // repeatedly rejected by the exchange. Miss any one and that kind of
    // broken promise leaves only a warn line nobody watching [ALERT] sees.
    // The check ignores argument layout: `biome` folds long arguments onto
    // multiple lines by line width
    expect(scan.split('this.warnTtlStuck(').length - 1).toBe(4);
    expect(scan).toContain("'cancel_failed'");
  });

  test('expiry notifications are sent only for orders of the user, judged by conditionalOrderId rather than origin', () => {
    const fn = methodBody('notifyTtlExpired');
    /*
     * None of engine's own insert(orders) sites write origin; they take
     * .default('user'), so judging by origin would announce every internal
     * protection leg as a user order (api's toActivityOrder likewise derives
     * engine from conditional_order_id).
     */
    expect(fn).toContain('row.conditionalOrderId');
    /*
     * When the cancel succeeds but the read-back fails, cancelLocalOrder
     * deliberately doesn't write a terminal state and leaves the row for the
     * next round; notifying "已撤销" (canceled) at that moment is jumping the
     * gun — so the check is **the stored row's terminal state**. `canceled`
     * must be accepted too: it's the value the path above writes back in its
     * second round from the exchange's real terminal state. filled /
     * rejected must never get in: an order that happens to fill right at
     * expiry takes the same gone path, and telling it "剩余已自动撤销"
     * (remainder auto-canceled) would be wrong.
     */
    expect(fn).toContain("settled?.status !== 'expired'");
    expect(fn).toContain("settled?.status !== 'canceled'");
    expect(fn).not.toContain("=== 'filled'");
    // Order events take the environment frozen at placement, not the
    // account row's current value (a rebind flips it)
    expect(fn).toContain('simulated: row.simulated');
  });

  test('revival CASes rows that are done, and switches the clientOrderId generation', () => {
    const fn = methodBody('rearmAfterLegExpired');
    // User-canceled (canceled) / truly failed (failed) / expired (expired)
    // are never revived
    expect(fn).toContain("eq(conditionalOrders.status, 'done')");
    // A stale revision must not overwrite a conclusion just written elsewhere
    expect(fn).toContain('eq(conditionalOrders.revision, leg.revision)');
    // Without +1 on the generation, the executor treats the re-place as the
    // same attempt (existing branch) and never sends a new order
    expect(fn).toContain('attempts: (leg.state?.attempts ?? 0) + 1');
    // An event where "protection should have taken effect but didn't fill"
    // must be visible to ops
    expect(fn).toContain('[ALERT][monitor] protection order expired unfilled');
  });
});

/**
 * ② Market/status feeds never rebuild after dying: the subscription handle
 * stays in stops/dynamicFeeds/optionFeeds, the demand scan takes that as
 * "already subscribed", and the channel gets not one byte until the process
 * restarts. Worse, the circuit-breaker flag gets renewed indefinitely by the
 * timer with a stale disconnected snapshot.
 */
describe('every upstream subscription of the publisher must self-heal after the stream breaks', () => {
  test('pump takes a subscription **factory**, and the rebuild loop has backoff', async () => {
    const src = await read(PUBLISHER);
    expect(src).toContain('private pump<T>(create: () => Subscription<T>');
    expect(src).toContain('private resilientPump<T>(');
    // Rebuild on both normal end (peer closed) and abnormal end — catching
    // only exceptions is where the original implementation leaked
    expect(src).toContain('[ALERT][publisher] feed ended');
    expect(src).toContain('[ALERT][publisher] feed died');
    // The backoff policy is shared with price-bus; don't write a separate one
    expect(src).toContain("import { reconnectDelayMs } from './price-bus'");
  });

  test('call sites always pass a factory; no leftover "pass a subscription instance" form', async () => {
    const src = await read(PUBLISHER);
    // The four sites: watchTickers / watchOrderBook / watchOptionQuotes /
    // watchStatus
    for (const call of [
      'watchTickers([ref])',
      // Depth is per exchange (bookDepthFor); the assertion only checks the
      // call itself
      'watchOrderBook(',
      'watchOptionQuotes(',
      'watchStatus()',
    ]) {
      const i = src.indexOf(call);
      expect(i).toBeGreaterThan(-1);
      // The nearest `() =>` before the call must be in the same pump argument
      // (rough check: an arrow within the preceding 120 chars)
      expect(src.slice(Math.max(0, i - 120), i)).toContain('() =>');
    }
  });

  test('when the status stream breaks, stop renewing the circuit-breaker marker instead of keeping it alive on a stale snapshot', async () => {
    const src = await read(PUBLISHER);
    // The renewal timer reads the lastStatus snapshot; a feed dying on
    // disconnected keeps the circuit breaker lit forever
    expect(src).toContain('this.lastStatus.delete(exchange)');
    // Once renewal stops the key expires on its own within ≤30s, and
    // api/engine fail open as "no engine online"
    expect(src).toContain('STATUS_KEY_TTL_S');
  });
});

/**
 * ③ The two iron rules of option-side idempotency, aligned with perps: the
 * replay check must come before every validation that **can fail for
 * external reasons**, and before every **irreversible exchange write**.
 */
describe('idempotent replay comes first on the three option write paths', () => {
  test('simple mode: the replay check runs before the "one card one order" precheck and the circuit breaker', async () => {
    const src = await read(OPTION_ORDER);
    const body = functionBody(src, 'placeNoviceOptionOrder');
    // The audit_already_used precheck is triggered precisely by **the first
    // order itself**: not putting replay first = a retry with an idempotency
    // key gets 422 100% of the time, while the first order may already have
    // filled
    expectOrder(
      body,
      'replayIfAlreadyPlaced',
      "fail(422, 'audit_already_used')",
    );
    expectOrder(body, 'replayIfAlreadyPlaced', 'marketCircuitOpen');
  });

  test('pro mode: the replay check runs before the circuit breaker, on-chain validation and STP clearing', async () => {
    const src = await read(OPTION_ORDER);
    const body = functionBody(src, 'placeProOptionOrder');
    expectOrder(body, 'replayIfAlreadyPlaced', 'marketCircuitOpen');
    expectOrder(body, 'replayIfAlreadyPlaced', 'getOptionChain');
    // runStpPreflight really cancels the user's resting orders with no
    // recovery: a same-key retry running it a second time would cancel
    // another round of orders placed between the two requests
    expectOrder(body, 'replayIfAlreadyPlaced', 'runStpPreflight');
    // Plan orders don't write orders rows; their idempotency ledger is
    // conditional_orders.client_ref
    expectOrder(body, 'replayEntryConditional', 'marketCircuitOpen');
    expectOrder(body, 'replayEntryConditional({', 'createEntryConditional({');
  });

  test('close: the replay check runs before taking the lock and canceling conflicting orders', async () => {
    const src = await read(OPTION_ORDER);
    const body = functionBody(src, 'closeOptionPosition');
    // After a full close succeeds the position is zero, and a retry entering
    // doClose gets 422 no_position — the wrong answer: the first order did
    // fill, and the caller wants its ack
    expectOrder(body, 'replayIfAlreadyPlaced', 'withLock');
    // With replay first, a retry never reaches the irreversible
    // cancel-conflicting-orders step in doClose
    expect(body).not.toContain('await cancelCloseConflicts(');
    expect(body).not.toContain('await withTimeout(client.getPositions(');
  });

  test('replay comparison relies only on the digest, no longer reading from exec (all three paths share one precheck)', async () => {
    const src = await read(OPTION_ORDER);
    expect(src).toContain('async function replayIfAlreadyPlaced(');
    // Same key with a different payload must be an explicit 409, not
    // silently returning the old order's ack
    expect(src).toContain("fail(409, 'idempotency_conflict')");
  });
});

/**
 * ④ The Telegram webhook's secret token: that path is deliberately
 * unauthenticated (Telegram can't carry a Privy token), so the secret is its
 * only proof of authenticity. With it empty, anyone could craft an update
 * body impersonating a chat and send /stop to unbind someone else.
 */
describe('webhook form missing a secret must fail closed', () => {
  test('api rejects "URL configured without a secret" at startup', async () => {
    const src = await read(API_ENV);
    expect(src).toContain('TELEGRAM_WEBHOOK_SECRET_TOKEN');
    expect(src).toContain('TELEGRAM_WEBHOOK_URL');
    // The check deliberately ignores NODE_ENV: running the webhook form
    // locally also exposes an unauthenticated endpoint to the internet
    const refine = src.slice(src.indexOf('.superRefine('));
    const guard = refine.slice(refine.indexOf('e.TELEGRAM_BOT_TOKEN'));
    expect(guard).toContain('!e.TELEGRAM_WEBHOOK_SECRET_TOKEN');
    expect(refine.indexOf('e.TELEGRAM_BOT_TOKEN')).toBeLessThan(
      refine.indexOf("if (e.NODE_ENV !== 'production') return;"),
    );
  });

  test('the notifications package blocks it too (engine/jobs do not go through the api schema)', async () => {
    const src = await read(TELEGRAM);
    const fn = src.slice(
      src.indexOf('export async function startTelegramInbound('),
    );
    expectOrder(fn, '!config.webhookSecret', 'buildChat(mode)');
    expect(fn).toContain('TELEGRAM_WEBHOOK_SECRET_TOKEN is required');
  });
});
