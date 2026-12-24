import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPanelPosition,
  TpslTemplate,
} from '@hoko/schemas';
import { t } from '@/i18n';
import {
  backstopArmedPrice,
  backstopPlanned,
  backstopStateText,
  ruleListBackstopPlanned,
  stopUncoveredText,
} from './breakeven-backstop';
import { positionInfo } from './chart-line-info';
import { priceLevels, protectionLevels } from './chart-overlays';
import { conditionalKindText, conditionalQtyBrief } from './conditional-rows';
import { previewTpslLegs, slUncoveredNotice } from './tpsl-templates';
import { isLayerLevel, levelLineDraws } from './vela/level-lines';

/**
 * #1488 web: the breakeven backstop is told apart from user stops, its state
 * reads dormant / armed, the "stop covers only X%" warning changes once a
 * backstop is coming, and the chart draws an armed one as its own line.
 */

const fixed = (side: 'tp' | 'sl', value: string, ratio: string) => ({
  kind: 'fixed' as const,
  side,
  basis: 'change' as const,
  value,
  ratio,
  exec: 'market' as const,
});
const BE = { kind: 'breakeven' as const, side: 'sl' as const };

const perpTpl = (rules: unknown[]) =>
  ({
    id: '00000000-0000-4000-8000-000000001488',
    name: 'backstop',
    scope: 'perp',
    mode: 'all',
    rules,
    triggerPriceType: 'mark',
    breakevenAfterTp: rules.includes(BE),
    trailingStop: false,
    laddered: true,
    isDefault: false,
    version: 1,
  }) as unknown as TpslTemplate;

describe('backstopPlanned: the shared condition (schemas breakevenBackstopNeeded)', () => {
  test('stops 25% + breakeven + a TP → planned', () => {
    expect(
      backstopPlanned({
        breakeven: true,
        hasTakeProfit: true,
        stopCoverPct: 25,
      }),
    ).toBe(true);
  });

  test('stops 100% → not planned (the ratchet already moves every stop)', () => {
    expect(
      backstopPlanned({
        breakeven: true,
        hasTakeProfit: true,
        stopCoverPct: 100,
      }),
    ).toBe(false);
    // three thirds of a protection set sum to 99.999999999999: still full
    expect(
      backstopPlanned({
        breakeven: true,
        hasTakeProfit: true,
        stopCoverPct: 99.999999999999,
      }),
    ).toBe(false);
  });

  test('breakeven off, or no TP → not planned; no stop at all is planned (#1645)', () => {
    expect(
      backstopPlanned({
        breakeven: false,
        hasTakeProfit: true,
        stopCoverPct: 25,
      }),
    ).toBe(false);
    expect(
      backstopPlanned({
        breakeven: true,
        hasTakeProfit: false,
        stopCoverPct: 25,
      }),
    ).toBe(false);
    expect(
      backstopPlanned({
        breakeven: true,
        hasTakeProfit: true,
        stopCoverPct: 0,
      }),
    ).toBe(true);
  });

  test('rule list: breakeven is a rule and closes nothing', () => {
    expect(
      ruleListBackstopPlanned([
        fixed('tp', '5', '50'),
        fixed('tp', '10', '50'),
        fixed('sl', '3', '25'),
        BE,
      ]),
    ).toBe(true);
    expect(
      ruleListBackstopPlanned([
        fixed('tp', '5', '50'),
        fixed('tp', '10', '50'),
        fixed('sl', '3', '100'),
        BE,
      ]),
    ).toBe(false);
    expect(
      ruleListBackstopPlanned([
        fixed('tp', '5', '50'),
        fixed('tp', '10', '50'),
        fixed('sl', '3', '25'),
      ]),
    ).toBe(false);
  });
});

