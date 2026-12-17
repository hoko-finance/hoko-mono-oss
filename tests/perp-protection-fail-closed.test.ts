/**
 * **"Fake protection" guardrails** for the perp protection path (static
 * source reads + pure-function behavior, no DB).
 *
 * The shared shape of this batch: delete any of them and everything still
 * compiles, logs gain not a word, and the ack and panel still show
 * "已设置止盈止损" (TP/SL set) — **while the legs actually monitored are zero,
 * or on the wrong side**. They only surface the moment the user really
 * needs that protection, when there's no room left to fix anything.
 *
 * Same approach as `tests/tpsl-race-guards.test.ts` (mechanized review
 * checks), scoped to perp attach / platform-side execution. Each corresponds
 * to a real round of rework, with the consequence spelled out in its
 * comment.
 */
import { describe, expect, test } from 'bun:test';
import {
  isLiveLegStatus,
  LIVE_LEG_STATUSES,
} from '../packages/tpsl-domain/src/amend';
import {
  API_LIB_DIR,
  dirSource,
  ENGINE_CONDITIONAL_DIR,
  functionBody,
} from './helpers/source-scan';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

/**
 * Code shapes appearing in comments don't count as "still written in code".
 * Many checks in this file are "a certain shape must not reappear", and the
 * fix itself usually **quotes** that shape in a comment to explain why it
 * mustn't be written that way — without stripping comments, every fix would
 * fail its own guardrail.
 */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const POSITION_TPSL = 'apps/api/src/lib/perp-position-tpsl.ts';

/**
 * The criterion "the leg is still protecting the position" exists in one
 * place only.
 *
 * This triple used to be written out in six places. **Missing the filter
 * errors nowhere**: drop one layer and `canceled` old legs count as live
 * protection — after the user cancels protection and re-attaches with the
 * same template, the attach returns `ok:true` as is with the old legs' ids,
 * the panel shows "监控中" (monitoring), and in fact zero legs are monitored.
 */
describe('the in-flight leg criterion has a single source', () => {
  test('exactly the three in-flight statuses, no more, no fewer', () => {
    expect([...LIVE_LEG_STATUSES]).toEqual(['pending', 'active', 'triggered']);
    // triggered is the one that must not be missed: already crossed, child
    // in flight or about to be sent; misjudging it places a whole second set
    expect(isLiveLegStatus('triggered')).toBe(true);
    for (const terminal of ['done', 'canceled', 'failed', 'expired']) {
      expect(
        isLiveLegStatus(terminal),
        `${terminal} 被当成在途 = 拿一条早就死掉的腿冒充活保护`,
      ).toBe(false);
    }
  });

  /*
   * engine is checked as a **directory** (every non-test source under
   * conditional-orders/), not monitor.ts by name (#1475): the breakeven sweep
   * is being moved into a sibling file, and a hand-copied triple there must
   * not escape this check.
   */
  test.each([
    ['apps/api/src/lib/perp-activity.ts', '面板：仓位行上的保护腿'],
    [`${ENGINE_CONDITIONAL_DIR}/**`, 'engine：巡库与保本扫描'],
  ])('%s no longer keeps its own copy of the triple', async (rel) => {
    const src = rel.endsWith('/**')
      ? dirSource(ENGINE_CONDITIONAL_DIR, { stripComments: true })
      : code(await read(rel));
    expect(src.length).toBeGreaterThan(0);
    expect(
      src.includes("'pending', 'active', 'triggered'"),
      `${rel} 里又出现了手抄的在途状态三元组。抄一份就多一处会漂移的判据，` +
        '而漂移的方向恒是「少过滤一个状态」——那正是假保护的来源。' +
        '请用 @hoko/tpsl-domain 的 LIVE_LEG_STATUSES / isLiveLegStatus。',
    ).toBe(false);
    expect(src).toMatch(/LIVE_LEG_STATUSES|isLiveLegStatus/);
  });
});

/**
 * Don't place if the conversion inputs are incomplete.
 * `alignTriggerAwayFromAnchor` **returns the unaligned price as is** when
 * `tick <= 0`, so one hiccup fetching instruments degrades the whole batch of
 * protection lines to unaligned prices: on the native carrier they go to the
 * exchange (at best rejected, at worst rounded to the nearest tick across to
 * the other side of the anchor — a long's stop-loss lands above the entry
 * price and triggers as soon as it's placed); on the platform carrier, a
 * line meant to be farther from the anchor lands closer. Same iron rule as
 * "no mark price → tpsl_anchor_unavailable".
 */
