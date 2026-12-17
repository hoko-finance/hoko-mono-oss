import { describe, expect, test } from 'bun:test';
import type { ConditionalOrder } from '@hoko/exchange-adapters';
import { stepDecimals } from './decimal';
import {
  alignTriggerAway,
  amendedPlanIntent,
  closedSidePlanLegs,
  expectedPlanDirection,
  indexPlanLedger,
  planAmendLimitSide,
  planSnapshotSeedRow,
  refPriceOf,
  toPerpPlanOrder,
} from './perp-plan';

/**
 * Minimal building block of an exchange in-flight plan order (claiming looks
 * only at the two ids)
 */
function open(
  conditionalOrderId: string,
  clientOrderId = '',
): ConditionalOrder {
  return {
    ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    conditionalOrderId,
    clientOrderId,
    status: 'active',
    request: {
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      side: 'buy',
      quantity: '0.001',
      trigger: { source: 'mark', price: '120000', direction: 'risesTo' },
      execution: { type: 'market' },
      clientOrderId,
    },
    createdTs: 1756180800000,
  };
}

const placedRow = (over: Record<string, unknown> = {}) => ({
  clientOrderId: 'hkplan1',
  planOrderId: 'ex-1',
  status: 'placed',
  result: { planOrderId: 'ex-1', side: 'sell', reduceOnly: true },
  ...over,
});

/**
 * Ownership check: failing to claim means "this order was placed from another
 * client", and buildPlanRows drops the whole row — really resting on the
 * exchange, never visible on the panel, impossible to cancel in-product
 * (cancel needs planOrderId, which only comes from the snapshot table). So
 * every claim path must be locked down.
 */
describe('indexPlanLedger dual-key claim', () => {
  test('a clientOrderId hit claims (OKX: algoClOrdId reads back normally)', () => {
    const ledger = indexPlanLedger([placedRow()]);
    expect(ledger.claim(open('别的单号', 'hkplan1'))?.clientOrderId).toBe(
      'hkplan1',
    );
  });

  /**
   * Regression lock for this fix: Bitget's place-strategy-order docs state
   * clientOid is "Only valid when type=tpsl", so the trigger type we place
   * reads back as an empty string. Under the single-key (clientOrderId) check
   * this order would be dropped as another client's.
   */
  test('when clientOid reads back empty, claims by the exchange-side planOrderId (Bitget trigger)', () => {
    const ledger = indexPlanLedger([placedRow()]);
    const entry = ledger.claim(open('ex-1', ''));
    expect(entry?.clientOrderId).toBe('hkplan1');
    expect(entry?.side).toBe('sell');
    expect(entry?.reduceOnly).toBe(true);
  });

  test('neither key matches → order from another client, not claimed', () => {
    const ledger = indexPlanLedger([placedRow()]);
    expect(ledger.claim(open('ex-999', 'someone-else'))).toBeUndefined();
  });

  test('an empty clientOid does not wrongly claim a ledger row that also lacks a planOrderId', () => {
    // rejected rows have no planOrderId: if an empty-string key were written
    // into the index, any other client's order would match it
    const ledger = indexPlanLedger([
      {
        clientOrderId: 'hkplan9',
        planOrderId: null,
        status: 'rejected',
        result: null,
      },
    ]);
    expect(ledger.claim(open('ex-other', ''))).toBeUndefined();
  });

  /**
   * The ownership check ignores status (an ack_unknown order showing up in
   * the in-flight list is ours); field completion does look at it: with no
   * result, leave it honestly empty, never fob the UI off with a placeholder
   * side.
   */
  test('ack_unknown rows are still claimed, but side/reduceOnly stay empty', () => {
    const ledger = indexPlanLedger([
      placedRow({ status: 'ack_unknown', result: null, planOrderId: null }),
    ]);
    const entry = ledger.claim(open('别的单号', 'hkplan1'));
    expect(entry?.ackUnknown).toBe(true);
    expect(entry?.side).toBeUndefined();
    expect(entry?.reduceOnly).toBeUndefined();
  });

  /**
   * `ackUnknown` is the check for "does this row still need wrap-up", based on
   * the literal status. A wrapped-up row is placed while result stays null
   * (the first ack never arrived and can't be backfilled); using "has a
   * result" as the check would re-queue it as pending wrap-up every sync
   * round, relying on the UPDATE's WHERE matching nothing as a fallback — and
   * the pending wrap-up count in the logs would be false forever.
   */
  test('settled rows (placed without a result) are no longer treated as pending settlement', () => {
    const ledger = indexPlanLedger([
      placedRow({ result: null, planOrderId: 'ex-1' }),
    ]);
    const entry = ledger.claim(open('ex-1', ''));
    expect(entry?.clientOrderId).toBe('hkplan1');
    expect(entry?.ackUnknown).toBe(false);
    // Side still left honestly empty: making one up is worse than showing
    // nothing
    expect(entry?.side).toBeUndefined();
  });

  test('rejected rows are not pending settlement (only ack_unknown is settled)', () => {
    const ledger = indexPlanLedger([
      placedRow({ status: 'rejected', result: null }),
    ]);
    expect(ledger.claim(open('ex-1', ''))?.ackUnknown).toBe(false);
  });

  test('clientOrderId takes precedence over planOrderId (the idempotency key is the stronger key)', () => {
    const ledger = indexPlanLedger([
      placedRow({ clientOrderId: 'byClient', planOrderId: 'p-A' }),
      placedRow({ clientOrderId: 'byPlan', planOrderId: 'p-B' }),
    ]);
    expect(ledger.claim(open('p-B', 'byClient'))?.clientOrderId).toBe(
      'byClient',
    );
  });
});