describe('the #255 warning switches with the backstop', () => {
  test('stopUncoveredText: one sentence each, whole-string', () => {
    expect(stopUncoveredText({ cover: 25, left: 75, backstop: false })).toBe(
      t('tpsl-stop-loss-covers-only-cover-remaining', { cover: 25, left: 75 }),
    );
    expect(stopUncoveredText({ cover: 25, left: 75, backstop: true })).toBe(
      t('tpsl-stop-loss-uncovered-until-first-tp', { left: 75 }),
    );
  });

  test('perp template: breakeven on → "until the first TP"; off → the original warning', () => {
    const tps = [fixed('tp', '5', '50'), fixed('tp', '10', '50')];
    expect(
      slUncoveredNotice(perpTpl([...tps, fixed('sl', '3', '25'), BE])),
    ).toBe(t('tpsl-stop-loss-uncovered-until-first-tp', { left: 75 }));
    expect(slUncoveredNotice(perpTpl([...tps, fixed('sl', '3', '25')]))).toBe(
      t('tpsl-stop-loss-covers-only-cover-remaining', { cover: 25, left: 75 }),
    );
    expect(
      slUncoveredNotice(perpTpl([...tps, fixed('sl', '3', '100'), BE])),
    ).toBeUndefined();
  });

  test('option template (rule list): same switch on its breakeven rule', () => {
    const fixed = (side: 'tp' | 'sl', value: string, ratio: string) => ({
      kind: 'fixed' as const,
      side,
      basis: 'change' as const,
      value,
      ratio,
      exec: 'market' as const,
      source: 'premium' as const,
    });
    const opt = (breakeven: boolean) =>
      ({
        scope: 'option',
        optionRules: [
          fixed('tp', '20', '50'),
          fixed('tp', '40', '50'),
          fixed('sl', '30', '40'),
          ...(breakeven ? [{ kind: 'breakeven', side: 'sl' }] : []),
        ],
      }) as unknown as TpslTemplate;
    expect(slUncoveredNotice(opt(true))).toBe(
      t('tpsl-stop-loss-uncovered-until-first-tp', { left: 60 }),
    );
    expect(slUncoveredNotice(opt(false))).toBe(
      t('tpsl-stop-loss-covers-only-cover-remaining', { cover: 40, left: 60 }),
    );
  });
});

describe('order panel preview lists the backstop the planner adds', () => {
  const ctx = {
    perp: { side: 'buy' as const, anchorPrice: 100, tickSize: 0.1 },
    fmtPrice: (n: number) => String(n),
  };
  const tps = [fixed('tp', '5', '50'), fixed('tp', '10', '50')];

  test('stops 25% + breakeven → one backstop row last, dormant, no price', () => {
    const rows = previewTpslLegs(
      perpTpl([...tps, fixed('sl', '3', '25'), BE]),
      ctx,
    );
    const last = rows.at(-1);
    expect(last?.backstop).toBe(true);
    expect(last?.label).toBe(t('tpsl-breakeven-backstop'));
    expect(last?.trigger).toBe(t('tpsl-breakeven-backstop-dormant'));
    expect(last?.pnl).toBeUndefined();
    // The user's stop is still its own row, with its own price
    expect(
      rows.filter((r) => r.kind === 'sl' && !r.backstop).map((r) => r.trigger),
    ).toEqual(['97']);
    expect(rows.filter((r) => r.backstop)).toHaveLength(1);
  });

  test('stops 100%, or breakeven off → no backstop row', () => {
    expect(
      previewTpslLegs(perpTpl([...tps, fixed('sl', '3', '100'), BE]), ctx).some(
        (r) => r.backstop,
      ),
    ).toBe(false);
    expect(
      previewTpslLegs(perpTpl([...tps, fixed('sl', '3', '25')]), ctx).some(
        (r) => r.backstop,
      ),
    ).toBe(false);
  });
});

describe('live backstop state', () => {
  test('no price = dormant ("Active after the first take-profit"), a price = armed', () => {
    expect(backstopArmedPrice(undefined)).toBeUndefined();
    expect(backstopArmedPrice('0')).toBeUndefined();
    expect(backstopArmedPrice('101.2')).toBe('101.2');
    expect(backstopStateText(undefined)).toBe(
      t('tpsl-breakeven-backstop-dormant'),
    );
    expect(backstopStateText('101.2')).toBe('101.2');
  });
});