describe('protection set: rejects the whole request when contract metadata is unavailable', () => {
  // Held on the per-lot attach until it was removed (#1489); the protection
  // set is the path that places position protection now
  test('the protection set never falls back with tickSize ?? 0', async () => {
    const src = code(await read('apps/api/src/lib/perp-protection-set.ts'));
    expect(
      src.includes('meta?.tickSize ?? 0'),
      '保护集又回到了 tick=0 的静默降级：保护线不再对齐，且没人知道',
    ).toBe(false);
    expect(src).toContain("fail(422, 'instrument_meta_unavailable')");
  });

  test('the frontend has matching copy (otherwise users only see an English error code)', async () => {
    const src = await read('apps/web/src/lib/perp-orders.ts');
    expect(src).toContain('instrument_meta_unavailable:');
  });
});

/**
 * engine close: a missing position side must not default.
 *
 * `positionSide` was introduced in the same commit as perp platform-side
 * conditional orders, and both creating sites write it unconditionally — the
 * default branch has been dead since the day it landed. But if it ever comes
 * alive (dirty data / a new creating site forgetting it), the cost is
 * handling a short position with long semantics: closeSide reversed and
 * position selection filtered by long; the best outcome is no position found
 * → soft failures exhausted → quietly settled as `position_gone`, and the
 * user's short protection vanishes into thin air.
 */
describe('engine perp close: missing side fails closed', () => {
  test('the perp close no longer defaults to long', async () => {
    // Located by definition anywhere under conditional-orders/ (#1475), the
    // whole body rather than a fixed window from its start in executor.ts.
    // Since #1490 the side is resolved by the perp profile's hook
    // (perpResolveSides) and the one skeleton (placeClose) halts on it
    const body = code(functionBody(ENGINE_CONDITIONAL_DIR, 'perpResolveSides'));
    expect(
      /positionSide[\s\S]{0,120}: \('long' as const\)/.test(body),
      '方向缺失又回到了「按 long 猜」：空头仓会被判成没有仓位、保护静默消失',
    ).toBe(false);
    expect(body).toContain("error: 'position_side_missing'");
    // A parameter error: retrying won't change it, so it must be written as
    // failed to make noise, not disguised as position_gone
    expect(body).toMatch(/retriable: false,\s*error: 'position_side_missing'/);
    // The perp profile really uses this hook, and the skeleton returns its
    // halt before building a client or looking anything up
    const perpFile = code(
      await read('apps/engine/src/conditional-orders/market-profiles/perp.ts'),
    );
    const profileAt = perpFile.indexOf('export const perpProfile');
    expect(profileAt).toBeGreaterThan(-1);
    expect(perpFile.slice(profileAt)).toContain(
      'resolveSides: perpResolveSides,',
    );
    const skeleton = code(functionBody(ENGINE_CONDITIONAL_DIR, 'placeClose'));
    const resolve = skeleton.indexOf('profile.resolveSides(row)');
    expect(resolve).toBeGreaterThan(-1);
    expect(skeleton.slice(resolve)).toMatch(
      /^profile\.resolveSides\(row\);\s*if \(isHalt\(sides\)\) return sides\.halt;\s*const client = this\.closeClientFor\(account\);/,
    );
  });
});

/**
 * Conditional orders' limit close price: tick rounding must be
 * **directional**.
 *
 * This price is deliberately conceded toward the easier-to-fill side (the
 * established semantics of `limitPriceFromOffsetPct`). The adapter's default
 * round-to-nearest pulls it back by half a tick; when the concession is
 * smaller than one tick the whole concession is erased — the limit stop sits
 * back on the trigger price, doesn't fill in a falling market, protection
 * evaporates at TTL expiry, while the panel shows "已设置止损" (stop-loss set)
 * throughout.
 */
describe('conditional order limit close: the concession direction is not eaten by rounding', () => {
  test('placePerpCloseOrder passes priceRounding with the direction on the same side as the concession', async () => {
    // Located by definition anywhere under conditional-orders/ (#1475)
    const body = functionBody(ENGINE_CONDITIONAL_DIR, 'placePerpCloseOrder');
    expect(
      body.includes('priceRounding'),
      '限价平仓价按 adapter 缺省就近取整：小于一个 tick 的让价会被整个抹掉',
    ).toBe(true);
    // Sell to close long concedes downward → floor; buy to close short
    // concedes upward → ceil. The reverse means "harder to fill"
    expect(body).toMatch(/order\.side === 'sell' \? 'down' : 'up'/);
  });
});

