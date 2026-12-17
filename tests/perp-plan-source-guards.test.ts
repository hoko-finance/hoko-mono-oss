/**
 * Source-text guards for the perp plan-order paths (apps/api/src/lib).
 *
 * Moved here from apps/api/src/lib/perp-plan.test.ts (#1475): they locate
 * functions by definition anywhere under apps/api/src/lib via
 * tests/helpers/source-scan, and an app test importing from the tests
 * workspace would make ci-affected treat api as depending on it. Cross-file
 * source guards belong in the root tests/ anyway. Comments and intent are
 * unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { API_LIB_DIR, functionBody, sliceFrom } from './helpers/source-scan';

/**
 * Plan order amend: the direction-flip check is **not nested under the tick
 * guard** (re-review 2026-09-02).
 *
 * The placing side (placePerpPlanOrder) decoupled this during the audit H2
 * re-review, but the amend side didn't follow at the time:
 * `triggerDirection` was only assigned in the `meta.tickSize > 0` branch, so
 * with contract metadata lacking a tick it was always undefined and OT-L6's
 * "reject on direction flip" did nothing — a stop-loss moved to the other
 * side of the current price, the exchange inferred the opposite trigger
 * condition from the new position, and since neither the snapshot nor the
 * output carries direction, the frontend couldn't warn.
 *
 * A real run needs a real DB + real market data, which unit tests can't
 * produce; correctness rests entirely on the single condition "when to fetch
 * refPrice", and pinning it statically beats not testing (same basis as the
 * similar group in perp-order.test.ts).
 */
