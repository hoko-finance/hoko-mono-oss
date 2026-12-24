import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  Fill,
  Order,
  PerpPanelPosition,
  PerpPlanOrder,
  Position,
} from '@hoko/schemas';
import { t } from '@/i18n';
import { perp } from '@/i18n/messages/perp';
import {
  backstopLevels,
  barOpenOf,
  compactLegText,
  estimateTpslPnl,
  fillGroupKey,
  fillGroupLabel,
  fmtLegShare,
  groupFills,
  legShareOf,
  ofTradeAccount,
  orderGroupText,
  type PriceLevel,
  planOrderText,
  priceLevels,
  priceLevelText,
  protectionLevels,
} from './chart-overlays';

/**
 * Data definition of the candlestick overlays (#600). Both charts share it;
 * what most needs locking down: same bar + same side merge with
 * volume-weighted price, nothing outside the visible range, daily bars cut
 * at UTC+8 (the daily open time on both exchanges).
 */

const H = 3_600_000;
const fill = (ts: number, side: 'buy' | 'sell', qty: number, px: number) =>
  ({ ts, side, quantity: String(qty), price: String(px) }) as unknown as Fill;

describe('barOpenOf', () => {
  test('daily candles split at UTC+8: fills after 16:00 UTC belong to the next candle (open ts = 16:00Z that day)', () => {
    const d16 = Date.UTC(2026, 8, 26, 16);
    expect(barOpenOf(Date.UTC(2026, 8, 26, 15, 59), '1D')).toBe(d16 - 24 * H);
    expect(barOpenOf(d16, '1D')).toBe(d16);
    expect(barOpenOf(Date.UTC(2026, 8, 27, 9), '1D')).toBe(d16);
  });

  test('minute / hour candles align to UTC hours', () => {
    expect(barOpenOf(Date.UTC(2026, 8, 27, 9, 14, 59), '15m')).toBe(
      Date.UTC(2026, 8, 27, 9),
    );
    expect(barOpenOf(Date.UTC(2026, 8, 27, 7, 30), '4H')).toBe(
      Date.UTC(2026, 8, 27, 4),
    );
  });
});

describe('groupFills', () => {
  const t0 = Date.UTC(2026, 8, 27, 9);
  test('same candle and side merge, price weighted by qty; buys and sells kept apart', () => {
    const groups = groupFills(
      [
        fill(t0 + 1_000, 'buy', 1, 100),
        fill(t0 + 2_000, 'buy', 3, 104),
        fill(t0 + 3_000, 'sell', 2, 110),
      ],
      '15m',
    );
    expect(groups.map(({ fills: _f, ...g }) => g)).toEqual([
      { ts: t0, side: 'buy', qty: 4, avgPrice: 103 },
      { ts: t0, side: 'sell', qty: 2, avgPrice: 110 },
    ]);
  });

  test('each point keeps its own fills, oldest first (the hover lists them)', () => {
    const a = fill(t0 + 2_000, 'buy', 3, 104);
    const b = fill(t0 + 1_000, 'buy', 1, 100);
    const c = fill(t0 + 3_000, 'sell', 2, 110);
    // A skipped fill (bad qty) is not listed either
    const bad = fill(t0 + 4_000, 'buy', 0, 100);
    const groups = groupFills([a, b, c, bad], '15m');
    expect(groups.map((g) => g.fills)).toEqual([[b, a], [c]]);
  });

  test('outside the visible range (candles before fromTs) not given; bad qty or price skipped', () => {
    const groups = groupFills(
      [
        fill(t0 - 15 * 60_000, 'buy', 1, 100),
        fill(t0 + 1, 'sell', 0, 100),
        fill(t0 + 2, 'sell', 1, Number.NaN),
        fill(t0 + 3, 'sell', 1, 99),
      ],
      '15m',
      t0,
    );
    expect(groups.map(({ fills: _f, ...g }) => g)).toEqual([
      { ts: t0, side: 'sell', qty: 1, avgPrice: 99 },
    ]);
  });
});

describe('fill points say open / close when the exchange did', () => {
  const t0 = Date.UTC(2026, 8, 27, 9);
  const eff = (
    ts: number,
    side: 'buy' | 'sell',
    effect: 'open' | 'close' | undefined,
    qty: number,
    px: number,
  ) => ({ ...fill(ts, side, qty, px), ...(effect ? { effect } : {}) }) as Fill;

  test('a close-short and an open-long in one bar are both buys but stay two points; closes come first', () => {
    const groups = groupFills(
      [
        eff(t0 + 1_000, 'buy', 'open', 2, 100),
        eff(t0 + 2_000, 'buy', 'close', 1, 99),
        eff(t0 + 3_000, 'buy', 'open', 2, 102),
      ],
      '15m',
    );
    expect(groups.map(({ fills: _f, ...g }) => g)).toEqual([
      { ts: t0, side: 'buy', effect: 'close', qty: 1, avgPrice: 99 },
      { ts: t0, side: 'buy', effect: 'open', qty: 4, avgPrice: 101 },
    ]);
  });

  test('fills without effect keep their own point (never folded into an open or a close)', () => {
    const groups = groupFills(
      [
        eff(t0, 'sell', 'close', 1, 100),
        eff(t0 + 1, 'sell', undefined, 1, 100),
      ],
      '15m',
    );
    expect(groups.map((g) => g.effect)).toEqual(['close', undefined]);
    expect('effect' in (groups[1] as object)).toBe(false);
  });

  test('labels: buy+open long, sell+close long, sell+open short, buy+close short; no effect stays buy / sell', () => {
    expect(fillGroupLabel({ side: 'buy', effect: 'open' })).toBe(
      t('perp-open-long'),
    );
    expect(fillGroupLabel({ side: 'sell', effect: 'close' })).toBe(
      t('perp-close-long'),
    );
    expect(fillGroupLabel({ side: 'sell', effect: 'open' })).toBe(
      t('perp-open-short'),
    );
    expect(fillGroupLabel({ side: 'buy', effect: 'close' })).toBe(
      t('perp-close-short'),
    );
    expect(fillGroupLabel({ side: 'buy' })).toBe(t('order-buy-short'));
    expect(fillGroupLabel({ side: 'sell' })).toBe(t('order-sell-short'));
  });

  test('keys: no effect keeps the old ts:side form; with effect, two points in one bar get two keys', () => {
    expect(fillGroupKey({ ts: 1, side: 'buy' })).toBe('1:buy');
    expect(fillGroupKey({ ts: 1, side: 'buy', effect: 'open' })).not.toBe(
      fillGroupKey({ ts: 1, side: 'buy', effect: 'close' }),
    );
  });
});