/**
 * The third key (audit R11-5). This section locks the one gap on the whole
 * path where an order is "really resting on the exchange yet neither visible
 * nor cancelable in-product": Bitget trigger plan orders don't read back
 * clientOid, and a ledger row whose order timed out never got an ack, so
 * planOrderId is empty — both of the first two keys fail at once.
 */
describe('indexPlanLedger intent claim (the third key)', () => {
  const intent = (over: Record<string, unknown> = {}) => ({
    symbol: 'BTC-USDT-PERP',
    side: 'sell' as const,
    quantity: '0.001',
    triggerPrice: '120000',
    triggerSource: 'mark' as const,
    execution: 'market' as const,
    reduceOnly: true,
    marginMode: 'cross' as const,
    ...over,
  });
  const unknownRow = (over: Record<string, unknown> = {}) => ({
    clientOrderId: 'hkplan-timeout',
    planOrderId: null,
    status: 'ack_unknown',
    result: null,
    request: intent(),
    ...over,
  });

  test('when neither id matches, claims by "contract + size + trigger price"', () => {
    const ledger = indexPlanLedger([unknownRow()]);
    // Bitget in-flight trigger order: clientOid reads back empty, and the
    // ledger has no planOrderId either
    const entry = ledger.claim(open('ex-live-1', ''));
    expect(entry?.clientOrderId).toBe('hkplan-timeout');
    expect(entry?.ackUnknown).toBe(true);
  });

  test('claiming also restores side / reduceOnly (falls back to the intent snapshot when result is absent)', () => {
    const entry = indexPlanLedger([unknownRow()]).claim(open('ex-live-1', ''));
    // The exchange doesn't read back the side for Bitget net mode; these two
    // fields used to be left empty
    expect(entry?.side).toBe('sell');
    expect(entry?.reduceOnly).toBe(true);
  });

  test('no claim when size or trigger price mismatch (better unclaimed than claiming the wrong row)', () => {
    expect(
      indexPlanLedger([
        unknownRow({ request: intent({ quantity: '0.002' }) }),
      ]).claim(open('ex-live-1', '')),
    ).toBeUndefined();
    expect(
      indexPlanLedger([
        unknownRow({ request: intent({ triggerPrice: '119000' }) }),
      ]).claim(open('ex-live-1', '')),
    ).toBeUndefined();
  });

  test('decimal formatting differences are not inequality (0.001 vs 0.0010)', () => {
    const ledger = indexPlanLedger([
      unknownRow({ request: intent({ quantity: '0.0010' }) }),
    ]);
    expect(ledger.claim(open('ex-live-1', ''))?.clientOrderId).toBe(
      'hkplan-timeout',
    );
  });

  test('gives up the claim when two rows have colliding intents (a wrong claim would permanently write the wrong planOrderId)', () => {
    const ledger = indexPlanLedger([
      unknownRow({ clientOrderId: 'a' }),
      unknownRow({ clientOrderId: 'b' }),
    ]);
    expect(ledger.claim(open('ex-live-1', ''))).toBeUndefined();
  });

  test('one ledger row claims only one in-flight order (claiming consumes it)', () => {
    const ledger = indexPlanLedger([unknownRow()]);
    expect(ledger.claim(open('ex-live-1', ''))?.clientOrderId).toBe(
      'hkplan-timeout',
    );
    expect(ledger.claim(open('ex-live-2', ''))).toBeUndefined();
  });

  test('settled rows do not take part in intent matching (with a planOrderId they go through the second key)', () => {
    const ledger = indexPlanLedger([
      unknownRow({ planOrderId: 'ex-other', status: 'placed' }),
    ]);
    expect(ledger.claim(open('ex-live-1', ''))).toBeUndefined();
  });

  test('rejected rows are never intent-claimed (that order was definitely not placed)', () => {
    const ledger = indexPlanLedger([unknownRow({ status: 'rejected' })]);
    expect(ledger.claim(open('ex-live-1', ''))).toBeUndefined();
  });

  test('an id hit takes precedence over intent matching (the idempotency key is the strongest key)', () => {
    const ledger = indexPlanLedger([
      unknownRow({ clientOrderId: 'byIntent' }),
      placedRow({ clientOrderId: 'byKey', planOrderId: 'ex-live-1' }),
    ]);
    expect(ledger.claim(open('ex-live-1', ''))?.clientOrderId).toBe('byKey');
  });

  test('legacy rows from before 0023 (no intent snapshot) do not take part in matching', () => {
    const ledger = indexPlanLedger([unknownRow({ request: null })]);
    expect(ledger.claim(open('ex-live-1', ''))).toBeUndefined();
  });
});

