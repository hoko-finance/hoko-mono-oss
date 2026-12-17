import { describe, expect, test } from 'bun:test';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
  PermissionError,
} from '@hoko/exchange-adapters';
import type { Order } from '@hoko/schemas';
import {
  blockedSwitchReason,
  confirmPerpIocOutcome,
  leverageFailure,
  leveragePosSide,
  leverageTelemetry,
  perpSideFlatAfterClose,
  planReverseLeg,
  readTakerFeeRate,
  replayCloseConflicts,
  selectPerpCloseConflicts,
  selectPerpClosePosition,
} from './perp-order';

/**
 * The only check on the reverse-position path that "decides whether to open
 * a new position out of thin air". Each case maps to a real bad state:
 * accepted ≠ filled (IOC zero fill / partial fill), the re-check getting no
 * final state (unknown), and last-digit error from decimal conversion.
 */
describe('planReverseLeg (whether to open the reverse leg)', () => {
  test('fully filled: opens the reverse leg', () => {
    expect(planReverseLeg({ attempted: '0.5', filled: '0.5' })).toEqual({
      open: true,
    });
  });

  test('zero fill (IOC canceled by self-trade prevention): not opened, position unchanged', () => {
    expect(planReverseLeg({ attempted: '0.5', filled: '0' })).toEqual({
      open: false,
      reason: 'close_not_filled',
    });
  });

  test('partial fill: not opened; a leftover position plus a new reverse position is the worst outcome', () => {
    expect(planReverseLeg({ attempted: '0.5', filled: '0.3' })).toEqual({
      open: false,
      reason: 'close_partially_filled',
    });
  });

  test('terminal lookup failed (filled size unknown): not opened; better to do less than to add to a position out of nothing', () => {
    expect(planReverseLeg({ attempted: '0.5', filled: undefined })).toEqual({
      open: false,
      reason: 'close_outcome_unknown',
    });
  });

  test('last-digit error from contracts→base conversion does not count as "not fully closed"', () => {
    expect(
      planReverseLeg({ attempted: '0.3', filled: '0.29999999999999993' }),
    ).toEqual({ open: true });
  });

  test('an order-of-magnitude difference is outside the tolerance (0.05 is not 0.5)', () => {
    expect(planReverseLeg({ attempted: '0.5', filled: '0.05' })).toEqual({
      open: false,
      reason: 'close_partially_filled',
    });
  });

  test('non-numeric / zero attempted: treated as unknown, not opened', () => {
    expect(planReverseLeg({ attempted: '0', filled: '0' })).toEqual({
      open: false,
      reason: 'close_outcome_unknown',
    });
    expect(planReverseLeg({ attempted: 'abc', filled: '1' })).toEqual({
      open: false,
      reason: 'close_outcome_unknown',
    });
  });
});

/**
 * Close position selection: when cross/isolated positions coexist on the
 * same contract and side (OKX allows it, our own panel can create it),
 * matching by side alone takes the first one in the exchange's return order
 * — closing the wrong bucket. The check must locate uniquely by (side,
 * margin mode), and reject if it can't, never guessing for the caller.
 */
