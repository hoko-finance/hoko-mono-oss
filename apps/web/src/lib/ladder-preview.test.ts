import { describe, expect, test } from 'bun:test';
import type { ConditionalOrderView, PerpPanelPosition } from '@hoko/schemas';
import { t } from '@/i18n';
import { protectionLevels } from '@/lib/chart-overlays';
import { ladderPreviewOf, ladderPreviewText } from '@/lib/ladder-preview';

/**
 * The ladder preview (#2244). Rungs and anchor arrive on the stop's view
 * (api, engine's reading); these pin the web side: which stop is read, the
 * line after the next fill, and when there is none.
 *
 * Fixture: long @ 100, TPs 110 / 120 / 130, tick 0.01, taker 0.05% →
 * estimated breakeven 100 × 1.001 = 100.1.
 */

const SL = '00000000-0000-4000-8000-000000000001';
const BACKSTOP = '00000000-0000-4000-8000-000000000002';

const position = (
  side: 'long' | 'short',
  extra: Partial<PerpPanelPosition> = {},
) =>
  ({
    ref: { exchange: 'bitget', symbol: 'ETH-USDT-PERP' },
    side,
    quantity: '1',
    entryPrice: '100',
    platformTpsl: [{ leg: 'stopLoss', triggerPrice: '95', conditionalId: SL }],
    ...extra,
  }) as unknown as PerpPanelPosition;

const rungs = (prices: number[], filled: number[]) =>
  prices.map((p) => ({ price: String(p), filled: filled.includes(p) }));

const ladderView = (
  id: string,
  filled: number[],
  extra: Partial<ConditionalOrderView> = {},
  prices = [110, 120, 130],
): ConditionalOrderView =>
  ({
    id,
    kind: 'sl',
    status: 'active',
    quantity: '100',
    breakevenAfterTp: true,
    breakevenMode: 'ladder',
    ladderAnchorPrice: '100',
    ladderRungs: rungs(prices, filled),
    trigger: { price: '95', direction: 'fallsTo', source: 'mark' },
    ...extra,
  }) as unknown as ConditionalOrderView;

const opts = { feeRate: 0.0005, tick: '0.01' };

describe('ladderPreviewOf', () => {
  test('多、未成交：TP1 后到保本价（按 taker 估，标约）', () => {
    expect(
      ladderPreviewOf(position('long'), [ladderView(SL, [])], opts),
    ).toEqual({ rung: 1, tpPrice: 110, line: 100.1, estimate: true });
  });

  test('多、过 TP1：TP2 后到 TP1 − 2 tick；过 TP2：TP3 后到 TP2 − 2 tick（准数）', () => {
    expect(
      ladderPreviewOf(
        position('long'),
        [ladderView(SL, [110], { trigger: { price: '100.1' } as never })],
        opts,
      ),
    ).toEqual({ rung: 2, tpPrice: 120, line: 109.98, estimate: false });
    expect(
      ladderPreviewOf(
        position('long'),
        [ladderView(SL, [110, 120], { trigger: { price: '109.98' } as never })],
        opts,
      ),
    ).toEqual({ rung: 3, tpPrice: 130, line: 119.98, estimate: false });
  });

  test('最后一档成交后没有下一档', () => {
    expect(
      ladderPreviewOf(
        position('long'),
        [
          ladderView(SL, [110, 120, 130], {
            trigger: { price: '119.98' } as never,
          }),
        ],
        opts,
      ),
    ).toBeUndefined();
  });

  test('空、过 TP1：TP2 后到 TP1 + 2 tick', () => {
    const p = position('short', {
      platformTpsl: [
        { leg: 'stopLoss', triggerPrice: '99.9', conditionalId: SL },
      ],
    } as Partial<PerpPanelPosition>);
    expect(
      ladderPreviewOf(
        p,
        [
          ladderView(
            SL,
            [90],
            { trigger: { price: '99.9' } as never },
            [90, 80],
          ),
        ],
        opts,
      ),
    ).toEqual({ rung: 2, tpPrice: 80, line: 90.02, estimate: false });
  });

  test('用户自己的止损已比落点更有利：下一档不挪动，不预告', () => {
    expect(
      ladderPreviewOf(
        position('long'),
        [ladderView(SL, [110], { trigger: { price: '112' } as never })],
        opts,
      ),
    ).toBeUndefined();
  });

  test('没有用户止损：读兜底腿；entry 模式与移动止损不预告', () => {
    const bare = position('long', {
      platformTpsl: [],
      platformBackstops: [{ conditionalId: BACKSTOP }],
    } as unknown as Partial<PerpPanelPosition>);
    expect(
      ladderPreviewOf(
        bare,
        [
          ladderView(BACKSTOP, [], {
            trigger: undefined,
            role: 'breakevenBackstop',
          }),
        ],
        opts,
      )?.line,
    ).toBe(100.1);
    expect(
      ladderPreviewOf(
        position('long'),
        [ladderView(SL, [], { breakevenMode: undefined })],
        opts,
      ),
    ).toBeUndefined();
    expect(
      ladderPreviewOf(
        position('long'),
        [ladderView(SL, [], { trailing: { callbackRatio: '1' } as never })],
        opts,
      ),
    ).toBeUndefined();
  });

  test('文字：TP2 起是准数，TP1 写约并说明', () => {
    expect(
      ladderPreviewText(
        { rung: 2, tpPrice: 120, line: 109.98, estimate: false },
        '0.01',
      ),
    ).toBe(
      t('perp-chart-info-ladder-next-v', {
        rung: 2,
        tp: '120.00',
        line: '109.98',
      }),
    );
    expect(
      ladderPreviewText(
        { rung: 1, tpPrice: 110, line: 100.1, estimate: true },
        '0.01',
      ),
    ).toBe(
      `${t('perp-chart-info-ladder-next-est-v', { rung: 1, tp: '110.00', line: '100.10' })} · ${t('perp-chart-ladder-next-est-hint')}`,
    );
  });
});

describe('protectionLevels: ladder preview line (#2244)', () => {
  test('画一条 ladderNext 线，平台止损线带同一份预告；关掉 ladder 就没有', () => {
    const lv = protectionLevels([position('long')], {
      platformSide: [
        ladderView(SL, [110], { trigger: { price: '100.1' } as never }),
      ],
      ...opts,
    });
    const next = lv.find((l) => l.kind === 'ladderNext');
    expect(next?.price).toBe(109.98);
    expect(next?.label).toBe(t('perp-chart-ladder-next-line', { rung: 2 }));
    expect(next?.who).toBe(lv.find((l) => l.kind === 'sl')?.who);
    expect(lv.find((l) => l.kind === 'sl')?.ladderNext?.line).toBe(109.98);

    const plain = protectionLevels([position('long')], {
      platformSide: [ladderView(SL, [110], { breakevenMode: undefined })],
      ...opts,
    });
    expect(plain.some((l) => l.kind === 'ladderNext')).toBe(false);
    expect(plain.find((l) => l.kind === 'sl')?.ladderNext).toBeUndefined();
  });
});