describe('plan order protection leg verification (declared list vs exchange in-flight list)', () => {
  const declared = ['takeProfit', 'stopLoss'] as const;
  const withAttached = (
    attached: ConditionalOrder['attached'],
  ): ConditionalOrder => ({ ...open('ex-9', 'hkplan9'), attached });

  test('the declared list is taken from tpsl.attached in the receipt and attached to the ledger row', () => {
    const ledger = indexPlanLedger([
      placedRow({
        result: {
          planOrderId: 'ex-1',
          side: 'buy',
          reduceOnly: false,
          tpsl: {
            templateId: 't',
            templateVersion: 1,
            attached: [
              { leg: 'takeProfit', triggerPrice: '9', source: 'mark' },
              { leg: 'stopLoss', triggerPrice: '7', source: 'mark' },
            ],
          },
        },
      }),
    ]);
    expect(ledger.claim(open('ex-1'))?.declaredTpsl).toEqual([
      'takeProfit',
      'stopLoss',
    ]);
  });

  test('both legs readable → no missing leg reported', () => {
    const row = toPerpPlanOrder(
      'okx',
      withAttached({
        takeProfit: { triggerPrice: '9', source: 'mark', execution: 'market' },
        stopLoss: { triggerPrice: '7', source: 'mark', execution: 'market' },
      }),
      { declaredTpsl: [...declared] },
    );
    expect(row.tpslMissing).toBeUndefined();
    expect(row.tpTriggerPrice).toBe('9');
  });

  test('two declared, the exchange returns one → reports exactly the missing one', () => {
    const row = toPerpPlanOrder(
      'okx',
      withAttached({
        takeProfit: { triggerPrice: '9', source: 'mark', execution: 'market' },
      }),
      { declaredTpsl: [...declared] },
    );
    expect(row.tpslMissing).toEqual(['stopLoss']);
  });

  /**
   * This is the safety boundary of the whole verification mechanism:
   * ack_unknown rows have no ack, so we **don't know** what was declared at
   * the time. Counting "don't know" as "none placed" would raise false alarms
   * on every plan order whose placement timed out, and the user's response to
   * a false alarm is to attach again — stacking two sets of protection on the
   * same side.
   */
  test('ledger has no declared list (ack_unknown row) → never reports missing legs', () => {
    const row = toPerpPlanOrder('okx', withAttached(undefined), {
      side: 'buy',
    });
    expect(row.tpslMissing).toBeUndefined();
  });

  test('an empty declared array also reports nothing (nothing declared, nothing missing)', () => {
    const row = toPerpPlanOrder('okx', withAttached(undefined), {
      declaredTpsl: [],
    });
    expect(row.tpslMissing).toBeUndefined();
  });

  /**
   * **Platform-hosted protection is excluded from this comparison** (plan
   * §4).
   *
   * Platform legs aren't resting on the exchange side at all — `o.attached`
   * being empty is their normal state, not absence. Counting them in the
   * declared list would report every platform-hosted plan order as "TP/SL
   * dropped by the exchange", and the user's response to that is to attach
   * another set, stacking two sets of protection on the same side. That's
   * exactly the shape the carrier exclusivity invariant prevents, just
   * sneaking in from the display side this time.
   */
  const platformResult = (carrier?: 'native' | 'platform') => ({
    planOrderId: 'ex-1',
    side: 'buy' as const,
    reduceOnly: false,
    tpsl: {
      templateId: 't',
      templateVersion: 1,
      ...(carrier ? { carrier } : {}),
      attached: [
        { leg: 'takeProfit' as const, triggerPrice: '9', source: 'mark' },
        { leg: 'stopLoss' as const, triggerPrice: '7', source: 'mark' },
      ],
    },
  });

  test('carrier=platform → the ledger row has no declared list (the exchange side never had these two legs)', () => {
    const ledger = indexPlanLedger([
      placedRow({ result: platformResult('platform') }),
    ]);
    expect(ledger.claim(open('ex-1'))?.declaredTpsl).toBeUndefined();
  });

  test('carrier=native and unset (legacy rows) still take part in verification', () => {
    for (const carrier of ['native', undefined] as const) {
      const ledger = indexPlanLedger([
        placedRow({ result: platformResult(carrier) }),
      ]);
      expect(ledger.claim(open('ex-1'))?.declaredTpsl).toEqual([
        'takeProfit',
        'stopLoss',
      ]);
    }
  });

  test('platform-carried plan orders: nothing readable on the exchange, and still no missing leg reported', () => {
    const ledger = indexPlanLedger([
      placedRow({ result: platformResult('platform') }),
    ]);
    const entry = ledger.claim(open('ex-1'));
    const row = toPerpPlanOrder('bitget', withAttached(undefined), entry);
    expect(row.tpslMissing).toBeUndefined();
  });
});