describe('selectPerpClosePosition (close position selection criteria)', () => {
  const pos = (
    side: 'long' | 'short',
    marginMode: 'cross' | 'isolated' | undefined,
    quantity = '0.5',
  ) =>
    ({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      side,
      quantity,
      entryPrice: '50000',
      markPrice: '50000',
      unrealizedPnl: '0',
      ...(marginMode ? { marginMode } : {}),
      ts: 1,
    }) as Parameters<typeof selectPerpClosePosition>[0][number];

  test('single net-mode position: located uniquely without any hint', () => {
    const r = selectPerpClosePosition([pos('long', 'cross')], {});
    expect(r).toEqual({ ok: true, held: pos('long', 'cross') });
  });

  test('long and short coexisting without positionSide → position_side_required', () => {
    const r = selectPerpClosePosition(
      [pos('long', 'cross'), pos('short', 'cross')],
      {},
    );
    expect(r).toEqual({ ok: false, error: 'position_side_required' });
  });

  test('same-side cross + isolated positions with only side given → margin_mode_required', () => {
    const r = selectPerpClosePosition(
      [pos('long', 'cross'), pos('long', 'isolated')],
      { positionSide: 'long' },
    );
    expect(r).toEqual({ ok: false, error: 'margin_mode_required' });
  });

  test('same-side dual positions + marginMode given → picks the one the user clicked (isolated)', () => {
    const r = selectPerpClosePosition(
      [pos('long', 'cross', '0.1'), pos('long', 'isolated', '0.5')],
      { positionSide: 'long', marginMode: 'isolated' },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.held?.marginMode).toBe('isolated');
      expect(r.held?.quantity).toBe('0.5');
    }
  });

  test('hedge + two margin buckets with four positions: side + marginMode locate one uniquely', () => {
    const rows = [
      pos('long', 'cross'),
      pos('long', 'isolated'),
      pos('short', 'cross'),
      pos('short', 'isolated', '0.2'),
    ];
    const r = selectPerpClosePosition(rows, {
      positionSide: 'short',
      marginMode: 'isolated',
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.held?.quantity).toBe('0.2');
  });

  test('position rows missing marginMode: not filtered by it; multiple rows still rejected (fail-closed)', () => {
    const r = selectPerpClosePosition(
      [pos('long', undefined), pos('long', undefined, '0.2')],
      { positionSide: 'long', marginMode: 'isolated' },
    );
    expect(r).toEqual({ ok: false, error: 'margin_mode_required' });
  });

  test('no matching position: ok but held is empty (upstream takes no_position / idempotent replay)', () => {
    const r = selectPerpClosePosition([pos('short', 'cross')], {
      positionSide: 'long',
    });
    expect(r).toEqual({ ok: true, held: undefined });
  });
});

/**
 * Target filtering for self-trade clearing before a market close
 * (cross-cutting audit A3).
 * This list decides "which resting orders to cancel on the user's behalf" —
 * canceling too many tears down the user's orders, too few lets STP void the
 * close IOC; neither direction is allowed. Native TP/SL / plan orders aren't
 * in getOpenOrders' result (OKX orders-algo-pending / Bitget
 * unfilled-strategy-orders are separate endpoints), so no exemption branch is
 * needed, and there is none.
 */