describe('priceLevels', () => {
  const pos = (over: Partial<Position>) =>
    ({ side: 'long', entryPrice: '100', ...over }) as unknown as Position;
  const order = (id: string, side: 'buy' | 'sell', price?: string) =>
    ({ orderId: id, side, price, quantity: '0.5' }) as unknown as Order;

  test('open + liquidation + one line per limit order; long open in the up color, liquidation in the down color', () => {
    const lv = priceLevels(
      [pos({ liquidationPrice: '80' })],
      [order('a', 'buy', '95'), order('b', 'sell', '110')],
    );
    expect(lv.map((l) => [l.kind, l.price, l.tone])).toEqual([
      ['entry', 100, 'up'],
      ['liq', 80, 'down'],
      ['order', 95, 'up'],
      ['order', 110, 'down'],
    ]);
  });

  test('no liquidation line without a liquidation price; market orders (no price) not drawn', () => {
    const lv = priceLevels([pos({ side: 'short' })], [order('m', 'buy')]);
    expect(lv.map((l) => [l.kind, l.tone])).toEqual([['entry', 'down']]);
  });

  test('breakeven price: drawn only when the exchange provides it, colored by side', () => {
    const lv = priceLevels(
      [pos({ side: 'short', breakEvenPrice: '99.8' })],
      [],
    );
    expect(lv.map((l) => [l.kind, l.price, l.tone, l.label])).toEqual([
      ['entry', 100, 'down', t('perp-entry')],
      ['breakeven', 99.8, 'down', t('perp-chart-break-even')],
    ]);
  });

  test('several positions on one instrument: each drawn, labels carry the side, plus margin mode when sides collide', () => {
    const lv = priceLevels(
      [
        pos({ side: 'long', marginMode: 'cross', breakEvenPrice: '101' }),
        pos({ side: 'long', marginMode: 'isolated', entryPrice: '102' }),
        pos({ side: 'short', entryPrice: '110' }),
      ],
      [],
    );
    expect(lv.map((l) => l.label)).toEqual([
      `${t('perp-entry')} ${t('positions-long')}·${t('positions-cross')}`,
      `${t('perp-chart-break-even')} ${t('positions-long')}·${t('positions-cross')}`,
      `${t('perp-entry')} ${t('positions-long')}·${t('positions-isolated')}`,
      `${t('perp-entry')} ${t('positions-short')}`,
    ]);
    // Identity keys are all distinct (no collision even when long and short
    // share a price)
    expect(new Set(lv.map((l) => l.key)).size).toBe(lv.length);
  });

  test('the liquidation line says "Est. liquidation price" (#1042)', () => {
    const [, liq] = priceLevels([pos({ liquidationPrice: '80' })], []);
    expect(liq?.label).toBe(t('perp-chart-est-liq'));
  });

  test('the open line carries qty and ROE (#1042, same ROE basis as the position card: PnL ÷ margin when upstream gives none)', () => {
    const [entry] = priceLevels(
      [
        pos({
          quantity: '0.002',
          unrealizedPnl: '8.95',
          marginUsed: '22.475',
        }),
      ],
      [],
    );
    expect(entry?.quantity).toBe('0.002');
    expect(entry?.pnl).toBe(8.95);
    expect(entry?.pnlRatio).toBeCloseTo(0.39822, 4);
    expect(priceLevelText(entry as PriceLevel, '0.1', 'BTC')).toBe(
      `${t('perp-entry')} 0.002 BTC  100.0  +$8.95 (+39.82%)`,
    );
  });

  test('the identity key changes with price / qty: after an amend it is a different line (incremental updates rely on it)', () => {
    const a = priceLevels([], [order('x', 'buy', '95')])[0]?.key;
    const b = priceLevels([], [order('x', 'buy', '96')])[0]?.key;
    expect(a).not.toBe(b);
  });
});