/**
 * Where a plan order row's "isolated/cross + multiplier" comes from.
 *
 * The reason it's worth mechanizing shares its source with the "当前委托"
 * (Open orders) badge (see tests/web-order-leverage-badge): mistakes raise
 * no error, they just quietly show less or show something else. This side
 * has one more layer — **neither exchange reads these two back** (OKX's
 * open-algo doesn't return tdMode, Bitget's strategy-order rows don't even
 * have the fields, and the adapter has no notion of leverage), so the only
 * source is the ledger. Once this completion breaks, plan orders on the
 * panel go back to "users can't see whether they placed cross or isolated,
 * or at what multiplier" — exactly the symptom reported on 2026-09-13.
 */
describe('plan order margin mode / leverage backfill (the ledger is the only source)', () => {
  const resultRow = (result: Record<string, unknown>) => ({
    clientOrderId: 'hkplan-lev',
    planOrderId: 'ex-lev',
    status: 'placed',
    result: {
      planOrderId: 'ex-lev',
      side: 'buy',
      reduceOnly: false,
      ...result,
    },
  });

  test('receipt has both → carried along on claim, landing on the panel row', () => {
    const entry = indexPlanLedger([
      resultRow({ marginMode: 'isolated', leverage: 20 }),
    ]).claim(open('ex-lev'));
    expect(entry?.marginMode).toBe('isolated');
    expect(entry?.leverage).toBe(20);
    const row = toPerpPlanOrder('okx', open('ex-lev'), entry);
    expect(row.marginMode).toBe('isolated');
    expect(row.leverage).toBe(20);
  });

  /**
   * No multiplier declared at order time (leverage is optional in the request;
   * absent = keep the exchange's existing setting; the position attach SL
   * path doesn't declare one either). **Print the mode only**: filling in a
   * multiplier from anywhere else would print "逐仓 20x" (Isolated 20x) whose
   * two halves each have a source but together never existed.
   */
  test('receipt has only the mode → only the mode is given; the leverage key is absent', () => {
    const entry = indexPlanLedger([resultRow({ marginMode: 'cross' })]).claim(
      open('ex-lev'),
    );
    expect(entry?.marginMode).toBe('cross');
    expect(entry).not.toHaveProperty('leverage');
    expect(toPerpPlanOrder('okx', open('ex-lev'), entry)).not.toHaveProperty(
      'leverage',
    );
  });

  test('receipt absent (placement timed out) → falls back to the intent snapshot, likewise mode only', () => {
    const entry = indexPlanLedger([
      {
        clientOrderId: 'hkplan-timeout',
        planOrderId: 'ex-lev',
        status: 'ack_unknown',
        result: null,
        // The intent snapshot is the submitted params frozen at placeholder
        // time; it has the mode but no multiplier
        request: {
          symbol: 'BTC-USDT-PERP',
          side: 'sell',
          quantity: '0.001',
          triggerPrice: '120000',
          triggerSource: 'mark',
          execution: 'market',
          reduceOnly: true,
          marginMode: 'isolated',
        },
      },
    ]).claim(open('ex-lev'));
    expect(entry?.marginMode).toBe('isolated');
    expect(entry).not.toHaveProperty('leverage');
  });

  /**
   * ack_unknown rows stored before 0023 have neither an ack nor an intent
   * snapshot. Neither key appears, so the panel draws nothing for the section
   * — printing a default "全仓" (Cross) would claim on the user's behalf a
   * mode they never chose.
   */
  test('neither present in the ledger → both keys absent; the panel does not draw the section', () => {
    const row = toPerpPlanOrder(
      'okx',
      open('ex-lev'),
      indexPlanLedger([
        {
          clientOrderId: 'hkplan-old',
          planOrderId: 'ex-lev',
          status: 'ack_unknown',
          result: null,
          request: null,
        },
      ]).claim(open('ex-lev')),
    );
    expect(row).not.toHaveProperty('marginMode');
    expect(row).not.toHaveProperty('leverage');
  });
});