describe('selectPerpCloseConflicts (selection of orders to clear)', () => {
  const order = (
    symbol: string,
    side: 'buy' | 'sell',
    extra: Partial<Order> = {},
  ): Order => ({
    ref: { exchange: 'okx', marketType: 'perp', symbol },
    orderId: `${symbol}-${side}-${extra.orderId ?? '1'}`,
    clientOrderId: 'clid',
    side,
    type: 'limit',
    price: '100',
    quantity: '1',
    filledQuantity: '0',
    status: 'open',
    reduceOnly: false,
    createdTs: 0,
    updatedTs: 0,
    ...extra,
  });

  test('selects only resting orders on the same contract in the conflicting direction (closing a long = sell IOC, conflicting direction is buy)', () => {
    const open = [
      order('BTC-USDT-PERP', 'buy'), // target
      order('BTC-USDT-PERP', 'sell'), // same side, no conflict
      order('ETH-USDT-PERP', 'buy'), // another contract
    ];
    const picked = selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'buy');
    expect(picked).toHaveLength(1);
    expect(picked[0]?.side).toBe('buy');
    expect(picked[0]?.ref.symbol).toBe('BTC-USDT-PERP');
  });

  test('reduceOnly opposite orders are selected too: STP ignores open/close and voids the IOC on contact anyway', () => {
    const open = [order('BTC-USDT-PERP', 'buy', { reduceOnly: true })];
    expect(selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'buy')).toHaveLength(
      1,
    );
  });

  test('no conflicts gives an empty set: zero clearing actions, no cancel fields in the receipt', () => {
    const open = [order('BTC-USDT-PERP', 'sell')];
    expect(selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'buy')).toEqual([]);
  });

  /**
   * Return order is cancel priority. When the count exceeds
   * CONFLICT_CANCEL_MAX the caller truncates in this order (the critical
   * section must be bounded, or the close lock TTL can't cover it), so "which
   * ones to cancel first" isn't a display matter but a money matter: a close
   * IOC sweeps down from the best level, and leaving the one that's sure to be
   * hit amounts to not clearing at all.
   */
  test('buy conflicts are ordered highest price first (a long-closing sell IOC hits the highest bid first)', () => {
    const open = [
      order('BTC-USDT-PERP', 'buy', { orderId: 'a', price: '100' }),
      order('BTC-USDT-PERP', 'buy', { orderId: 'b', price: '120' }),
      order('BTC-USDT-PERP', 'buy', { orderId: 'c', price: '110' }),
    ];
    expect(
      selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'buy').map(
        (o) => o.price,
      ),
    ).toEqual(['120', '110', '100']);
  });

  test('sell conflicts are ordered lowest price first (a short-closing buy IOC hits the lowest ask first)', () => {
    const open = [
      order('BTC-USDT-PERP', 'sell', { orderId: 'a', price: '120' }),
      order('BTC-USDT-PERP', 'sell', { orderId: 'b', price: '100' }),
    ];
    expect(
      selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'sell').map(
        (o) => o.price,
      ),
    ).toEqual(['100', '120']);
  });

  test('orders without a price sort last; equal prices keep their relative order (stable truncation)', () => {
    const open = [
      order('BTC-USDT-PERP', 'buy', { orderId: 'noPx', price: undefined }),
      order('BTC-USDT-PERP', 'buy', { orderId: 'first', price: '100' }),
      order('BTC-USDT-PERP', 'buy', { orderId: 'second', price: '100' }),
    ];
    expect(
      selectPerpCloseConflicts(open, 'BTC-USDT-PERP', 'buy').map(
        (o) => o.orderId,
      ),
    ).toEqual(['first', 'second', 'noPx']);
  });
});

/**
 * Clearing trace on idempotent replay (audit R11-7). Cancels are **one-shot
 * and irreversible**: the first close already canceled a few opposite
 * resting orders on the user's behalf; if the replay doesn't carry this
 * section, the ack the user gets in flows like "retry after timeout" looks as
 * if nothing was touched, while their resting orders are long gone from the
 * book.
 */
describe('replayCloseConflicts (replay restores the clearing trail)', () => {
  const ref = (exchangeOrderId: string) => ({
    exchangeOrderId,
    price: '100',
  });

  test('the persisted per-order list is reshaped into two fields: "count + list"', () => {
    expect(
      replayCloseConflicts({
        close: true,
        canceledConflicts: [ref('a'), ref('b')],
      }),
    ).toEqual({
      canceledConflicts: 2,
      canceledConflictOrders: [ref('a'), ref('b')],
    });
  });

  test('the incomplete-clearing flag is restored too (prime suspect when an IOC fills zero)', () => {
    expect(
      replayCloseConflicts({
        canceledConflicts: [ref('a')],
        conflictCancelIncomplete: true,
      }),
    ).toEqual({
      canceledConflicts: 1,
      canceledConflictOrders: [ref('a')],
      conflictCancelIncomplete: true,
    });
  });

  test('orders never cleared get no fabricated fields (limit closes do not clear)', () => {
    expect(replayCloseConflicts({ close: true, positionSide: 'long' })).toEqual(
      {},
    );
    expect(replayCloseConflicts(null)).toEqual({});
  });

  test('dirty data in raw is treated as "no trail"; never half-trusted and stitched together', () => {
    expect(replayCloseConflicts({ canceledConflicts: 3 })).toEqual({});
    expect(replayCloseConflicts('not-an-object')).toEqual({});
  });
});

/**
 * IOC final-state re-check (audit R11-4). "Accepted" ≠ "filled"; this
 * function is the only source of filledQuantity in the ack, and the input
 * the reverse-position path uses to decide whether to open the opposite
 * side.
 */
