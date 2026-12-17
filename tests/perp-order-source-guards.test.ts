/**
 * Source-text guards for the perp order cancel / amend wrap-up paths
 * (apps/api/src/lib).
 *
 * Moved here from apps/api/src/lib/perp-order.test.ts (#1475): they locate
 * functions by definition anywhere under apps/api/src/lib via
 * tests/helpers/source-scan, and an app test importing from the tests
 * workspace would make ci-affected treat api as depending on it. Comments
 * and intent are unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { API_LIB_DIR, functionBody } from './helpers/source-scan';

/**
 * Local wrap-up after a cancel/amend hits "no longer in flight"
 * (settleGonePerpOrder), and local write-back after a successful amend.
 *
 * Running these two paths needs a real DB + real exchange reports, which
 * unit tests can't produce; but correctness rests entirely on a few
 * invariants, and pinning them statically beats not testing (same basis as
 * the group of the same name in option-order.test.ts):
 * ① Query the order before writing back — only a query can answer filled vs
 *    canceled; guessing "can't amend = canceled" would write a filled order
 *    as canceled, and the panel would undercount a position by it;
 * ② Both UPDATEs CAS on the in-flight status set — during the query round
 *    trip, reconciliation / the IOC final-state re-check may already have
 *    written the row's real final state, which must not be reverted;
 * ③ Both the cancel and amend paths must be wired up, or it's half fixed;
 * ④ A successful amend must write back the new price/size: the panel reads
 *    the local snapshot, and without write-back it's "amend succeeded, list
 *    still shows the old price".
 */