describe('refPriceOf: reference price uses the same basis as the trigger source', () => {
  const ticker = { last: '100', markPrice: '101', indexPrice: '102' };

  test('each of the three sources takes its own price', () => {
    expect(refPriceOf(ticker, 'last')).toBe(100);
    expect(refPriceOf(ticker, 'mark')).toBe(101);
    expect(refPriceOf(ticker, 'index')).toBe(102);
  });

  test('last price / mark price back each other up (both are almost always present; one missing should not reject the order)', () => {
    expect(refPriceOf({ last: '100' }, 'mark')).toBe(100);
    expect(refPriceOf({ markPrice: '101' }, 'last')).toBe(101);
  });

  /**
   * **No fallback** for index price: index and last price often differ by
   * dozens of points, and passing last price off as index to judge "which side
   * of the current price the trigger is on" would judge an order meant to
   * trigger upward as downward. NaN makes the caller return
   * trigger_ref_price_unavailable; the user just retries.
   */
  test('no fallback to another price when the index price is unavailable', () => {
    expect(refPriceOf({ last: '100', markPrice: '101' }, 'index')).toBeNaN();
  });
});

describe('alignTriggerAway: aligned results carry no floating-point noise', () => {
  /**
   * `Math.ceil(78860 * 1.04 / 0.1) * 0.1` is 82015.20000000001 in floating
   * point. Numerically harmless (each side rounds again before going to the
   * exchange), but that tail goes as is into the ack, the ledger, and the
   * "local vs exchange value" comparison — acks were observed carrying
   * `triggerPrice: "82015.200000000012"` while the exchange stored 82015.2.
   */
  test('pins back to the grid at the decimal places of the tick', () => {
    const aligned = alignTriggerAway(82015.20000000001, 78860, 0.1);
    expect(aligned).toBe(82015.2);
    // Bumping a tick on the same side as the current price is glitch-free too
    expect(alignTriggerAway(78860.05, 78860, 0.1)).toBe(78860.1);
  });

  test('direction semantics unchanged: ceil above the current price, floor below', () => {
    expect(alignTriggerAway(100.04, 90, 0.1)).toBe(100.1);
    expect(alignTriggerAway(80.06, 90, 0.1)).toBe(80);
    // Trigger price sitting exactly on the current price: no direction to
    // speak of, reject
    expect(alignTriggerAway(90, 90, 0.1)).toBeUndefined();
  });

  test('returns as-is when the tick is missing (alignment can be skipped; the direction check still runs upstream)', () => {
    expect(alignTriggerAway(100.04, 90, 0)).toBe(100.04);
  });
});

describe('stepDecimals', () => {
  test('decimal places counted from the step; scientific notation recognized separately', () => {
    expect(stepDecimals('0.1')).toBe(1);
    expect(stepDecimals(0.001)).toBe(3);
    expect(stepDecimals('1')).toBe(0);
    // A numeric step turned into '1e-7' by String(): counting by indexOf('.')
    // gives 0 decimals, pinning the price to an integer
    expect(stepDecimals(1e-7)).toBe(7);
    expect(stepDecimals(2.5e-7)).toBe(8);
    expect(stepDecimals(undefined)).toBe(0);
  });
});