describe('confirmPerpIocOutcome (IOC terminal lookup)', () => {
  const ref = { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' };
  const order = (over: Partial<Order>): Order =>
    ({
      orderId: 'ex-1',
      clientOrderId: 'hk-1',
      ref,
      side: 'sell',
      type: 'market',
      status: 'open',
      quantity: '1',
      filledQuantity: '0',
      ...over,
    }) as Order;
  /** Fake client feeding only getOrder: this function touches nothing else */
  const client = (...states: Order[]) => {
    let i = 0;
    return {
      getOrder: async () => states[Math.min(i++, states.length - 1)] as Order,
    } as unknown as Parameters<typeof confirmPerpIocOutcome>[0];
  };
  const call = (c: Parameters<typeof confirmPerpIocOutcome>[0]) =>
    confirmPerpIocOutcome(c, ref as never, 'ex-1');

  test('terminal on first lookup: returns immediately without retrying', async () => {
    const o = await call(
      client(order({ status: 'filled', filledQuantity: '1' })),
    );
    expect(o?.status).toBe('filled');
  });

  test('remainder canceled after a partial fill (canceled): accepted normally', async () => {
    const o = await call(
      client(order({ status: 'canceled', filledQuantity: '0.4' })),
    );
    expect(o?.filledQuantity).toBe('0.4');
  });

  /**
   * Exchanges record "partial fill + remainder canceled" differently: some
   * converge to canceled, some stop at partially_filled. The stopping kind
   * used to retry until exhausted and return null, so **filledQuantity
   * didn't appear** in the ack — the user saw "an order that actually closed
   * part of the position, with an empty fill quantity".
   */
  test('terminal state stuck at partiallyFilled: after retries are exhausted, reports the filled size truthfully instead of dropping it as unknown', async () => {
    const o = await call(
      client(order({ status: 'partiallyFilled', filledQuantity: '0.4' })),
    );
    expect(o?.status).toBe('partiallyFilled');
    expect(o?.filledQuantity).toBe('0.4');
    // The reverse-position path rejects opening the opposite side on this
    // basis, with a more accurate reason than "unknown"
    expect(
      planReverseLeg({ attempted: '1', filled: o?.filledQuantity }),
    ).toEqual({ open: false, reason: 'close_partially_filled' });
  });

  test('a mid-matching partiallyFilled is not accepted as terminal (would underreport the filled size)', async () => {
    const o = await call(
      client(
        order({ status: 'partiallyFilled', filledQuantity: '0.4' }),
        order({ status: 'filled', filledQuantity: '1' }),
      ),
    );
    expect(o?.status).toBe('filled');
    expect(o?.filledQuantity).toBe('1');
  });

  test('lookup throws: returns null (unknown), never inventing a filled size', async () => {
    const c = {
      getOrder: async () => {
        throw new Error('timeout');
      },
    } as unknown as Parameters<typeof confirmPerpIocOutcome>[0];
    expect(await call(c)).toBeNull();
  });

  test('always in flight (open): still unknown', async () => {
    expect(await call(client(order({ status: 'open' })))).toBeNull();
  });
});

/**
 * Failure exit of account mode switching. Both codes the exchange gives at
 * this step (51070 switch conditions not met, 59134 close positions the new
 * mode doesn't support first) are business conditions **the user can resolve
 * themselves**, already normalized by the adapter into InvalidOrderError;
 * this guards the order "normalized rejections go 422, only real faults go
 * 502" — swap the two branches and the user sees "exchange unavailable" when
 * all they need is to close a position.
 */
describe('failure attribution in switchPerpAccountMode', () => {
  test('normalized reject reasons from InvalidOrderError take precedence over the 502 upstream fallback', async () => {
    const src = await Bun.file(
      new URL('./perp-order.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('export async function switchPerpAccountMode'),
      src.indexOf('export async function perpInstrumentMeta'),
    );
    expect(fn.length).toBeGreaterThan(0);
    const invalidAt = fn.indexOf('e instanceof InvalidOrderError');
    const upstreamAt = fn.indexOf('fail(502, upstreamMsg(e))');
    expect(invalidAt).toBeGreaterThan(-1);
    expect(upstreamAt).toBeGreaterThan(invalidAt);
    expect(fn).toContain('return fail(422, e.reason)');
  });

  test('does not force an attempt when the adapter reports switchable=false (the precheck answer is the answer)', async () => {
    const src = await Bun.file(
      new URL('./perp-order.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('export async function switchPerpAccountMode'),
      src.indexOf('export async function perpInstrumentMeta'),
    );
    const blockedAt = fn.indexOf('blockedSwitchReason(');
    const switchAt = fn.indexOf("client.switchAccountMode('perp')");
    expect(blockedAt).toBeGreaterThan(-1);
    expect(switchAt).toBeGreaterThan(blockedAt);
  });
});

describe('blockedSwitchReason (exact reject reason when the precheck says no switch, #218)', () => {
  test('unmet upgrade requirements take priority: clearing positions first would not allow the switch either', () => {
    expect(blockedSwitchReason(['open_orders', 'not_eligible'])).toBe(
      'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE',
    );
  });
  test('cancel / close / repay categories → clean up first, then switch', () => {
    for (const c of [
      'open_orders',
      'option_positions',
      'positions',
      'borrowings',
    ] as const) {
      expect(blockedSwitchReason([c])).toBe(
        'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
      );
    }
  });
  test('copy trading / compliance / unrecognized / no category given → generic blocked', () => {
    expect(blockedSwitchReason(['copy_trading'])).toBe(
      'account_mode_switch_blocked',
    );
    expect(blockedSwitchReason(['compliance', 'other'])).toBe(
      'account_mode_switch_blocked',
    );
    expect(blockedSwitchReason(undefined)).toBe('account_mode_switch_blocked');
  });
});

/**
 * Setting leverage is the first write that hits the exchange on the order
 * path, so every account-level problem unrelated to leverage also blows up
 * here first. Folding them all into `leverage_not_applied` deletes the only
 * information the user can act on — they'd just keep fiddling with the
 * multiplier dropdown, when what's really needed is granting the Key
 * permission or switching account mode.
 */
describe('leverageFailure (attribution of failed leverage changes)', () => {
  test('read-only Key → points to enabling trade permission, not leverage', () => {
    expect(
      leverageFailure(new PermissionError('okx', 'no trade perm')),
    ).toEqual({ status: 422, reason: 'trade_permission_missing' });
  });

  test('account mode does not support perps → keeps the normalized reject reason (the frontend uses it to guide a mode switch)', () => {
    expect(
      leverageFailure(
        new InvalidOrderError('okx', 'ACCOUNT_MODE_UNSUPPORTED', 'spot mode'),
      ),
    ).toEqual({ status: 422, reason: 'ACCOUNT_MODE_UNSUPPORTED' });
  });

  test('Key genuinely invalid → invalid_key (the way out is rebinding, unlike permissions)', () => {
    expect(leverageFailure(new AuthError('okx', 'bad key'))).toEqual({
      status: 422,
      reason: 'invalid_key',
    });
  });

  test('IP not on the whitelist → ip_rejected (the Key is fine; the way out is adding to the whitelist, #410)', () => {
    expect(
      leverageFailure(new AuthError('okx', 'ip', { code: '50110' })),
    ).toEqual({ status: 422, reason: 'ip_rejected' });
  });

  /**
   * Only when attribution fails does it stay leverage_not_applied, and it
   * must be 502: a 422 would be judged a deterministic rejection by
   * isDeterministicPerpReject, resetting the idempotency key, while this
   * path's failure cause is inherently uncertain, so conservatively don't
   * reset.
   */
  test('upstream failure → 502 + leverage_not_applied', () => {
    expect(
      leverageFailure(new ExchangeUnavailableError('okx', 'http 500')),
    ).toEqual({ status: 502, reason: 'leverage_not_applied' });
  });

  test('non-NormalizedError (timeouts etc.) also lands on 502', () => {
    expect(leverageFailure(new Error('timeout after 8000ms'))).toEqual({
      status: 502,
      reason: 'leverage_not_applied',
    });
  });
});

/**
 * Raw exchange codes (OKX sCode / Bitget code) **go only to telemetry, never
 * into user-facing copy**: showing the user a 51012 helps nothing, yet it's
 * exactly the one useful thing for troubleshooting. These cases pin that
 * boundary — absent from the copy, required in the reported properties.
 */
describe('leverageTelemetry (raw codes go to telemetry, not to user-facing text)', () => {
  const ctx = {
    reason: 'leverage_not_applied',
    exchange: 'okx' as const,
    symbol: 'BTC-USDT-PERP',
    marginMode: 'cross',
    leverage: 10,
  };

  test('raw.code of a NormalizedError is structured as exchange_code', () => {
    const e = new ExchangeUnavailableError('okx', 'okx api error 51012: xx', {
      code: '51012',
      message: 'xx',
    });
    expect(leverageTelemetry(e, ctx)).toMatchObject({
      source: 'perp-leverage',
      exchange_code: '51012',
      symbol: 'BTC-USDT-PERP',
      margin_mode: 'cross',
      leverage: 10,
    });
    // While the outward path gives only business codes, without a single
    // exchange-specific word
    expect(leverageFailure(e).reason).toBe('leverage_not_applied');
  });

  test('only unattributable failures are error (someone needs to look)', () => {
    const e = new ExchangeUnavailableError('okx', 'boom');
    expect(leverageTelemetry(e, ctx).level).toBe('error');
  });

  test('user-side configuration problems are warning (the account is not ready yet; not a fault)', () => {
    const e = new PermissionError('okx', 'no trade perm');
    expect(
      leverageTelemetry(e, { ...ctx, reason: 'trade_permission_missing' })
        .level,
    ).toBe('warning');
  });

  test('non-NormalizedError (timeout): no code means none is invented', () => {
    expect(
      leverageTelemetry(new Error('timeout after 8000ms'), ctx).exchange_code,
    ).toBeUndefined();
  });
});

/**
 * `orders.raw` is **frozen incrementally**: the placeholder writes the intent
 * of this submission (marginMode / leverage / tpsl / the close's
 * positionSide), and every later step only adds on top. Any UPDATE written as
 * a wholesale overwrite quietly washes away what was frozen before, and what
 * gets lost is precisely the only source for reconstructing replay acks and
 * troubleshooting complaints — it happened twice: a leverage-setting failure
 * landing as rejected (overwriting marginMode/leverage/tpsl), and a
 * successful close's write-back (overwriting marginMode, so replay acks for
 * isolated positions reported cross).
 *
 * This assertion pins a **rule**, not individual spots: any new UPDATE that
 * touches raw must merge. INSERTs are exempt (that's the first write anyway).
 * **Deleting a single key** (`raw - 'chase'`, removing the marker when a
 * chase ends) is also allowed: it likewise touches only its own key and
 * leaves other frozen values intact — the guard is "no wholesale overwrite",
 * not "add only, never remove".
 */
describe('orders.raw may only be merged, never overwritten wholesale', () => {
  test('every UPDATE writing raw in perp-order.ts uses a jsonb merge', async () => {
    const src = await Bun.file(
      new URL('./perp-order.ts', import.meta.url),
    ).text();
    // Slice out each `.update(orders)` … `.where(` and look only at those
    // touching raw
    const blocks = src
      .split('.update(orders)')
      .slice(1)
      .map((s) => s.slice(0, s.indexOf('.where(')))
      .filter((s) => /\braw:/.test(s));
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      // A regex rather than a string literal: `${…}` inside a plain string gets
      // flagged by lint as a mistyped template string
      expect(b).toMatch(
        /coalesce\(\$\{orders\.raw\}, '\{\}'::jsonb\) (\|\||- \$\{PERP_CHASE_RAW_KEY\})/,
      );
    }
  });
});

/**
 * Under "isolated + hedge mode", long and short have independent leverage
 * settings; the mandatory setLeverage before placing, if it doesn't name a
 * side, writes both — the user just set the short to 10x, and an open-long
 * order would change it back to 20x.
 */
describe('leveragePosSide (which position side has its leverage changed by this order)', () => {
  test('opening order: the side is the order direction', () => {
    expect(leveragePosSide({ side: 'buy' })).toBe('long');
    expect(leveragePosSide({ side: 'sell' })).toBe('short');
  });

  test('a reduce-only order affects the opposite side: a buy closes a short', () => {
    expect(leveragePosSide({ side: 'buy', reduceOnly: true })).toBe('short');
    expect(leveragePosSide({ side: 'sell', reduceOnly: true })).toBe('long');
  });
});

describe('perpSideFlatAfterClose (#1588: a full close reads the side back)', () => {
  const pos = (side: 'long' | 'short', quantity: string) =>
    ({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
      side,
      marginMode: 'cross',
      quantity,
    }) as Parameters<typeof perpSideFlatAfterClose>[0]['after'] extends
      | readonly (infer P)[]
      | undefined
      ? P
      : never;
  const base = {
    filled: true,
    filledQty: 0.02,
    heldQty: 0.02,
    symbol: 'ETH-USDT-PERP',
    side: 'long' as const,
    marginMode: 'cross' as const,
  };
  test('the side read back empty → closed; the other side open does not matter', () => {
    expect(perpSideFlatAfterClose({ ...base, after: [] })).toBe(true);
    expect(
      perpSideFlatAfterClose({ ...base, after: [pos('short', '0.01')] }),
    ).toBe(true);
  });
  test('a same-side fill landed meanwhile → not closed, its legs stay', () => {
    expect(
      perpSideFlatAfterClose({ ...base, after: [pos('long', '0.01')] }),
    ).toBe(false);
  });
  test('unreadable, partial, or not filled → nothing cancelled here', () => {
    expect(perpSideFlatAfterClose({ ...base, after: undefined })).toBe(false);
    expect(
      perpSideFlatAfterClose({ ...base, filledQty: 0.01, after: [] }),
    ).toBe(false);
    expect(perpSideFlatAfterClose({ ...base, filled: false, after: [] })).toBe(
      false,
    );
  });
});

/**
 * GET /perps/fee-rate's one read (#2225). The web estimates fees from it, so
 * "unreadable" must never come back as a 0 rate, and must throw so the
 * hour-long cache doesn't pin it
 */
describe('readTakerFeeRate', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT',
  } as const;

  test('the adapter rate is passed through', async () => {
    const client = { getTakerFeeRate: async () => 0.0004 };
    expect(await readTakerFeeRate(client, ref)).toBe(0.0004);
  });

  test('a 0 rate the exchange really reports (kickbacks floored) stays 0', async () => {
    const client = { getTakerFeeRate: async () => 0 };
    expect(await readTakerFeeRate(client, ref)).toBe(0);
  });

  test('exchange without the read: null (not an error, cacheable)', async () => {
    expect(await readTakerFeeRate({}, ref)).toBeNull();
  });

  test('undefined / NaN / negative from the adapter: throws, never 0', async () => {
    for (const v of [undefined, Number.NaN, -0.0002]) {
      const client = { getTakerFeeRate: async () => v };
      await expect(readTakerFeeRate(client, ref)).rejects.toThrow();
    }
  });

  test('upstream error and timeout: throw', async () => {
    const failing = {
      getTakerFeeRate: async (): Promise<number | undefined> => {
        throw new Error('50001');
      },
    };
    await expect(readTakerFeeRate(failing, ref)).rejects.toThrow('50001');
    const hanging = {
      getTakerFeeRate: () => new Promise<number | undefined>(() => {}),
    };
    await expect(readTakerFeeRate(hanging, ref, 10)).rejects.toThrow();
  });
});