describe('settleGonePerpOrder (local terminal settlement after order_gone)', () => {
  test('looks up the order first, then writes back; both UPDATEs carry a CAS on the in-flight status set', async () => {
    const fn = functionBody(API_LIB_DIR, 'settleGonePerpOrder');
    expect(fn.length).toBeGreaterThan(0);
    // ① Query first; the canceled wrap-up only happens in the branch where
    //    the query also reports gone; non-gone query failures never guess
    //    canceled — even if the cancel was accepted (#438)
    expect(fn.indexOf('client.getOrder')).toBeLessThan(
      fn.indexOf("status: 'canceled'"),
    );
    expect(fn).toMatch(
      /const gone = readError instanceof OrderGoneError;\s*if \(!gone\) \{[\s\S]{0,600}?return;\s*\}\s*await db/,
    );
    // Non-gone query failures retry once (the post-cancel re-check is the last
    // chance for the fill quantity to land); gone doesn't retry
    expect(fn).toMatch(/attempt < 2 && !final/);
    expect(fn).toMatch(/if \(e instanceof OrderGoneError\) break;/);
    // ② CAS: the locating condition includes the in-flight status set, shared
    // by both UPDATEs
    expect(fn).toContain('inArray(orders.status, [...OPEN_STATUSES])');
    // Both write-backs share the same CAS condition: one is directly
    // .where(target), the one that found a fill goes through
    // settleOrdersWithFillNotify(target, …) (it reads and writes with the same
    // condition, and notifies fills concurrently)
    expect(
      (fn.match(/\.where\(target\)/g)?.length ?? 0) +
        (fn.match(/settleOrdersWithFillNotify\(\s*target,/g)?.length ?? 0),
    ).toBe(2);
    // Audit L13: the same id across exchanges; the condition must include
    // exchange/marketType
    expect(fn).toContain('eq(orders.exchange, exchange)');
    expect(fn).toContain("eq(orders.marketType, 'perp')");
    // A failed wrap-up must never turn a 422 into a 500
    expect(fn).not.toMatch(/throw /);
  });

  test('both the cancel and amend paths are wired to settlement', async () => {
    const cancel = functionBody(API_LIB_DIR, 'cancelPerpOrder');
    const amend = functionBody(API_LIB_DIR, 'amendPerpOrder');
    for (const fn of [cancel, amend]) {
      expect(fn).toMatch(
        /e instanceof OrderGoneError\) \{[\s\S]{0,240}settleGonePerpOrder\([\s\S]{0,240}return fail\(422, 'order_gone'\)/,
      );
    }
  });

  /**
   * Audit OT-L2: no blind write of canceled after a successful cancel. Partial
   * fills before the cancel can only be obtained by querying the order; a
   * blind write pushes the row out of the in-flight set, reconciliation stops
   * scanning it, and filledQuantity can never be backfilled — engine's
   * platform-side TP/SL legs then wrap up as source_unfilled, leaving the
   * filled part of the position unprotected.
   */
  test('⑤ a successful cancel goes through settleGonePerpOrder (ackedCanceled), no more blind write of canceled', async () => {
    const cancel = functionBody(API_LIB_DIR, 'cancelPerpOrder');
    // Success branch: the cancel call is followed directly by the wrap-up
    // call, with no blind status:'canceled' write in between
    const success = cancel.slice(
      cancel.indexOf('client.cancelOrder'),
      cancel.indexOf('[audit] perp order canceled'),
    );
    expect(success).not.toContain("status: 'canceled'");
    expect(success).toMatch(
      /settleGonePerpOrder\([\s\S]{0,160}\{ ackedCanceled: true \}/,
    );
    // Ack shape unchanged: success is still { ok: true }
    expect(cancel).toContain('return { ok: true };');

    const fn = functionBody(API_LIB_DIR, 'settleGonePerpOrder');
    // Re-check succeeded: final state + fill quantity land together (exactly
    // what the blind write lost)
    expect(fn).toMatch(
      /filledQuantity: final\.filledQuantity,[\s\S]{0,80}avgFillPrice: final\.avgFillPrice/,
    );
    // #438: cancel accepted but the re-check still reports in flight
    // (eventual consistency window) — don't write; leave it to
    // reconciliation. It used to land as canceled with the fill quantity from
    // the stale re-check: in prod an order that had just fully filled was
    // written as canceled/0, and engine promptly canceled its SL leg as
    // source_unfilled
    expect(fn).not.toMatch(/ackedCanceled && stillOpen \? 'canceled'/);
    expect(fn).toMatch(
      /if \(opts\?\.ackedCanceled && stillOpen\) \{[\s\S]{0,300}?return;\s*\}/,
    );
    // Both re-checks failed: likewise only warn, don't write (an accepted
    // cancel doesn't prove zero fill)
    expect(fn).toMatch(
      /if \(!gone\) \{[\s\S]{0,400}?read-back failed twice[\s\S]{0,300}?return;/,
    );
    expect(fn).not.toContain('settling as canceled without fill progress');
  });

  /**
   * Audit OT-L1: an amended price is rounded by side with the same basis as
   * placing/closing (buy floor / sell ceil). Side comes from the local row;
   * with no local row or a read failure the adapter default (nearest) stays,
   * without blocking the amend.
   */
  test('⑥ amend passes priceRounding by the direction of the local row; when the direction is unreadable it is omitted and the amend not blocked', async () => {
    const amend = functionBody(API_LIB_DIR, 'amendPerpOrder');
    // Only price amends need the side (size amends aren't rounded), and the
    // local row is located by the L13 dimensions
    const lookup = amend.slice(
      amend.indexOf('const side = req.newPrice'),
      amend.indexOf('client.amendOrder('),
    );
    expect(lookup).toContain('columns: { side: true }');
    expect(lookup).toContain('eq(orders.exchange, req.exchange)');
    expect(lookup).toContain("eq(orders.marketType, 'perp')");
    expect(lookup).toContain('eq(orders.exchangeOrderId, req.orderId)');
    expect(lookup).toMatch(/\.catch\(\(\) => undefined\)/);
    // Rounding direction uses the same basis as placePerpOrder /
    // closePerpPosition
    expect(amend).toMatch(
      /priceRounding:\s*side === 'buy' \? \('down' as const\) : \('up' as const\)/,
    );
    // The exchange request is sent only after the side is read (not guessed
    // in parallel)
    expect(amend.indexOf('const side = req.newPrice')).toBeLessThan(
      amend.indexOf('client.amendOrder('),
    );
  });

  test('④ a successful amend writes back the new price/size, with exchange/marketType in the write-back condition', async () => {
    const amend = functionBody(API_LIB_DIR, 'amendPerpOrder');
    expect(amend).toContain('{ price: req.newPrice }');
    expect(amend).toContain('{ quantity: req.newQuantity }');
    expect(amend).toContain("eq(orders.marketType, 'perp')");
    expect(amend).toContain('eq(orders.exchange, req.exchange)');
    // Fill progress is reconciliation's job; amend must not touch it (doing so
    // would overwrite fill facts with ack semantics)
    expect(amend).not.toContain('filledQuantity');
    // A failed write-back doesn't swallow the amend result
    expect(amend).toMatch(
      /\.catch\(\(e\) => \{[\s\S]{0,200}amend local sync failed/,
    );
  });
});

/**
 * Local wrap-up after canceling a plan order (dropPlanSnapshot). **Same
 * structure as main orders but a different basis**: the local carrier is the
 * perp_plan_orders snapshot table (no status column → wrap-up deletes the
 * row), while the idempotency ledger perp_plan_order_requests must not be
 * touched at all (deleting it would let a same-key replay place another
 * order).
 */
describe('dropPlanSnapshot (snapshot settlement after a plan order cancel)', () => {
  test('deletes from the snapshot table without touching the idempotency ledger', async () => {
    const fn = functionBody(API_LIB_DIR, 'dropPlanSnapshot');
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).toContain('.delete(perpPlanOrders)');
    // Locating key = this table's unique index, also the cross-account
    // ownership boundary
    expect(fn).toContain(
      'eq(perpPlanOrders.exchangeAccountId, exchangeAccountId)',
    );
    expect(fn).toContain('eq(perpPlanOrders.planOrderId, planOrderId)');
    // The ledger is the idempotency pivot; wrap-up paths must never touch it
    expect(fn).not.toContain('perpPlanOrderRequests');
    // A failed delete must not turn a successful cancel into a failure ack
    expect(fn).not.toMatch(/throw /);
  });

  test('both exits, successful cancel and order_gone, settle (both mean no longer in flight)', async () => {
    const fn = functionBody(API_LIB_DIR, 'cancelPlanOrderWithClient');
    expect(
      fn.match(/dropPlanSnapshot\(exchangeAccountId, planOrderId\)/g),
    ).toHaveLength(2);
    expect(fn).toMatch(
      /e instanceof OrderGoneError\) \{[\s\S]{0,240}dropPlanSnapshot\([\s\S]{0,240}return fail\(422, 'order_gone'\)/,
    );
  });

  /**
   * The two local wrap-ups of a cancel (delete snapshot, dissolve OCO group)
   * have exactly one implementation.
   *
   * Bulk cancel (one position may carry 20–40 per-batch protection orders)
   * needs to reuse **one** client for the whole batch, so the cancel logic was
   * extracted into cancelPlanOrderWithClient. The cost of each path writing
   * its own copy isn't duplication: if the bulk side lacks one
   * `dissolveOcoGroup`, the sync reaper's next round sees "one leg not in
   * flight, one leg still resting" and cancels that sibling leg — which
   * protects a different batch (a recurrence of audit H1).
   */
  test('the single-order entry only forwards and has no separate settlement', async () => {
    const entry = functionBody(API_LIB_DIR, 'cancelPerpPlanOrder');
    expect(entry).toContain('cancelPlanOrderWithClient({');
    expect(entry).not.toContain('dropPlanSnapshot(');
    expect(entry).not.toContain('dissolveOcoGroup(');
  });
});