describe('amendPerpPlanOrder: direction check decoupled from the tick guard', () => {
  test.skipIf(PAPER_ONLY_BUILD)(
    'refPrice is fetched when "there is a tick or a ledger intent direction", not on tick alone',
    async () => {
      const fn = sliceFrom(
        functionBody(API_LIB_DIR, 'amendPerpPlanOrder'),
        '  // —— 触发价：定向对齐（与下单同一套',
      );
      expect(fn.length).toBeGreaterThan(0);
      // The guard itself: either condition fetches the price
      expect(fn).toMatch(
        /if \(meta\.tickSize > 0 \|\| amendIntent\?\.triggerDirection\)/,
      );
      // Direction must be assigned inside the guard, after alignment, uniformly
      // (not only in the tick branch)
      expect(fn).toMatch(
        /triggerDirection = aligned > refPrice \? 'risesTo' : 'fallsTo'/,
      );
      // With the tick missing, "trigger price sitting exactly on the current
      // price" must still be blocked
      expect(fn).toMatch(
        /aligned === refPrice[\s\S]{0,80}trigger_price_at_market/,
      );
      // Intended direction mismatch rejects the whole order
      expect(fn).toMatch(
        /const crossed =[\s\S]{0,200}amendIntent\.triggerDirection !== triggerDirection/,
      );
      expect(fn).toMatch(
        /if \(crossed\) return fail\(422, 'trigger_price_crossed'\)/,
      );
    },
  );

  /**
   * **Changing only the trigger price source** must also re-check direction.
   *
   * This gate used to hang entirely on `req.triggerPrice !== undefined` — it
   * didn't run when only the source changed. The three tracks differ by basis
   * and stablecoin premium: a stop-loss resting below the current price on
   * the last-price track, switched to index price at a moment when the index
   * is already below it, makes the exchange infer the opposite trigger
   * condition from "which side of the current price the new trigger is on",
   * and since neither the snapshot nor the output carries direction, the
   * frontend can't warn.
   *
   * The price judged falls back to **the one already on the order** (judge
   * only, don't change: the user didn't ask to move the price, and silently
   * moving it is harder to trace than rejecting), while `newTriggerPrice` is
   * still written only when the user actually gave a new price.
   */
  test.skipIf(PAPER_ONLY_BUILD)(
    'a source-only change still rechecks the direction against the new source, without altering the price',
    async () => {
      const fn = sliceFrom(
        functionBody(API_LIB_DIR, 'amendPerpPlanOrder'),
        '  // —— 触发价：定向对齐（与下单同一套',
      );
      // Without a new price fall back to the order's existing trigger, and only
      // when the source actually changed
      expect(fn).toMatch(
        /const triggerPriceToCheck =\s*req\.triggerPrice \?\?\s*\(newTriggerSource !== undefined \? current\.triggerPrice : undefined\)/,
      );
      // The whole section's entry condition is now this, no longer "only judge
      // when a new price was given"
      expect(fn).toMatch(/if \(triggerPriceToCheck !== undefined\) \{/);
      expect(fn).toMatch(/alignTriggerAway\(\s*Number\(triggerPriceToCheck\)/);
      // The source-only path must be able to reject too
      expect(fn).toMatch(
        /\} else if \(crossed\) \{[\s\S]{0,160}return fail\(422, 'trigger_price_crossed'\)/,
      );
      // But the price doesn't change by a byte: newTriggerPrice is still written
      // only when the user actually gave a new price
      expect(fn).toMatch(
        /if \(req\.triggerPrice !== undefined\) \{[\s\S]{0,200}newTriggerPrice = next/,
      );
    },
  );
});

/**
 * When an amend writes back the snapshot it **must not wholesale overwrite
 * with the live read**.
 *
 * The live read (livePlanOrder) can only build the fields the exchange
 * returns; side / reduce-only / margin mode / multiplier / attached
 * protection legs are all missing — only the local ledger can fill those in.
 * A wholesale overwrite means amending the trigger price once blanks those
 * cells on the row until the next sync round, which users read as "the amend
 * broke my order".
 *
 * As with the group above: a real run needs a real DB + real market data,
 * correctness rests entirely on "what the patch's base is", and pinning it
 * statically beats not testing.
 */
describe('amendPerpPlanOrder: the snapshot write-back keeps locally backfilled fields', () => {
  test('the patch base is the snapshot row overlaid with live values, not current', async () => {
    const call = sliceFrom(
      functionBody(API_LIB_DIR, 'amendPerpPlanOrder'),
      '    const patchBase = ',
      '[audit] perp plan order amended',
    );
    expect(call.length).toBeGreaterThan(0);
    // Base = snapshot row + what the exchange itself says in the live read;
    // fall back to current only when the snapshot is missing
    expect(call).toMatch(
      /const patchBase = snapshot \? \{ \.\.\.snapshot, \.\.\.\(live \?\? \{\}\) \} : current;/,
    );
    // The write-back uses this base, and there's **no** second `...current`
    // overwriting it again
    expect(call).toMatch(/patchPlanSnapshot\([\s\S]{0,120}\.\.\.patchBase,/);
    expect(call).not.toMatch(/\.\.\.current,/);
  });
});

/**
 * Local invariants for amending **attached** TP/SL (amendPerpPlanOrderTpsl).
 *
 * Pinned statically like the two groups above: a real run needs a real DB +
 * real credentials (the exchange-side behavior was confirmed on OKX demo
 * trading by scripts/probe-okx-amend-algos-attach.ts). What's locked here is
 * **the local half** — any of the four going wrong raises no error, it just
 * quietly changes the wrong thing.
 */
describe('amendPerpPlanOrderTpsl: local invariants', () => {
  // Located by definition anywhere under apps/api/src/lib and sliced by
  // balanced braces (#1475) — not "up to cancelPerpPlanOrder", which only
  // holds while the two stay adjacent in perp-plan.ts
  async function fnSource(): Promise<string> {
    return functionBody(API_LIB_DIR, 'amendPerpPlanOrderTpsl');
  }

  test('rejects on insufficient capability instead of degrading to cancel-and-replace', async () => {
    const fn = await fnSource();
    expect(fn).toMatch(
      /capabilities\.conditional\.amendAttachedTpSl[\s\S]{0,120}fail\(422, 'plan_tpsl_amend_not_supported'\)/,
    );
  });

  /**
   * The fallback when the adapter lacks the method must be UnsupportedError
   * (Issue #523): a bare Error is treated by amendFailureOutcome as "outcome
   * unknown", recording an ack_unknown audit for an amend that never went
   * out. Same basis as amendPerpPositionTpsl.
   */
  test('a missing method throws UnsupportedError and is not audited as an unknown outcome', async () => {
    const fn = await fnSource();
    const fallback = fn.slice(
      fn.indexOf('client.amendConditionalAttachedTpsl?.('),
      fn.indexOf('PLACE_TIMEOUT_MS'),
    );
    expect(fallback).toMatch(/Promise\.reject\(\s*new UnsupportedError\(/);
    expect(fallback).not.toMatch(/new Error\(/);
    // The outer layer returns the same code as the capability gate, not a 502
    // upstream fault
    expect(fn).toMatch(
      /e instanceof UnsupportedError\)\s*\{\s*return fail\(422, 'plan_tpsl_amend_not_supported'\)/,
    );
  });

  /**
   * When the live read fails, the target state **must not** be assembled
   * from the local snapshot: the snapshot lacks the legs' trigger source and
   * execution mode, and the assembled version would change "market or limit
   * after trigger" on the user's behalf.
   */
  test('no amend when the exchange side is unreadable (no fallback to the snapshot)', async () => {
    const fn = await fnSource();
    expect(fn).toMatch(
      /if \(!liveRead\.ok\) return fail\(502, 'plan_order_unverifiable'\)/,
    );
    expect(fn).toMatch(/if \(!live\) return fail\(422, 'order_gone'\)/);
  });

  /**
   * Naming a leg this order doesn't have yet = adding it (OKX accepts it,
   * measured). The two things a new leg lacks must be **filled in on the
   * spot** rather than asking the user two more questions on the form: the
   * trigger source follows the other leg / the plan order itself, and
   * execution is always market. Filling them wrong raises no error; it just
   * places protection that triggers on the wrong price source, or rests
   * without filling.
   */
  test('a missing leg is an addition: trigger source follows the other leg, execution is always market', async () => {
    const fn = await fnSource();
    // The "reject if the leg doesn't exist" gate is gone
    expect(fn).not.toMatch(/tpsl_leg_not_found/);
    expect(fn).toMatch(
      /const newLegSource =\s*tp\?\.source \?\? sl\?\.source \?\? live\.request\.trigger\.source/,
    );
    expect(fn).toMatch(/execution: 'market' as const/);
    // A newly added leg always counts as "changed": there's no current value
    // to compare, otherwise no_changes would swallow it
    expect(fn).toMatch(
      /tpNext !== undefined && \(!tp \|\| !unchanged\(tpNext, tp\.triggerPrice\)\)/,
    );
    expect(fn).toMatch(
      /slNext !== undefined && \(!sl \|\| !unchanged\(slNext, sl\.triggerPrice\)\)/,
    );
  });

  /**
   * Deleting legs is still not supported: the request schema only accepts
   * positive trigger prices, and the code shouldn't have a "pass 0 to delete"
   * scheme either
   */
  test('no removals (removing a leg means cancel-and-replace)', async () => {
    const fn = await fnSource();
    expect(fn).not.toMatch(/remove/);
  });

  /**
   * The reference for the direction check is the **fill price after
   * trigger** (tpslAnchorPrice), not the current price — for a plan order
   * "buy when it falls to 90", with the current price at 100 its stop-loss at
   * 88 is below the current price and looks like a TP; measuring against the
   * current price would judge a valid stop invalid and an invalid one valid.
   * The anchor basis must be the same function as the template conversion at
   * order time, otherwise the same leg gets different ranges when placed and
   * when its price is amended.
   */
  test('direction check uses the anchor of the post-trigger fill price, not the current price', async () => {
    const fn = await fnSource();
    expect(fn).toMatch(/const anchor = tpslAnchorPrice\(/);
    expect(fn).not.toMatch(/currentRefPrice|getTicker/);
    expect(fn).toMatch(
      /Number\(tpNext\) > anchor !== long[\s\S]{0,80}tp_trigger_side_invalid/,
    );
    expect(fn).toMatch(
      /Number\(slNext\) < anchor !== long[\s\S]{0,80}sl_trigger_side_invalid/,
    );
  });

  /**
   * The unchanged leg is **echoed as is** (with its trigger source and
   * execution mode), only the trigger price is overridden. Whether sending
   * one leg fewer would clear it has no sample on this endpoint; and "thought
   * I only changed the TP, and the SL vanished" is the most expensive failure
   * on this path.
   */
  test('the unnamed leg is sent back whole, only the trigger price overridden', async () => {
    const fn = await fnSource();
    expect(fn).toMatch(
      /leg\s*\?\s*\{ \.\.\.leg, \.\.\.\(next !== undefined \? \{ triggerPrice: next \} : \{\}\) \}/,
    );
    expect(fn).toMatch(/legPayload\(legOf\(tp, tpNext\), tpNext\)/);
    expect(fn).toMatch(/legPayload\(legOf\(sl, slNext\), slNext\)/);
    expect(fn).toMatch(/tpPayload \? \{ takeProfit: tpPayload \} : \{\}/);
    expect(fn).toMatch(/slPayload \? \{ stopLoss: slPayload \} : \{\}/);
  });
});

/**
 * A plan order placement hitting `DUPLICATE_CLIENT_ORDER_ID` (OKX 51065,
 * #568) must not take the rejected wrap-up: that path marks the ledger final
 * and cancels platform legs — leaving a plan order really resting on the
 * exchange (first send accepted, second hit the key) unprotected from then
 * on. It must be excluded from the `rejected` check and take the ack_unknown
 * exit (legs not canceled; sync reclaims it from the in-flight list).
 * Source-text check: this catch block has no separately callable pure
 * function; "rejected always cancels legs / ack_unknown never does" is
 * guarded by tests/perp-plan-platform-tpsl.test.ts, and this only guards
 * that DUPLICATE isn't counted as rejected.
 */
describe('placePerpPlanOrder: DUPLICATE_CLIENT_ORDER_ID is not a rejection (#568)', () => {
  test('the rejected check explicitly excludes duplicate', async () => {
    const fn = functionBody(API_LIB_DIR, 'placePerpPlanOrder');
    const dupAt = fn.indexOf('const duplicate = isDuplicateClientOrderId(err)');
    const rejectedAt = fn.indexOf('const rejected =');
    expect(dupAt).toBeGreaterThan(-1);
    expect(rejectedAt).toBeGreaterThan(dupAt);
    const rejectedExpr = fn.slice(rejectedAt, fn.indexOf(';', rejectedAt));
    expect(rejectedExpr).toContain('!duplicate &&');
  });
});

/**
 * The ledger intent follows the amend (see amendedPlanIntent in
 * apps/api/src/lib/perp-plan.test.ts for the pure-function half).
 */
describe('amendedPlanIntent: the ledger intent follows the amend (source)', () => {
  test('amendPerpPlanOrder writes the patched intent back to the ledger row', async () => {
    const tail = sliceFrom(
      functionBody(API_LIB_DIR, 'amendPerpPlanOrder'),
      '    const patchBase = ',
      '[audit] perp plan order amended',
    );
    expect(tail).toMatch(/amendedPlanIntent\(amendIntent,/);
    expect(tail).toMatch(
      /\.update\(perpPlanOrderRequests\)[\s\S]{0,80}\.set\(\{ request: nextIntent/,
    );
    // The digest describes the placement request and must stay put
    expect(tail).not.toMatch(/requestDigest/);
  });
});