describe('protectionLevels (#1021)', () => {
  const long = (extra: Partial<PerpPanelPosition> = {}) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '1',
      entryPrice: '100',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const view = (
    id: string,
    extra: Partial<ConditionalOrderView>,
  ): ConditionalOrderView =>
    ({ id, kind: 'sl', status: 'active', ...extra }) as ConditionalOrderView;
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

  test('staged SL: stages numbered by trigger order (long SL from high to low), with ratio and platform marker', () => {
    const lv = protectionLevels(
      [
        long({
          platformTpsl: [
            { leg: 'stopLoss', triggerPrice: '90', conditionalId: id(1) },
            { leg: 'stopLoss', triggerPrice: '95', conditionalId: id(2) },
          ],
        }),
      ],
      {
        platformSide: [
          view(id(1), { quantity: '70' }),
          view(id(2), { quantity: '30' }),
        ],
      },
    );
    expect(lv.map((l) => [l.kind, l.price, l.tone, l.label])).toEqual([
      [
        'sl',
        95,
        'down',
        `${t('perp-chart-sl')} ${t('perp-chart-step-v0', { v0: 1 })} 30% · ${t('perp-hoko')}`,
      ],
      [
        'sl',
        90,
        'down',
        `${t('perp-chart-sl')} ${t('perp-chart-step-v0', { v0: 2 })} 70% · ${t('perp-hoko')}`,
      ],
    ]);
  });

  test('short TP numbered from high to low; a single rule is not numbered; the whole (100%) shows no ratio', () => {
    const lv = protectionLevels([
      long({
        side: 'short',
        tpsl: [
          {
            leg: 'takeProfit',
            orderId: 'a',
            triggerPrice: '80',
            source: 'last',
            execution: 'market',
            quantity: '0.5',
          },
          {
            leg: 'takeProfit',
            orderId: 'b',
            triggerPrice: '90',
            source: 'last',
            execution: 'market',
          },
          {
            leg: 'stopLoss',
            orderId: 'c',
            triggerPrice: '110',
            source: 'mark',
            execution: 'market',
            paused: true,
          },
        ],
      }),
    ]);
    expect(lv.map((l) => [l.kind, l.price, l.label])).toEqual([
      ['tp', 90, `${t('perp-chart-tp')} ${t('perp-chart-step-v0', { v0: 1 })}`],
      [
        'tp',
        80,
        `${t('perp-chart-tp')} ${t('perp-chart-step-v0', { v0: 2 })} 0.5`,
      ],
      ['sl', 110, `${t('perp-chart-sl')} · ${t('misc-paused')}`],
    ]);
  });

  test('legs carried by plan orders take qty from exchangeSide; drawn even when unreadable', () => {
    const lv = protectionLevels(
      [
        long({
          planTpsl: [
            { leg: 'stopLoss', triggerPrice: '92', planOrderId: 'p1' },
            { leg: 'takeProfit', triggerPrice: '120', planOrderId: 'p2' },
          ],
        }),
      ],
      {
        exchangeSide: [
          { planOrderId: 'p1', quantity: '0.25' } as PerpPlanOrder,
        ],
      },
    );
    expect(lv.map((l) => [l.kind, l.price, l.label])).toEqual([
      ['tp', 120, t('perp-chart-tp')],
      ['sl', 92, `${t('perp-chart-sl')} 0.25`],
    ]);
  });

  test('trailing stop: draws the pullback line once activated; before activation draws the floor if any; only with neither draws the activation price, labeled as such', () => {
    const trailing = { activationPrice: '110', callbackPct: '5' };
    const up = {
      source: 'last',
      direction: 'risesTo',
      price: '110',
    } as const;
    const lv = protectionLevels(
      [
        long({
          platformTpsl: [
            {
              leg: 'stopLoss',
              triggerPrice: '110',
              trailing: true,
              conditionalId: id(1),
            },
          ],
        }),
        long({
          side: 'short',
          platformTpsl: [
            {
              leg: 'stopLoss',
              triggerPrice: '90',
              trailing: true,
              conditionalId: id(2),
            },
          ],
        }),
      ],
      {
        platformSide: [
          view(id(1), { trailing, trailingExtreme: '120', trigger: up }),
          view(id(2), {
            trailing: { activationPrice: '90', callbackPct: '5' },
            trigger: { source: 'last', direction: 'fallsTo', price: '90' },
          }),
        ],
      },
    );
    expect(lv.map((l) => [l.price, l.label])).toEqual([
      // 120 × (1 − 5%)
      [
        114,
        `${t('perp-chart-trailing-sl')} · ${t('perp-hoko')} ${t('positions-long')}`,
      ],
      [
        90,
        `${t('perp-chart-trailing-sl')} · ${t('perp-chart-trailing-activation')} · ${t('perp-hoko')} ${t('positions-short')}`,
      ],
    ]);
    // With a floor (breakeven / hard SL), an inactive trail draws the floor,
    // not the activation price
    const floored = protectionLevels(
      [
        long({
          platformTpsl: [
            {
              leg: 'stopLoss',
              triggerPrice: '110',
              trailing: true,
              conditionalId: id(1),
            },
          ],
        }),
      ],
      {
        platformSide: [
          view(id(1), {
            trailing: { ...trailing, hardStopPrice: '95' },
            trigger: up,
          }),
        ],
      },
    );
    expect(floored.map((l) => [l.price, l.label])).toEqual([
      [95, `${t('perp-chart-trailing-sl')} · ${t('perp-hoko')}`],
    ]);
  });

  test('the key of a trailing leg does not change with the pullback price, the key of a fixed leg still includes the price (#1085)', () => {
    const trailing = { activationPrice: '110', callbackPct: '5' };
    const up = {
      source: 'last',
      direction: 'risesTo',
      price: '110',
    } as const;
    const at = (extreme: string, fixed: string) =>
      protectionLevels(
        [
          long({
            platformTpsl: [
              {
                leg: 'stopLoss',
                triggerPrice: '110',
                trailing: true,
                conditionalId: id(1),
              },
              { leg: 'takeProfit', triggerPrice: fixed, conditionalId: id(2) },
            ],
          }),
        ],
        {
          platformSide: [
            view(id(1), { trailing, trailingExtreme: extreme, trigger: up }),
            view(id(2), {
              trigger: { source: 'last', direction: 'risesTo', price: fixed },
            }),
          ],
        },
      );
    const before = at('120', '130');
    const after = at('125', '131');
    const sl = (lv: typeof before) => lv.find((l) => l.kind === 'sl');
    const tp = (lv: typeof before) => lv.find((l) => l.kind === 'tp');
    // Extreme moves 120 → 125: callback line 114 → 118.75, still the same
    // line
    expect([sl(before)?.price, sl(after)?.price]).toEqual([114, 118.75]);
    expect(sl(after)?.key).toBe(sl(before)?.key ?? '');
    // A fixed leg with a new price is a different line: in-flight drag-amend
    // / cancel settles when the old key disappears (#1049)
    expect(tp(after)?.key).not.toBe(tp(before)?.key ?? '');
  });

  test('platform legs not yet live are not drawn', () => {
    expect(
      protectionLevels([
        long({
          platformTpslAwaiting: [
            {
              leg: 'stopLoss',
              triggerPrice: '90',
              conditionalId: id(1),
              awaiting: { kind: 'order', side: 'buy', quantity: '1' },
            },
          ],
        }),
      ]),
    ).toEqual([]);
  });
});

describe('priceLevelText (#1042: both charts share the same text)', () => {
  const lv = (over: Partial<PriceLevel>): PriceLevel => ({
    key: 'k',
    kind: 'entry',
    price: 84000,
    tone: 'up',
    label: 'Entry',
    ...over,
  });
  test('without qty / PnL only name and price (TP/SL, liquidation, breakeven)', () => {
    expect(priceLevelText(lv({ kind: 'tp', label: 'TP' }), '0.1')).toBe(
      'TP 84,000.0',
    );
  });
  test('losses carry a minus sign, ROE truncated not rounded; amount only when ROE is unavailable', () => {
    expect(
      priceLevelText(
        lv({ quantity: '0.5', pnl: -3.456, pnlRatio: -0.12349 }),
        '0.1',
      ),
    ).toBe('Entry 0.5  84,000.0  -$3.45 (-12.34%)');
    expect(priceLevelText(lv({ quantity: '0.5', pnl: 1 }), '0.1')).toBe(
      'Entry 0.5  84,000.0  +$1.00',
    );
  });
});