/**
 * OCO group id and trigger direction: the panel's TP/SL column relies on
 * these two to merge the two reduceOnly plan orders produced by an attach
 * into one row and mark which one is the TP. **Only the ledger has** either
 * — miss one and the table falls back to one row per leg, with no error at
 * all.
 */
describe('toPerpPlanOrder carries the OCO group and trigger direction', () => {
  test('ledger row with oco_group_id and intent direction → carried into the snapshot row as-is', () => {
    const ledger = indexPlanLedger([
      placedRow({
        ocoGroupId: '97c22968-9827-70d6-d8e1-24946bc8e802',
        request: {
          symbol: 'BTC-USDT-PERP',
          side: 'sell',
          quantity: '0.0005',
          triggerPrice: '84956.3',
          triggerSource: 'mark',
          execution: 'market',
          reduceOnly: true,
          marginMode: 'cross',
          triggerDirection: 'risesTo',
        },
      }),
    ]);
    const entry = ledger.claim(open('ex-1'));
    expect(entry?.ocoGroupId).toBe('97c22968-9827-70d6-d8e1-24946bc8e802');
    expect(entry?.triggerDirection).toBe('risesTo');
    const row = toPerpPlanOrder('bitget', open('ex-1'), entry);
    expect(row.ocoGroupId).toBe('97c22968-9827-70d6-d8e1-24946bc8e802');
    expect(row.triggerDirection).toBe('risesTo');
  });

  test('after ungrouping (oco_group_id cleared) and legacy rows (no intent direction) → both omitted, nothing invented', () => {
    const ledger = indexPlanLedger([placedRow({ ocoGroupId: null })]);
    const entry = ledger.claim(open('ex-1'));
    expect(entry).not.toHaveProperty('ocoGroupId');
    expect(entry).not.toHaveProperty('triggerDirection');
    const row = toPerpPlanOrder('bitget', open('ex-1'), entry);
    expect(row).not.toHaveProperty('ocoGroupId');
    expect(row).not.toHaveProperty('triggerDirection');
  });

  test('direction comes from the intent snapshot, independent of side/reduceOnly taken from the receipt', () => {
    // Ack and intent coexist: side comes from the ack, direction still from the
    // intent (the ack has no such dimension)
    const ledger = indexPlanLedger([
      placedRow({
        request: {
          symbol: 'BTC-USDT-PERP',
          side: 'sell',
          quantity: '0.0005',
          triggerPrice: '73371.3',
          triggerSource: 'mark',
          execution: 'market',
          reduceOnly: true,
          marginMode: 'cross',
          triggerDirection: 'fallsTo',
        },
      }),
    ]);
    const entry = ledger.claim(open('ex-1'));
    expect(entry?.side).toBe('sell');
    expect(entry?.triggerDirection).toBe('fallsTo');
  });
});

/**
 * The row written into the snapshot mirror as soon as the order ack lands as
 * placed (audit fix 2026-09-14, fix ① for the §8.1 timing gap). Carriers
 * differ in how `data` is populated: native projects the two legs' trigger
 * prices into the two scalars the panel reads, without `tpsl`; platform
 * carries only `tpsl` (the exchange side can't read it). Direction comes from
 * the intent snapshot.
 */