describe('chart: an armed backstop is its own line, never merged with the breakeven line', () => {
  const position = (extra: Partial<PerpPanelPosition> = {}) =>
    ({
      ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '1',
      entryPrice: '100',
      breakEvenPrice: '100.1',
      ...extra,
    }) as unknown as PerpPanelPosition;
  const ID = '00000000-0000-4000-8000-000000001488';
  const SL_ID = '00000000-0000-4000-8000-000000000095';

  test('armed → one read-only "backstop" line at its own price; the exchange breakeven line stays separate', () => {
    const p = position({
      platformTpsl: [
        { leg: 'stopLoss', triggerPrice: '95', conditionalId: SL_ID },
      ],
      platformBackstops: [
        { conditionalId: ID, effectiveTriggerPrice: '100.2' },
      ],
    });
    const prot = protectionLevels([p]);
    const backstops = prot.filter((l) => l.kind === 'backstop');
    expect(backstops).toHaveLength(1);
    const [b] = backstops;
    expect(b?.price).toBe(100.2);
    expect(b?.tone).toBe('down');
    expect(b?.label).toBe(
      `${t('tpsl-breakeven-backstop')} · ${t('perp-hoko')}`,
    );
    // Not a user stop: no carrier ref (so no × / drag), no est. PnL, no share
    expect(b?.leg).toBeUndefined();
    expect(b?.est).toBeUndefined();
    expect(b?.share).toBeUndefined();
    // The user's SL is unchanged and still the only 'sl' line
    expect(prot.filter((l) => l.kind === 'sl').map((l) => l.price)).toEqual([
      95,
    ]);
    // The exchange's breakeven price is a different line of a different kind
    const be = priceLevels([p], []).filter((l) => l.kind === 'breakeven');
    expect(be.map((l) => l.price)).toEqual([100.1]);
    expect(be[0]?.key).not.toBe(b?.key);
  });

  test("the entry card's protection count doesn't count it as a stop", () => {
    const p = position({
      platformTpsl: [
        { leg: 'stopLoss', triggerPrice: '95', conditionalId: SL_ID },
      ],
      platformBackstops: [
        { conditionalId: ID, effectiveTriggerPrice: '100.2' },
      ],
    });
    expect(positionInfo(p, protectionLevels([p]), true, 0).protection).toEqual({
      tp: 0,
      sl: 1,
      backstop: true,
      breakevenOn: true,
    });
  });

  test('dormant (no price yet) → no line at all', () => {
    const prot = protectionLevels([
      position({ platformBackstops: [{ conditionalId: ID }] }),
    ]);
    expect(prot.some((l) => l.kind === 'backstop')).toBe(false);
  });

  test('order line layer draws it read-only as its own kind', () => {
    const [b] = protectionLevels([
      position({
        platformBackstops: [
          { conditionalId: ID, effectiveTriggerPrice: '100.2' },
        ],
      }),
    ]);
    expect(b && isLayerLevel(b)).toBe(true);
    const draws = levelLineDraws(b ? [b] : [], '0.1', 'BTC');
    expect(draws.map((d) => [d.kind, d.interactive])).toEqual([
      ['backstop', false],
    ]);
  });
});

describe('conditional rows name the backstop instead of "SL 100%"', () => {
  const row = (extra: Partial<ConditionalOrderView>) =>
    ({
      id: '00000000-0000-4000-8000-000000001488',
      kind: 'sl',
      status: 'canceled',
      quantity: '100',
      baseQty: '1',
      ...extra,
    }) as ConditionalOrderView;
  // The role comes from the api view; built here through a variable so the
  // single-builder scan (tests/tpsl-single-definition) stays about specs
  const role = 'breakevenBackstop' as const;

  test('backstop → its name and "remaining"; a user stop is unchanged', () => {
    expect(conditionalKindText(row({ role }))).toBe(
      t('tpsl-breakeven-backstop'),
    );
    expect(conditionalQtyBrief(row({ role }))).toBe(
      t('tpsl-breakeven-backstop-remaining'),
    );
    expect(conditionalKindText(row({}))).toBe(t('perp-stop-loss'));
    expect(conditionalQtyBrief(row({}))).toBe('1');
  });

  test('a group stop after a stage filled prints the remainder (#1679)', () => {
    const group = '00000000-0000-4000-8000-000000001679';
    expect(
      conditionalQtyBrief(
        row({
          status: 'active',
          baseQty: '0.02',
          groupId: group,
          groupClosedQty: '0.01',
        }),
      ),
    ).toBe('0.01');
    // Nothing closed yet: unchanged
    expect(
      conditionalQtyBrief(
        row({ status: 'active', baseQty: '0.02', groupId: group }),
      ),
    ).toBe('0.02');
  });
});