describe('TP/SL estimated PnL (#1044)', () => {
  const base = {
    entryPrice: 100,
    positionQuantity: 2,
    marginUsed: 20,
    exchange: 'okx',
  };

  test('long / short: (trigger price − open price) × qty × side; ROE on the share of margin for that leg', () => {
    const tp = estimateTpslPnl({
      ...base,
      side: 'long',
      triggerPrice: 110,
      quantity: 1,
    });
    expect(tp?.gross).toBeCloseTo(10);
    // Closing half the position → gets half the margin (10)
    expect(tp?.ratio).toBeCloseTo(1);
    const sl = estimateTpslPnl({
      ...base,
      side: 'short',
      triggerPrice: 105,
      quantity: 2,
    });
    expect(sl?.gross).toBeCloseTo(-10);
    expect(sl?.ratio).toBeCloseTo(-0.5);
  });

  test('close fee = trigger price × qty × taker rate; without the real rate uses the default tier of the exchange and says so', () => {
    const e = estimateTpslPnl({
      ...base,
      side: 'long',
      triggerPrice: 110,
      quantity: 1,
    });
    expect(e?.feeRate).toBe(0.0005);
    expect(e?.feeDefault).toBe(true);
    expect(e?.fee).toBeCloseTo(0.055);
    expect(e?.net).toBeCloseTo(10 - 0.055);
    const bg = estimateTpslPnl({
      ...base,
      exchange: 'bitget',
      side: 'long',
      triggerPrice: 110,
      quantity: 1,
    });
    expect(bg?.feeRate).toBe(0.0006);
    const real = estimateTpslPnl({
      ...base,
      side: 'long',
      triggerPrice: 110,
      quantity: 1,
      feeRate: 0.0002,
    });
    expect(real?.feeDefault).toBe(false);
    expect(real?.fee).toBeCloseTo(0.022);
  });

  test('no ROE without margin; no estimate for invalid qty / price', () => {
    const e = estimateTpslPnl({
      ...base,
      marginUsed: undefined,
      side: 'long',
      triggerPrice: 110,
      quantity: 1,
    });
    expect(e?.ratio).toBeUndefined();
    expect(
      estimateTpslPnl({
        ...base,
        side: 'long',
        triggerPrice: 110,
        quantity: 0,
      }),
    ).toBeUndefined();
  });

  const pos = (extra: Partial<PerpPanelPosition> = {}) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '2',
      entryPrice: '100',
      marginUsed: '20',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const uid = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;

  test('staged stages estimated by their own ratios; an exchange "whole position" leg is estimated on the whole position', () => {
    const lv = protectionLevels(
      [
        pos({
          tpsl: [{ orderId: 'x', leg: 'stopLoss', triggerPrice: '90' }],
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '110', conditionalId: uid(1) },
            { leg: 'takeProfit', triggerPrice: '120', conditionalId: uid(2) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          { id: uid(1), kind: 'tp', status: 'active', quantity: '30' },
          { id: uid(2), kind: 'tp', status: 'active', quantity: '70' },
        ] as ConditionalOrderView[],
      },
    );
    const by = (price: number) => lv.find((l) => l.price === price)?.est;
    // Tier 1: 30% × 2 = 0.6 → +6; tier 2: 70% × 2 = 1.4 → +28
    expect(by(110)?.gross).toBeCloseTo(6);
    expect(by(120)?.gross).toBeCloseTo(28);
    // Exchange SL without a size = the whole position
    expect(by(90)?.gross).toBeCloseTo(-20);
    expect(lv.find((l) => l.price === 90)?.label).toBe(t('perp-chart-sl'));
    expect(
      priceLevelText(lv.find((l) => l.price === 90) as PriceLevel, '0.1'),
    ).toBe(
      // Two tiers: the SL carries the weighted risk-reward (0.6 × 1 + 1.4 ×
      // 2) / 2 = 1.7
      `${t('perp-chart-sl')} 90.0  ${t('perp-chart-est')} -$20.00 (-100.00%)  ${t('perp-chart-risk-reward', { v: '1.70' })}`,
    );
  });

  test('a platform tier sized by percent shows two decimals at most (2026-12-18)', () => {
    // Split by whole lots the ratio is stored rounded up (`24.99149949`);
    // until the source fill is claimed back there's no size, so the percent
    // itself was the label: `止盈 第1档 24.99149949% · 平台`
    const lv = protectionLevels(
      [
        pos({
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '110', conditionalId: uid(1) },
            { leg: 'takeProfit', triggerPrice: '120', conditionalId: uid(2) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          {
            id: uid(1),
            kind: 'tp',
            status: 'active',
            quantity: '24.99149949',
          },
          {
            id: uid(2),
            kind: 'tp',
            status: 'active',
            quantity: '75.008500511',
          },
        ] as ConditionalOrderView[],
      },
    );
    const label = (price: number) => lv.find((l) => l.price === price)?.label;
    expect(label(110)?.split(' ')).toContain('24.99%');
    expect(label(120)?.split(' ')).toContain('75.01%');
    expect(label(110)).not.toContain('24.9914');
  });

  test("the account's real taker rate reaches each leg's estimate and its basis (#2225)", () => {
    const legs = pos({
      tpsl: [{ orderId: 'x', leg: 'stopLoss', triggerPrice: '90' }],
    } as Partial<PerpPanelPosition>);
    const sl = (feeRate?: number) =>
      protectionLevels([legs], feeRate === undefined ? {} : { feeRate }).find(
        (l) => l.price === 90,
      );
    const real = sl(0.0002);
    expect(real?.est?.feeRate).toBe(0.0002);
    expect(real?.est?.feeDefault).toBe(false);
    expect(real?.est?.fee).toBeCloseTo(90 * 2 * 0.0002);
    // The drag / split re-estimates read the basis: it carries the rate too
    expect(real?.estBasis?.feeRate).toBe(0.0002);
    const fallback = sl();
    expect(fallback?.est?.feeDefault).toBe(true);
  });

  test('order-attached ratio legs estimated as source fill qty × ratio, label in coin qty (#1045: same basis as editor seeding)', () => {
    const lv = protectionLevels(
      [
        pos({
          quantity: '0.004',
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '110', conditionalId: uid(5) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          {
            id: uid(5),
            kind: 'tp',
            status: 'active',
            quantity: '50',
            sourceFilledQty: '0.002',
          },
        ] as ConditionalOrderView[],
      },
    );
    // 0.002 × 50% = 0.001 → (110 − 100) × 0.001
    expect(lv[0]?.est?.gross).toBeCloseTo(0.01);
    expect(lv[0]?.label).toBe(
      `${t('perp-chart-tp')} 0.001 · ${t('perp-hoko')}`,
    );
  });

  test('after a staged TP fills, the group SL label and estimate use the remainder, not the frozen base (#1679)', () => {
    const group = '00000000-0000-4000-8000-0000000000aa';
    const lv = protectionLevels(
      [
        pos({
          // Two groups on the position: the position cap alone would let the
          // SL read its frozen 0.02
          quantity: '0.03',
          platformTpsl: [
            { leg: 'stopLoss', triggerPrice: '90', conditionalId: uid(6) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          {
            id: uid(6),
            kind: 'sl',
            status: 'active',
            quantity: '100',
            baseQty: '0.02',
            groupId: group,
            groupClosedQty: '0.01',
          },
        ] as ConditionalOrderView[],
      },
    );
    // (90 − 100) × 0.01
    expect(lv[0]?.est?.gross).toBeCloseTo(-0.1);
    expect(lv[0]?.label).toBe(`${t('perp-chart-sl')} 0.01 · ${t('perp-hoko')}`);
  });

  test('trailing stop estimated at the current trigger line; none for activation-price-only; none while the plan order qty has not come back', () => {
    const lv = protectionLevels([
      pos({
        platformTpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: '130',
            conditionalId: uid(3),
            trailing: true,
          },
        ],
        planTpsl: [
          { leg: 'takeProfit', triggerPrice: '140', planOrderId: 'p1' },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    // The activation-price line (no details, no floor)
    expect(lv.find((l) => l.price === 130)?.est).toBeUndefined();
    expect(lv.find((l) => l.price === 140)?.est).toBeUndefined();
    const withFloor = protectionLevels([
      pos({
        platformTpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: '130',
            effectiveTriggerPrice: '95',
            conditionalId: uid(4),
            trailing: true,
          },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    // Floor 95 is the line that would close right now; without details the
    // size can't be estimated as the whole position (platform legs need the
    // ratio from the details)
    expect(withFloor[0]?.price).toBe(95);
  });
});

describe('planOrderText (#1048, read by both Vela and TradingView)', () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    side: 'buy' as 'buy' | 'sell' | undefined,
    quantity: '0.001',
    triggerPrice: '80000',
    execution: 'market' as 'market' | 'limit',
    price: undefined as string | undefined,
    paused: undefined as boolean | undefined,
    ...over,
  });
  test('market execution', () => {
    expect(planOrderText(plan(), 'BTC', '0.1')).toBe(
      `${t('perp-chart-plan')} ${t('order-buy-short')} 0.001 BTC  80,000.0 → ${t('order-market')}`,
    );
  });
  test('limit execution shows the execution price; paused is marked', () => {
    expect(
      planOrderText(
        plan({
          side: 'sell',
          execution: 'limit',
          price: '79900',
          paused: true,
        }),
        'BTC',
        '0.1',
      ),
    ).toBe(
      `${t('perp-chart-plan')} ${t('order-sell-short')} 0.001 BTC  80,000.0 → ${t('order-limit')} 79,900.0 · ${t('misc-paused')}`,
    );
  });
  test('no buy/sell made up when the side is absent', () => {
    expect(planOrderText(plan({ side: undefined }), 'BTC', '0.1')).toBe(
      `${t('perp-chart-plan')} 0.001 BTC  80,000.0 → ${t('order-market')}`,
    );
  });
});

describe('orderGroupText (#951, read by both Vela and TradingView)', () => {
  const g = { side: 'buy' as const, price: 80151.2, quantity: '0.0002' };
  test('single order: no count, no reduce-only', () => {
    expect(
      orderGroupText({ ...g, count: 1, reduceOnly: 0 }, 'BTC', '0.1'),
    ).toBe(`${t('order-buy-short')} 0.0002 BTC  80,151.2`);
  });
  test('two orders at the same price, one reduce-only', () => {
    expect(
      orderGroupText({ ...g, count: 2, reduceOnly: 1 }, 'BTC', '0.1'),
    ).toBe(
      `${t('order-buy-short')} ×2 0.0002 BTC ${t('perp-chart-ro-tag')} 1/2  80,151.2`,
    );
  });
  test('all reduce-only: only the marker, no fraction', () => {
    expect(
      orderGroupText(
        { ...g, side: 'sell', count: 2, reduceOnly: 2 },
        'BTC',
        '0.1',
      ),
    ).toBe(
      `${t('order-sell-short')} ×2 0.0002 BTC ${t('perp-chart-ro-tag')}  80,151.2`,
    );
  });
  /**
   * 2026-12-19: a short's limit stop triggered, the buy limit rested below
   * the market, and the line read "买 22.49 SOXL 只减 45.12" — the user took
   * it for some other order and the stop for gone
   */
  test('placed by a triggered stop: leads with "止损已触发", no reduce-only mark', () => {
    const sl = { ...g, price: 45.12, quantity: '22.49', count: 1 };
    expect(
      orderGroupText({ ...sl, reduceOnly: 1, triggered: 'sl' }, 'SOXL', '0.01'),
    ).toBe(
      `${t('tpsl-sl-triggered')} ${t('order-buy-short')} 22.49 SOXL  45.12`,
    );
    expect(
      orderGroupText(
        { ...sl, reduceOnly: 1, triggered: 'sl' },
        'SOXL',
        '0.01',
        { compact: true },
      ),
    ).toBe(`${t('tpsl-sl-triggered')} ${t('order-buy-short')} 45.12`);
    expect(
      orderGroupText(
        { ...sl, side: 'sell', reduceOnly: 1, triggered: 'tp' },
        'SOXL',
        '0.01',
      ),
    ).toBe(
      `${t('tpsl-tp-triggered')} ${t('order-sell-short')} 22.49 SOXL  45.12`,
    );
  });
});

describe('ofTradeAccount', () => {
  const rows = [
    { id: 'a-long', accountId: 'A' },
    { id: 'b-long', accountId: 'B' },
    { id: 'legacy' },
  ];
  test("only the selected account's rows: two accounts' same-identity lines would collide and × could close the other one", () => {
    expect(ofTradeAccount(rows, 'B').map((r) => r.id)).toEqual(['b-long']);
  });
  test('account not known yet (list loading / failed): nothing, rather than every account', () => {
    expect(ofTradeAccount(rows, undefined)).toEqual([]);
  });
});

describe('estimateTpslPnl: a leg larger than the position', () => {
  test('is estimated at the position size (reduce-only closes at most that), gross and fee alike', () => {
    const base = {
      side: 'long' as const,
      entryPrice: 80_000,
      triggerPrice: 81_000,
      positionQuantity: 0.01,
      marginUsed: 80,
      feeRate: 0.0005,
      exchange: 'okx',
    };
    const oversized = estimateTpslPnl({ ...base, quantity: 0.02 });
    const exact = estimateTpslPnl({ ...base, quantity: 0.01 });
    expect(oversized).toEqual(exact);
    expect(oversized?.gross).toBeCloseTo(10, 9);
  });
});

describe('TP/SL labels carry the share of the position when staged (#1428)', () => {
  const pos = (extra: Partial<PerpPanelPosition> = {}) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '0.002',
      entryPrice: '100',
      marginUsed: '0.2',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const uid = (n: number) => `00000000-0000-4000-8000-00000000020${n}`;
  const text = (lv: PriceLevel[], price: number) =>
    priceLevelText(lv.find((l) => l.price === price) as PriceLevel, '0.1');
  const tp = t('perp-chart-tp');
  const est = t('perp-chart-est');
  const step = (n: number) => t('perp-chart-step-v0', { v0: n });

  test('two steps 50 / 50: each says 50% right after its price', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [
          {
            orderId: 'a',
            leg: 'takeProfit',
            triggerPrice: '110',
            quantity: '0.001',
          },
          {
            orderId: 'b',
            leg: 'takeProfit',
            triggerPrice: '120',
            quantity: '0.001',
          },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    // (110 − 100) × 0.001 = $0.01 on half the margin (0.1) → 10%
    expect(text(lv, 110)).toBe(
      `${tp} ${step(1)} 0.001 110.0 · 50%  ${est} +$0.01 (+10.00%)`,
    );
    expect(text(lv, 120)).toBe(
      `${tp} ${step(2)} 0.001 120.0 · 50%  ${est} +$0.02 (+20.00%)`,
    );
  });

  test('a single whole-position leg carries no share (no 100% on every line)', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [{ orderId: 'x', leg: 'takeProfit', triggerPrice: '110' }],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(lv[0]?.share).toBeUndefined();
    expect(text(lv, 110)).toBe(`${tp} 110.0  ${est} +$0.02 (+10.00%)`);
  });

  test('plan-order leg whose details have not come back: no share, not guessed as the whole position', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [
          {
            orderId: 'a',
            leg: 'takeProfit',
            triggerPrice: '110',
            quantity: '0.001',
          },
        ],
        planTpsl: [
          { leg: 'takeProfit', triggerPrice: '120', planOrderId: 'p1' },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(text(lv, 120)).toBe(`${tp} ${step(2)} 120.0`);
    // The leg with a known size still says its share
    expect(text(lv, 110)).toBe(
      `${tp} ${step(1)} 0.001 110.0 · 50%  ${est} +$0.01 (+10.00%)`,
    );
  });

  test('platform leg: source order filled size × ratio, over the current position', () => {
    const lv = protectionLevels(
      [
        pos({
          quantity: '0.004',
          marginUsed: '0.4',
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '110', conditionalId: uid(1) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          {
            id: uid(1),
            kind: 'tp',
            status: 'active',
            quantity: '50',
            sourceFilledQty: '0.002',
          },
        ] as ConditionalOrderView[],
      },
    );
    // 0.002 × 50% = 0.001 of a 0.004 position → 25% (one leg, not whole)
    expect(text(lv, 110)).toBe(
      `${tp} 0.001 · ${t('perp-hoko')} 110.0 · 25%  ${est} +$0.01 (+10.00%)`,
    );
  });

  test('legShareOf / fmtLegShare: unknown size → undefined; truncated, not rounded', () => {
    expect(legShareOf(undefined, 1)).toBeUndefined();
    expect(legShareOf(0.5, 0)).toBeUndefined();
    expect(legShareOf(Number.NaN, 1)).toBeUndefined();
    // A leg larger than the position closes at most all of it
    expect(legShareOf(2, 1)).toBe(1);
    expect(fmtLegShare(0.5)).toBe('50%');
    expect(fmtLegShare(2 / 3)).toBe('66.66%');
    expect(fmtLegShare(0.6 / 2)).toBe('30%');
  });
});

describe('risk-reward on TP / SL labels', () => {
  const uid = (n: number) => `00000000-0000-4000-8000-00000000020${n}`;
  const pos = (extra: Partial<PerpPanelPosition>) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '2',
      entryPrice: '100',
      marginUsed: '20',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const rrOf = (lv: PriceLevel[], price: number) =>
    lv.find((l) => l.price === price)?.rr;

  test('one tier: the TP gets its own ratio, the SL none (it would repeat it)', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [
          { orderId: 'x', leg: 'takeProfit', triggerPrice: '130' },
          { orderId: 'x', leg: 'stopLoss', triggerPrice: '90' },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(rrOf(lv, 130)).toBeCloseTo(3);
    expect(rrOf(lv, 90)).toBeUndefined();
    expect(
      priceLevelText(lv.find((l) => l.price === 130) as PriceLevel, '0.1'),
    ).toEndWith(`  ${t('perp-chart-risk-reward', { v: '3.00' })}`);
  });

  test('several SLs: the farthest is the risk, and only it carries the weighted total', () => {
    const lv = protectionLevels(
      [
        pos({
          tpsl: [{ orderId: 'x', leg: 'stopLoss', triggerPrice: '95' }],
          planTpsl: [
            { leg: 'stopLoss', triggerPrice: '80', planOrderId: 'p1' },
          ],
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '120', conditionalId: uid(1) },
            { leg: 'takeProfit', triggerPrice: '140', conditionalId: uid(2) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          { id: uid(1), kind: 'tp', status: 'active', quantity: '50' },
          { id: uid(2), kind: 'tp', status: 'active', quantity: '50' },
        ] as ConditionalOrderView[],
      },
    );
    // Risk = 100 − 80 = 20: tiers 1 and 2, total (1 + 2) / 2
    expect(rrOf(lv, 120)).toBeCloseTo(1);
    expect(rrOf(lv, 140)).toBeCloseTo(2);
    expect(rrOf(lv, 80)).toBeCloseTo(1.5);
    expect(rrOf(lv, 95)).toBeUndefined();
  });

  test('breakeven / trailing / paused SLs give no ratio anywhere', () => {
    const breakeven = protectionLevels([
      pos({
        tpsl: [
          { orderId: 'x', leg: 'takeProfit', triggerPrice: '130' },
          { orderId: 'x', leg: 'stopLoss', triggerPrice: '101' },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(breakeven.some((l) => l.rr !== undefined)).toBe(false);
    const trailing = protectionLevels([
      pos({
        tpsl: [{ orderId: 'x', leg: 'takeProfit', triggerPrice: '130' }],
        platformTpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: '90',
            effectiveTriggerPrice: '90',
            conditionalId: uid(3),
            trailing: true,
          },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(trailing.some((l) => l.rr !== undefined)).toBe(false);
    const paused = protectionLevels([
      pos({
        tpsl: [
          { orderId: 'x', leg: 'takeProfit', triggerPrice: '130' },
          { orderId: 'x', leg: 'stopLoss', triggerPrice: '90', paused: true },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(paused.some((l) => l.rr !== undefined)).toBe(false);
  });

  test('short mirrored; a tier with an unknown size keeps its own ratio but no total', () => {
    const lv = protectionLevels([
      pos({
        side: 'short',
        tpsl: [
          { orderId: 'x', leg: 'takeProfit', triggerPrice: '80' },
          { orderId: 'x', leg: 'stopLoss', triggerPrice: '110' },
        ],
        // Plan-order leg whose details haven't come back: size unknown
        planTpsl: [
          { leg: 'takeProfit', triggerPrice: '70', planOrderId: 'p2' },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    expect(rrOf(lv, 80)).toBeCloseTo(2);
    expect(rrOf(lv, 70)).toBeCloseTo(3);
    expect(rrOf(lv, 110)).toBeUndefined();
  });
});

/**
 * The small-screen chart's compact tags (#1661): what each kind keeps, that
 * in-flight / paused / activation states survive, and that the full text
 * (desktop, TradingView, the tap menu) is untouched. Tests run in `en`
 * (currentLang is fixed per process); the zh wording is held short by the
 * dictionary check at the end
 */
describe('compact price tags (#1661)', () => {
  const C = { compact: true };
  const pos = (extra: Partial<PerpPanelPosition> = {}) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      marginMode: 'cross',
      quantity: '0.002',
      entryPrice: '84000',
      unrealizedPnl: '8.95',
      unrealizedPnlUsd: '8.95',
      leverage: '10',
      marginUsed: '16.8',
      liquidationPrice: '70000',
      breakEvenPrice: '84100',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const of = (lv: PriceLevel[], kind: PriceLevel['kind']) =>
    lv.filter((l) => l.kind === kind);

  test('entry: side + unrealized PnL — no size, price or ROE', () => {
    const [entry] = of(priceLevels([pos()], []), 'entry');
    if (!entry) throw new Error('no entry line');
    expect(priceLevelText(entry, '0.1', 'BTC', C)).toBe(
      `${t('positions-long')} +$8.95`,
    );
    // Desktop text unchanged
    expect(priceLevelText(entry, '0.1', 'BTC')).toStartWith(
      `${t('perp-entry')} 0.002 BTC  84,000.0  +$8.95`,
    );
  });

  test('entry without PnL falls back to the price, never a bare side', () => {
    const [entry] = of(
      priceLevels(
        [pos({ unrealizedPnl: undefined, unrealizedPnlUsd: undefined })],
        [],
      ),
      'entry',
    );
    if (!entry) throw new Error('no entry line');
    expect(priceLevelText(entry, '0.1', 'BTC', C)).toBe(
      `${t('positions-long')} 84,000.0`,
    );
  });

  test('short side and a cross / isolated pair still tell positions apart', () => {
    const lv = priceLevels(
      [pos(), pos({ marginMode: 'isolated', entryPrice: '85000' })],
      [],
    ).filter((l) => l.kind === 'entry');
    expect(lv.map((l) => priceLevelText(l, '0.1', 'BTC', C))).toEqual([
      `${t('positions-long')}·${t('positions-cross')} +$8.95`,
      `${t('positions-long')}·${t('positions-isolated')} +$8.95`,
    ]);
    const [short] = of(priceLevels([pos({ side: 'short' })], []), 'entry');
    if (!short) throw new Error('no entry line');
    expect(priceLevelText(short, '0.1', 'BTC', C)).toBe(
      `${t('positions-short')} +$8.95`,
    );
  });

  test('liquidation and breakeven: short name + price', () => {
    const lv = priceLevels([pos()], []);
    const [liq] = of(lv, 'liq');
    const [be] = of(lv, 'breakeven');
    if (!liq || !be) throw new Error('missing lines');
    expect(priceLevelText(liq, '0.1', undefined, C)).toBe(
      `${t('perp-chart-liq-compact')} 70,000.0`,
    );
    expect(priceLevelText(be, '0.1', undefined, C)).toBe(
      `${t('perp-chart-break-even-compact')} 84,100.0`,
    );
  });

  test('backstop: short name + price, no carrier tag', () => {
    const [b] = backstopLevels(
      {
        platformBackstops: [
          {
            conditionalId: 'c1',
            effectiveTriggerPrice: '84100',
          },
        ],
      } as unknown as Pick<PerpPanelPosition, 'platformBackstops'>,
      'long:cross',
      '',
    );
    if (!b) throw new Error('no backstop line');
    expect(priceLevelText(b, '0.1', undefined, C)).toBe(
      `${t('perp-chart-backstop-compact')} 84,100.0`,
    );
  });

  test('TP/SL: compact name + price + est. PnL — no "Est.", ROE or risk-reward', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [
          {
            orderId: 'x1',
            leg: 'takeProfit',
            triggerPrice: '88000',
          },
          {
            orderId: 'x1',
            leg: 'stopLoss',
            triggerPrice: '82000',
          },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    const [tp] = of(lv, 'tp');
    const [sl] = of(lv, 'sl');
    if (!tp || !sl) throw new Error('missing legs');
    expect(tp.rr).toBeDefined();
    expect(priceLevelText(tp, '0.1', undefined, C)).toBe(
      `${t('perp-chart-tp-compact')} 88,000.0 +$8.00`,
    );
    expect(priceLevelText(sl, '0.1', undefined, C)).toBe(
      `${t('perp-chart-sl-compact')} 82,000.0 -$4.00`,
    );
  });

  test('staged TP: the step shrinks to a digit, the share stays', () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const lv = protectionLevels(
      [
        pos({
          quantity: '1',
          platformTpsl: [
            { leg: 'takeProfit', triggerPrice: '90000', conditionalId: id(1) },
            { leg: 'takeProfit', triggerPrice: '95000', conditionalId: id(2) },
          ],
        } as Partial<PerpPanelPosition>),
      ],
      {
        platformSide: [
          {
            id: id(1),
            kind: 'tp',
            status: 'active',
            baseQty: '0.5',
          } as unknown as ConditionalOrderView,
          {
            id: id(2),
            kind: 'tp',
            status: 'active',
            baseQty: '0.5',
          } as unknown as ConditionalOrderView,
        ],
      },
    );
    const texts = of(lv, 'tp').map((l) =>
      priceLevelText(l, '0.1', undefined, C),
    );
    expect(texts).toEqual([
      `${t('perp-chart-tp-compact')}1 90,000.0 · 50% +$3,000.00`,
      `${t('perp-chart-tp-compact')}2 95,000.0 · 50% +$5,500.00`,
    ]);
    // No carrier tag in the compact tag; the full label keeps it
    for (const l of of(lv, 'tp')) {
      expect(l.label).toContain(t('perp-hoko'));
      expect(l.compactLabel).not.toContain(t('perp-hoko'));
    }
  });

  test('paused and activation-only trailing legs keep their state word', () => {
    const lv = protectionLevels([
      pos({
        tpsl: [
          {
            orderId: 'x1',
            leg: 'stopLoss',
            triggerPrice: '82000',
            paused: true,
          },
        ],
        platformTpsl: [
          {
            leg: 'takeProfit',
            triggerPrice: '90000',
            conditionalId: 'c-trail',
            trailing: true,
          },
        ],
      } as Partial<PerpPanelPosition>),
    ]);
    const [sl] = of(lv, 'sl');
    const [tp] = of(lv, 'tp');
    if (!sl || !tp) throw new Error('missing legs');
    expect(priceLevelText(sl, '0.1', undefined, C)).toStartWith(
      `${t('perp-chart-sl-compact')} ${t('perp-chart-paused-compact')} 82,000.0`,
    );
    expect(priceLevelText(tp, '0.1', undefined, C)).toBe(
      `${t('perp-chart-trailing-tp-compact')} ${t('perp-chart-activation-compact')} 90,000.0`,
    );
  });

  test('resting order group: side ×N + price, one short reduce-only mark', () => {
    const g = { side: 'buy' as const, price: 80151.2, quantity: '0.0002' };
    expect(
      orderGroupText({ ...g, count: 1, reduceOnly: 0 }, 'BTC', '0.1', C),
    ).toBe(`${t('order-buy-short')} 80,151.2`);
    expect(
      orderGroupText({ ...g, count: 2, reduceOnly: 1 }, 'BTC', '0.1', C),
    ).toBe(`${t('order-buy-short')}×2 80,151.2 ${t('perp-chart-ro-tag')}`);
    expect(
      orderGroupText(
        { ...g, side: 'sell', count: 2, reduceOnly: 2 },
        'BTC',
        '0.1',
        C,
      ),
    ).toBe(`${t('order-sell-short')}×2 80,151.2 ${t('perp-chart-ro-tag')}`);
  });

  test('plan order: "Plan Buy" + trigger price; paused kept, side never made up', () => {
    const plan = {
      side: 'buy' as 'buy' | 'sell' | undefined,
      quantity: '0.001',
      triggerPrice: '80000',
      execution: 'limit' as const,
      price: '79900',
      paused: undefined as boolean | undefined,
    };
    expect(planOrderText(plan, 'BTC', '0.1', C)).toBe(
      `${t('perp-chart-plan-side-compact', { v0: t('order-buy-short') })} 80,000.0`,
    );
    expect(
      planOrderText({ ...plan, side: 'sell', paused: true }, 'BTC', '0.1', C),
    ).toBe(
      `${t('perp-chart-plan-side-compact', { v0: t('order-sell-short') })} 80,000.0 ${t('perp-chart-paused-compact')}`,
    );
    expect(planOrderText({ ...plan, side: undefined }, 'BTC', '0.1', C)).toBe(
      `${t('perp-chart-plan')} 80,000.0`,
    );
  });

  test('attached legs: name + price (+ ratio) only', () => {
    expect(compactLegText('tp', 70000, '0.1')).toBe(
      `${t('perp-chart-tp-compact')} 70,000.0`,
    );
    expect(compactLegText('sl', 60000, '0.1', '50')).toBe(
      `${t('perp-chart-sl-compact')} 60,000.0 · 50%`,
    );
  });

  test('both languages keep the compact names short', () => {
    const keys = Object.keys(perp).filter(
      (k) => k.endsWith('-compact') && k.startsWith('perp-chart-'),
    ) as (keyof typeof perp)[];
    expect(keys.length).toBeGreaterThanOrEqual(10);
    for (const k of keys) {
      const m = perp[k] as { zh: string; en: string };
      // Rendered (placeholders filled with a one-word side)
      const zh = m.zh.replace('{v0}', '买');
      const en = m.en.replace('{v0}', 'Sell');
      expect([k, zh.length <= 4]).toEqual([k, true]);
      expect([k, en.length <= 9]).toEqual([k, true]);
    }
  });
});