describe('planSnapshotSeedRow', () => {
  const account = {
    id: '00000000-0000-4000-8000-000000000a01',
    userId: '00000000-0000-4000-8000-000000000a02',
    exchange: 'bitget' as const,
  };
  const base = {
    planOrderId: 'ex-plan-1',
    clientOrderId: 'hk-plan-1',
    exchange: 'bitget' as const,
    symbol: 'BTC-USDT-PERP',
    side: 'buy' as const,
    quantity: '0.01',
    triggerPrice: '90000',
    triggerSource: 'last' as const,
    execution: 'market' as const,
    reduceOnly: false,
    marginMode: 'cross' as const,
    simulated: true,
  };
  const intent = {
    symbol: 'BTC-USDT-PERP',
    side: 'buy' as const,
    quantity: '0.01',
    triggerPrice: '90000',
    triggerSource: 'last' as const,
    execution: 'market' as const,
    reduceOnly: false,
    marginMode: 'cross' as const,
    triggerDirection: 'fallsTo' as const,
  };
  const legs = [
    {
      leg: 'takeProfit' as const,
      triggerPrice: '99000',
      source: 'last' as const,
    },
    {
      leg: 'stopLoss' as const,
      triggerPrice: '87300',
      source: 'last' as const,
    },
  ];

  test('platform carrier: carries only tpsl, no scalar trigger prices', () => {
    const row = planSnapshotSeedRow(
      account,
      {
        ...base,
        tpsl: {
          templateId: '00000000-0000-4000-8000-000000000a03',
          templateVersion: 1,
          carrier: 'platform',
          attached: legs,
        },
      },
      intent,
      1_700_000_000_000,
    );
    expect(row.exchangeAccountId).toBe(account.id);
    expect(row.planOrderId).toBe('ex-plan-1');
    expect(row.simulated).toBe(true);
    expect(row.data.tpsl?.carrier).toBe('platform');
    expect(row.data.tpTriggerPrice).toBeUndefined();
    expect(row.data.slTriggerPrice).toBeUndefined();
    expect(row.data.triggerDirection).toBe('fallsTo');
    expect(row.data.createdTs).toBe(1_700_000_000_000);
  });

  test('native carrier: sends scalar trigger prices, no tpsl', () => {
    const row = planSnapshotSeedRow(
      account,
      {
        ...base,
        tpsl: {
          templateId: '00000000-0000-4000-8000-000000000a03',
          templateVersion: 1,
          carrier: 'native',
          attached: legs,
        },
      },
      intent,
    );
    expect(row.data.tpTriggerPrice).toBe('99000');
    expect(row.data.slTriggerPrice).toBe('87300');
    expect(row.data.tpsl).toBeUndefined();
  });

  test('no template: neither side carries either', () => {
    const row = planSnapshotSeedRow(account, base, intent);
    expect(row.data.tpsl).toBeUndefined();
    expect(row.data.tpTriggerPrice).toBeUndefined();
    expect(row.data.side).toBe('buy');
  });
});

/**
 * #1154: the chart's Buy Stop / Sell Stop states its direction in the request.
 * Without it the crossed-trigger check never runs for user plan orders, and a
 * Buy Stop whose trigger the price already passed rests as "buy when it falls
 * to X".
 */
describe('expectedPlanDirection', () => {
  test('the request field is the intent when the caller states none', () => {
    expect(expectedPlanDirection({ triggerDirection: 'risesTo' }, {})).toBe(
      'risesTo',
    );
  });

  test("the caller's intent wins over the request field", () => {
    expect(
      expectedPlanDirection(
        { triggerDirection: 'risesTo' },
        { expectTriggerDirection: 'fallsTo' },
      ),
    ).toBe('fallsTo');
  });

  test('neither stated: keep inferring (order panel plan tab)', () => {
    expect(expectedPlanDirection({}, {})).toBeUndefined();
  });
});

/**
 * The ledger's intent snapshot is the **third ownership key**: Bitget child
 * orders carry neither our clientOid nor the plan order id, and the claim
 * matches them by "same contract + same side + same size" against it. An
 * amend that changes the size on the exchange but not here means the child
 * is never claimed — no push, and its fill lands as another client's, so the
 * review books the close as unattributable (production 2026-10-31: after two
 * staged take-profits the user raised the stop-loss, the editor amended its
 * size down to the remaining position, and exactly that happened).
 */
describe('amendedPlanIntent: the ledger intent follows the amend', () => {
  // The source check that amendPerpPlanOrder writes this patched intent back
  // lives in tests/perp-plan-source-guards.test.ts (#1475)
  const base = {
    symbol: 'BTC-USDT-PERP',
    side: 'sell' as const,
    quantity: '0.0259',
    triggerPrice: '76000',
    triggerSource: 'mark' as const,
    execution: 'market' as const,
    reduceOnly: true,
    marginMode: 'isolated' as const,
    triggerDirection: 'fallsTo' as const,
  };

  test('changed fields are laid over the snapshot, the rest kept', () => {
    expect(
      amendedPlanIntent(base, { quantity: '0.0027', triggerPrice: '77160.3' }),
    ).toEqual({ ...base, quantity: '0.0027', triggerPrice: '77160.3' });
  });

  test('switching to limit carries the price; switching back to market drops it', () => {
    const limit = amendedPlanIntent(base, {
      execution: 'limit',
      price: '77100',
    });
    expect(limit).toEqual({ ...base, execution: 'limit', price: '77100' });
    const market = amendedPlanIntent(limit, { execution: 'market' });
    expect(market).toEqual({ ...base, execution: 'market' });
    expect(market && 'price' in market).toBe(false);
  });

  test('no snapshot to patch (pre-0023 rows) → null, never an invented one', () => {
    expect(amendedPlanIntent(null, { quantity: '0.0027' })).toBeNull();
  });
});

