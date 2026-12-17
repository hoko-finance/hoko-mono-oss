import { describe, expect, test } from 'bun:test';
import { snapToStep } from '@/lib/grid';
import { decStr } from '@/lib/perp-format';
import { planTpslLegRequest, planTpslPatch } from './perp-plan-tpsl-patch';

/**
 * The plan order attached-TP/SL submit computation (#1665): shared by
 * `AmendPlanTpslDialog` and the chart's direct submit.
 */

const order = (over: Record<string, string | undefined> = {}) => ({
  planOrderId: 'p1',
  symbol: 'ETH-USDT-PERP',
  accountId: 'a1',
  tpTriggerPrice: undefined as string | undefined,
  slTriggerPrice: undefined as string | undefined,
  ...over,
});

/**
 * The dialog's computation as it was before the extraction (verbatim apart
 * from the wrapping), kept to check the shared one sends the same body
 */
function legacy(
  o: ReturnType<typeof order>,
  tp: string,
  sl: string,
  tickSize: number,
  priceDp: number,
) {
  const snapPx = (v: string) => {
    const n = Number(v);
    return n > 0 && tickSize > 0 ? snapToStep(n, tickSize, priceDp) : n;
  };
  const snappedTp = snapPx(tp);
  const snappedSl = snapPx(sl);
  const changedTp =
    snappedTp > 0 &&
    (o.tpTriggerPrice === undefined || snappedTp !== Number(o.tpTriggerPrice));
  const changedSl =
    snappedSl > 0 &&
    (o.slTriggerPrice === undefined || snappedSl !== Number(o.slTriggerPrice));
  const invalid = !changedTp && !changedSl;
  const dirty =
    tp !== (o.tpTriggerPrice ?? '') || sl !== (o.slTriggerPrice ?? '');
  return {
    invalid,
    dirty,
    req: invalid
      ? undefined
      : {
          exchange: 'okx' as const,
          accountId: o.accountId,
          symbol: o.symbol,
          planOrderId: o.planOrderId,
          ...(changedTp
            ? { takeProfitTriggerPrice: decStr(snappedTp, priceDp || 8) }
            : {}),
          ...(changedSl
            ? { stopLossTriggerPrice: decStr(snappedSl, priceDp || 8) }
            : {}),
        },
  };
}

describe('planTpslPatch matches the pre-extraction dialog', () => {
  const orders = [
    order(),
    order({ tpTriggerPrice: '2000' }),
    order({ tpTriggerPrice: '2000', slTriggerPrice: '1800' }),
  ];
  const inputs: [string, string][] = [
    ['', ''],
    ['2000', ''],
    ['2000.004', ''],
    ['2000.006', '1800'],
    ['', '1805.3'],
    ['2100', '1700'],
    ['0', '-1'],
    ['abc', ''],
  ];
  for (const [tickSize, dp] of [
    [0.01, 2],
    [0, 0],
  ] as const) {
    test(`tick ${tickSize}`, () => {
      for (const o of orders) {
        for (const [tp, sl] of inputs) {
          const got = planTpslPatch({
            order: o,
            exchange: 'okx',
            tp,
            sl,
            tickSize,
            priceDp: dp,
          });
          const want = legacy(o, tp, sl, tickSize, dp);
          expect({
            tp,
            sl,
            invalid: got.invalid,
            dirty: got.dirty,
            req: got.req,
          }).toEqual({ tp, sl, ...want });
        }
      }
    });
  }
});

describe('planTpslLegRequest: one side moved, the other left alone', () => {
  test('adding a TP to a plan with only an SL names the TP alone', () => {
    expect(
      planTpslLegRequest({
        order: order({ slTriggerPrice: '1800' }),
        exchange: 'okx',
        side: 'tp',
        price: '1995.00',
        tickSize: 0.01,
        priceDp: 2,
      }),
    ).toEqual({
      exchange: 'okx',
      accountId: 'a1',
      symbol: 'ETH-USDT-PERP',
      planOrderId: 'p1',
      takeProfitTriggerPrice: '1995',
    });
  });

  test("moving the SL names the SL alone (no execution / order price: the server keeps the leg's own)", () => {
    expect(
      planTpslLegRequest({
        order: order({ tpTriggerPrice: '2000', slTriggerPrice: '1800' }),
        exchange: 'okx',
        side: 'sl',
        price: '1850.00',
        tickSize: 0.01,
        priceDp: 2,
      }),
    ).toEqual({
      exchange: 'okx',
      accountId: 'a1',
      symbol: 'ETH-USDT-PERP',
      planOrderId: 'p1',
      stopLossTriggerPrice: '1850',
    });
  });

  test('same price once snapped: nothing to send', () => {
    expect(
      planTpslLegRequest({
        order: order({ slTriggerPrice: '1800' }),
        exchange: 'okx',
        side: 'sl',
        price: '1800.001',
        tickSize: 0.01,
        priceDp: 2,
      }),
    ).toBeUndefined();
  });
});