/**
 * Scope and settlement of bulk cancel ("全部撤销" (cancel all)).
 *
 * This path touches 20~40 real protection orders at once, and both kinds of
 * error are silent:
 * - **Scope widening**: a cleanup script once did "cancel all in-flight
 *   orders of the account", and wrongly canceled orders the user placed
 *   themselves in the exchange app. This must enumerate by (account,
 *   contract, side), with no dimension dropped.
 * - **Silent truncation**: hitting the per-call cap/time budget yet
 *   returning an all-green ack, so the user thinks it's cleared while
 *   several protections still hang on the position — and they go place a new
 *   set, stacking a double close.
 */
describe('position protection batch cancel: narrowed scope + truncation reported truthfully', () => {
  const sweepBody = async (): Promise<string> => {
    // Located by definition anywhere under apps/api/src/lib (#1475), sliced
    // by balanced braces rather than "up to cancelOneProtectionLeg"
    return code(functionBody(API_LIB_DIR, 'cancelAllPerpPositionTpsl'));
  };

  test('all three carriers fetch by (account, contract, side), not the whole account', async () => {
    const body = await sweepBody();
    // Plan-order legs: a three-part key, with both symbol and side in it
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts the literal shape of that template string in the source
    expect(body).toContain('`${account.id}:${args.symbol}:${side}`');
    // Platform legs: the same key generator (the four-part key also carries
    // margin mode; don't write another copy here)
    expect(body).toMatch(
      /platformTpslKey\(\s*account\.id,\s*args\.symbol,\s*side,/,
    );
    // Exchange-side order-attached protection: filter by both symbol and side
    // (net mode doesn't return side; only then is it taken as "the one
    // position on this contract")
    expect(body).toContain('g.symbol !== args.symbol');
    expect(body).toContain('g.positionSide !== side');
    // The scope never widens to "all in-flight orders of this account"
    for (const forbidden of [
      'cancelAllOrders',
      'cancelAllConditionalOrders',
      'getOpenOrders(',
    ]) {
      expect(
        body.includes(forbidden),
        `批量撤销扩大到了 ${forbidden}：会撤掉用户在交易所 App 里自己挂的单`,
      ).toBe(false);
    }
  });

  test('the whole batch runs inside the close lock and renews by elapsed time', async () => {
    const body = await sweepBody();
    expect(body).toContain('withRequiredLock(');
    expect(body).toContain('closeLockKey(account.id, args.symbol)');
    // Each cancel has its own upstream timeout; "renew every N items" crosses
    // the TTL after a few slow ones
    expect(body).toContain('lockRenewer(');
  });

  test('a single failure does not abort the batch (each goes into the ack, no throw, no return)', async () => {
    const body = await sweepBody();
    // Every item's result is pushed into items; a failure is item.ok=false,
    // not a whole-request failure
    expect(body).toMatch(/items\.push\(\s*await cancelOneProtectionLeg\(/);
    // Look at the loop body only: the `throw e` in the outer catch is
    // intentional (non-lock exceptions go to the route's onError for fallback
    // and reporting), and it isn't in the loop
    const loopStart = body.indexOf('for (const [i, task] of');
    expect(loopStart).toBeGreaterThan(-1);
    const loop = body.slice(loopStart, body.indexOf('return {', loopStart));
    expect(
      /throw /.test(loop),
      '循环里抛异常 = 一条腿撤不掉就丢掉其余全部结果，用户不知道撤到了哪里',
    ).toBe(false);
  });

  test('both the cap and the time budget set truncated, and the route declares it truthfully', async () => {
    const body = await sweepBody();
    expect(body).toContain('CANCEL_ALL_MAX_LEGS');
    expect(body).toContain('CANCEL_ALL_BUDGET_MS');
    // All three causes must feed the same truncated: cap truncation, time
    // budget, and a failed read of the exchange-side part (unreadable means
    // "there may be more", not an all-green ack)
    expect(body).toMatch(/truncated \|\|\s*budgetExceeded \|\|/);
    expect(body).toContain('attachedReadFailed');
    const route = await read('apps/api/src/routes/perps.ts');
    expect(route).toContain("path: '/positions/tpsl/cancel-all'");
    expect(route).toContain('truncated=true');
  });

  /**
   * The frontend half (since #958): the dialog no longer has a "全部撤销"
   * (cancel all) button — deleting all legs in the protection-set editor and
   * confirming once is **one** `PUT /perps/positions/protection` request
   * (likewise counted once for rate limiting, likewise run inside the close
   * lock), with per-item acks annotated in place in the editor. This pins
   * "the editor goes through that one request only", so it doesn't go back
   * to per-item cancels (hitting rate limits, position naked halfway through
   * canceling; see above).
   */
  test('frontend cancels multiple in one request: the editor calls only the protection set endpoint', async () => {
    const pane = await read(
      'apps/web/src/components/tpsl/perp-protection-set-pane.tsx',
    );
    expect(pane).toContain('useSetPerpProtection');
    expect(pane).not.toContain('useCancelPerpPositionTpsl');
    expect(pane).not.toContain('useCancelTriggerOrder');
    const src = await read('apps/web/src/lib/perp-orders.ts');
    expect(src).toContain('api.perps.positions.protection.$put');
  });
});

/**
 * Native position-leg amend (`amendPerpPositionTpsl`): the "triggers as soon
 * as placed" checks. (This block also held the per-lot attach's lot-count
 * preview checks until the attach and its preview were removed in #1489.)
 */
describe('native position-leg amend: line-crossing checks', () => {
  /**
   * The reference price for "triggers as soon as placed" must be **taken per
   * leg**.
   *
   * Two legs can switch to different sources in one submission
   * (PerpRowTpslAmendDialog submits tp + sl at once); sharing one reference
   * price = measuring the stop-loss with the take-profit's ruler. Mark and
   * last price differ by dozens of points in fast markets, enough to reject a
   * valid trigger price as "triggers as soon as placed", or conversely let
   * through one that really would trigger immediately — the latter closes on
   * the next round after landing, while the ack is 200.
   *
   * Delete this shape and it still compiles with not a word more in the
   * logs; it only surfaces the one time the two legs' sources differ.
   */
  test('direction validation reference prices are taken per leg, not merging the sources of the two legs into one', async () => {
    const src = code(await read(POSITION_TPSL));
    const fn = src.slice(
      src.indexOf('export async function amendPerpPositionTpsl'),
    );
    // Two independent reference prices, each feeding its own side
    expect(fn).toMatch(/const \[tpRefRaw, slRefRaw\] = await Promise\.all\(/);
    expect(fn).toContain('refFor(tp, args.takeProfitTriggerSource)');
    expect(fn).toContain('refFor(sl, args.stopLossTriggerSource)');
    // TP may only be judged by tpRef, SL only by slRef
    expect(fn).toMatch(/Number\(tpCheck\) > tpRef !== long/);
    expect(fn).toMatch(/Number\(slCheck\) < slRef !== long/);
    expect(
      /takeProfitTriggerSource\s*\?\?\s*args\.stopLossTriggerSource/.test(fn),
      '两条腿的源被合成了一个参照价：源不同时，其中一条腿会被拿另一条的尺子量',
    ).toBe(false);
  });

  /**
   * **Switching only the trigger price source** must also re-check "triggers
   * as soon as placed".
   *
   * This gate used to hang entirely on `tpNext !== undefined`, and tpNext is
   * the request's new trigger price — when only the source changes it's
   * undefined and the check doesn't run at all. The existing trigger price
   * was approved on the **old** track, and the two tracks differ by basis and
   * stablecoin premium; a long stop-loss at 2380 on the last track with price
   * at 2385: if the index is 2378 at the moment of switching to index price,
   * the exchange triggers on acceptance, and the user, who only wanted to
   * change the judging basis, eats a market close.
   *
   * The platform-monitored leg path has long had this gate (tpsl-amend's
   * legRefPrice takes nextSource); this pins the shape after the native-leg
   * side caught up.
   */
  test('changing only the source still re-checks line crossing against the new source: the price checked falls back to the current one on the leg', async () => {
    const src = code(await read(POSITION_TPSL));
    const fn = src.slice(
      src.indexOf('export async function amendPerpPositionTpsl'),
    );
    // With no new price, fall back to the leg's existing trigger price, and
    // **only when the source really changed**
    expect(fn).toMatch(
      /const tpCheck =\s*tpNext \?\? \(tpSrc !== undefined \? tp\?\.triggerPrice : undefined\)/,
    );
    expect(fn).toMatch(
      /const slCheck =\s*slNext \?\? \(slSrc !== undefined \? sl\?\.triggerPrice : undefined\)/,
    );
    // The source-change flag must be computed **before** the side check,
    // otherwise the fallback criterion can't see it
    expect(fn.indexOf('const tpSrc = legSrc(')).toBeLessThan(
      fn.indexOf('const tpCheck ='),
    );
    // Check only, don't modify: the alignment section still only handles new
    // prices the user actually gave this time
    expect(fn).toMatch(/tpNext !== undefined && tpRef !== undefined/);
    expect(fn).toMatch(/slNext !== undefined && slRef !== undefined/);
    // "This leg was named" must count a source change, otherwise a missing
    // leg returns no_changes
    expect(fn).toContain('args.takeProfitTriggerSource !== undefined;');
    expect(fn).toContain('args.stopLossTriggerSource !== undefined;');
  });
});