describe('planAmendLimitSide: a reduce-only plan order keeps its limit on the fill side (#2041)', () => {
  // A long's stop-loss on the plan carrier: sell 95 → limit 94.5
  const base = {
    side: 'sell' as const,
    reduceOnly: true,
    execution: 'limit' as const,
    triggerPrice: '95',
    price: '94.5',
    changed: true,
  };

  test('closing a long sells: limit above the trigger is refused, at or below passes', () => {
    expect(planAmendLimitSide(base)).toBe(true);
    expect(planAmendLimitSide({ ...base, price: '95' })).toBe(true);
    expect(planAmendLimitSide({ ...base, price: '95.5' })).toBe(false);
    // Trigger dragged below a limit nobody touched: the same violation
    expect(planAmendLimitSide({ ...base, triggerPrice: '94' })).toBe(false);
  });

  test('closing a short buys: the sides flip', () => {
    const short = { ...base, side: 'buy' as const, triggerPrice: '105' };
    expect(planAmendLimitSide({ ...short, price: '105.5' })).toBe(true);
    expect(planAmendLimitSide({ ...short, price: '104.5' })).toBe(false);
  });

  test('not judged: opening orders, market execution, untouched prices, unknown side', () => {
    const bad = { ...base, price: '95.5' };
    // An entry stop-limit below its trigger is a strategy, not a mistake
    expect(planAmendLimitSide({ ...bad, reduceOnly: false })).toBe(true);
    expect(planAmendLimitSide({ ...bad, execution: 'market' })).toBe(true);
    // Size-only amend of an order that already sits on the wrong side
    expect(planAmendLimitSide({ ...bad, changed: false })).toBe(true);
    // Old snapshot rows carry neither field
    expect(planAmendLimitSide({ ...bad, side: undefined })).toBe(true);
    expect(planAmendLimitSide({ ...bad, reduceOnly: undefined })).toBe(true);
    expect(planAmendLimitSide({ ...bad, price: undefined })).toBe(true);
  });

  test('sub-1e-8 ticks compare exactly', () => {
    const shib = { ...base, triggerPrice: '0.000007123' };
    expect(planAmendLimitSide({ ...shib, price: '0.000007123' })).toBe(true);
    expect(planAmendLimitSide({ ...shib, price: '0.000007124' })).toBe(false);
  });
});

describe('closedSidePlanLegs: our plan legs a confirmed-flat close cancels (#1653)', () => {
  const row = (
    id: string,
    request: Record<string, unknown> | null,
    planOrderId: string | null = `p-${id}`,
  ) => ({ id, planOrderId, request });
  const tp = { side: 'sell', reduceOnly: true, marginMode: 'isolated' };

  test('reduce-only legs closing the flattened side go, in its margin mode', () => {
    const got = closedSidePlanLegs(
      [
        row('tp', tp),
        row('sl', { ...tp, execution: 'market' }),
        // a reduce-only buy closes a short: another side, stays
        row('short-tp', { ...tp, side: 'buy' }),
      ],
      { positionSide: 'long', marginMode: 'isolated' },
    );
    expect(got).toEqual([
      { id: 'tp', planOrderId: 'p-tp' },
      { id: 'sl', planOrderId: 'p-sl' },
    ]);
  });

  test('never an opening order, a leg of the other margin mode, or one it cannot read', () => {
    const got = closedSidePlanLegs(
      [
        // an opening plan order (Buy / Sell Stop) is not protection
        row('entry', { side: 'sell', reduceOnly: false }),
        // same side, the other margin mode's position may still be there
        row('cross', { ...tp, marginMode: 'cross' }),
        // old rows without an intent snapshot: left to the reaper
        row('legacy', null),
        // not acknowledged with an exchange id
        row('no-id', tp, null),
      ],
      { positionSide: 'long', marginMode: 'isolated' },
    );
    expect(got).toEqual([]);
  });

  test('margin mode unknown on either side does not block', () => {
    const { marginMode: _, ...noMode } = tp;
    expect(
      closedSidePlanLegs([row('a', noMode)], {
        positionSide: 'long',
        marginMode: 'isolated',
      }),
    ).toEqual([{ id: 'a', planOrderId: 'p-a' }]);
    expect(
      closedSidePlanLegs([row('b', tp)], { positionSide: 'long' }),
    ).toEqual([{ id: 'b', planOrderId: 'p-b' }]);
  });
});
