import { describe, expect, test } from 'bun:test';
import type { ConditionalOrderView } from '@hoko/schemas';
import { t } from '../i18n';
import {
  breakevenFloorExplain,
  breakevenFloorHint,
  breakevenFloorOf,
  fixedLegFloorSuffix,
  fixedLegFloorTip,
  floorHeldAt,
  userPriceUnderFloor,
} from './breakeven-floor-hint';
import { patchConditionalLegCache } from './tpsl-cache-patch';
import { amendedLinePrice, draggingTpslText } from './vela/tpsl-amend';

/**
 * #1511: once breakeven lifted a fixed stop, moving it to the worse side of
 * the floor is saved but the floor keeps firing. Every editor and the chart
 * drag read one rule (`breakevenFloorHolds` in @hoko/schemas) through this
 * file; these cases pin the hint condition for long / short × perp / option
 * as the views carry the legs.
 */

type View = Pick<
  ConditionalOrderView,
  | 'kind'
  | 'positionSide'
  | 'trigger'
  | 'trailing'
  | 'breakevenFloorPrice'
  | 'userTriggerPrice'
  | 'effectiveTriggerPrice'
>;

const trigger = (
  direction: 'risesTo' | 'fallsTo',
  price: string,
  source: 'perp' | 'premium' = 'perp',
) => ({ source, direction, price }) as NonNullable<View['trigger']>;

const fmt = (v: string) => v;

/**
 * Each case: a fixed SL whose floor governs (view `trigger.price` = floor),
 * a target on the worse side, one on the tighter side
 */
const cases: {
  name: string;
  view: View;
  floor: string;
  looser: string;
  tighter: string;
  hintKey:
    | 'tpsl-breakeven-floor-holds-below'
    | 'tpsl-breakeven-floor-holds-above';
}[] = [
  {
    name: 'perp long',
    view: {
      kind: 'sl',
      positionSide: 'long',
      trigger: trigger('fallsTo', '100.12'),
      breakevenFloorPrice: '100.12',
      userTriggerPrice: '95',
      effectiveTriggerPrice: '100.12',
    },
    floor: '100.12',
    looser: '99',
    tighter: '101',
    hintKey: 'tpsl-breakeven-floor-holds-below',
  },
  {
    name: 'perp short',
    view: {
      kind: 'sl',
      positionSide: 'short',
      trigger: trigger('risesTo', '99.88'),
      breakevenFloorPrice: '99.88',
      userTriggerPrice: '105',
      effectiveTriggerPrice: '99.88',
    },
    floor: '99.88',
    looser: '101',
    tighter: '99',
    hintKey: 'tpsl-breakeven-floor-holds-above',
  },
  {
    name: 'option buyer (premium axis, no positionSide)',
    view: {
      kind: 'sl',
      trigger: trigger('fallsTo', '0.055', 'premium'),
      breakevenFloorPrice: '0.055',
      userTriggerPrice: '0.04',
      effectiveTriggerPrice: '0.055',
    },
    floor: '0.055',
    looser: '0.05',
    tighter: '0.06',
    hintKey: 'tpsl-breakeven-floor-holds-below',
  },
  {
    name: 'option seller (no positionSide, SL rises to)',
    view: {
      kind: 'sl',
      trigger: trigger('risesTo', '0.045', 'premium'),
      breakevenFloorPrice: '0.045',
      userTriggerPrice: '0.07',
      effectiveTriggerPrice: '0.045',
    },
    floor: '0.045',
    looser: '0.05',
    tighter: '0.04',
    hintKey: 'tpsl-breakeven-floor-holds-above',
  },
];

describe('the hint condition (#1511)', () => {
  for (const c of cases) {
    describe(c.name, () => {
      const floor = breakevenFloorOf(c.view);

      test('a target past the floor is held at it, with the side-specific hint', () => {
        expect(floorHeldAt(floor, c.looser)).toBe(c.floor);
        expect(breakevenFloorHint(floor, c.looser, fmt)).toBe(
          t(c.hintKey, { floor: c.floor }),
        );
      });

      test('a tighter target or the floor itself: no hint', () => {
        expect(floorHeldAt(floor, c.tighter)).toBeUndefined();
        expect(breakevenFloorHint(floor, c.tighter, fmt)).toBeUndefined();
        expect(breakevenFloorHint(floor, c.floor, fmt)).toBeUndefined();
      });

      test('the panel tags the floor; both numbers go in the ⓘ (#1536)', () => {
        const user = c.view.userTriggerPrice as string;
        expect(userPriceUnderFloor(c.view)).toBe(user);
        expect(fixedLegFloorSuffix(c.view)).toBe(
          t('tpsl-break-even-floor-tag'),
        );
        expect(fixedLegFloorTip(c.view, fmt)).toBe(
          breakevenFloorExplain(c.floor, user),
        );
      });
    });
  }
});

describe('when there is nothing to say', () => {
  const base = cases[0]?.view as View;

  test('no floor on the view: no floor, no hint, the line still tagged as the floor', () => {
    const legacy: View = {
      ...base,
      breakevenFloorPrice: undefined,
      userTriggerPrice: undefined,
    };
    expect(breakevenFloorOf(legacy)).toBeUndefined();
    expect(breakevenFloorHint(undefined, '90', fmt)).toBeUndefined();
    // Legacy rows read the same tag as #1511 ones: the line is the floor
    expect(fixedLegFloorSuffix(legacy)).toBe(t('tpsl-break-even-floor-tag'));
    expect(fixedLegFloorTip(legacy, (v) => `[${v}]`)).toBe(
      breakevenFloorExplain(`[${legacy.effectiveTriggerPrice}]`),
    );
  });

  test('take-profits and trailing legs never carry a fixed-stop floor', () => {
    expect(breakevenFloorOf({ ...base, kind: 'tp' })).toBeUndefined();
    expect(
      breakevenFloorOf({
        ...base,
        trailing: { activationPrice: '110', callbackPct: '1' },
      }),
    ).toBeUndefined();
  });

  test("the user's own price is the tighter line: one number, no suffix", () => {
    const userWins: View = {
      ...base,
      trigger: trigger('fallsTo', '101'),
      userTriggerPrice: '101',
      effectiveTriggerPrice: undefined,
    };
    expect(userPriceUnderFloor(userWins)).toBeUndefined();
    expect(fixedLegFloorSuffix(userWins)).toBe('');
    expect(fixedLegFloorTip(userWins, fmt)).toBeUndefined();
    // …but the floor is still known, so moving it past the floor warns
    expect(floorHeldAt(breakevenFloorOf(userWins), '99')).toBe('100.12');
  });
});

describe('chart drag (perp long, #1511)', () => {
  const floor = breakevenFloorOf(cases[0]?.view as View);
  const level = {
    key: 'sl:h:1:100.12:who',
    kind: 'sl' as const,
    price: 100.12,
    tone: 'down' as const,
    label: t('perp-stop-loss'),
    ...(floor ? { breakevenFloor: floor } : {}),
  };

  test('the drag label carries the hint only past the floor', () => {
    const past = draggingTpslText(level, 99, '0.01');
    expect(
      past.endsWith(
        ` · ${t('tpsl-breakeven-floor-holds-below', { floor: '100.12' })}`,
      ),
    ).toBe(true);
    const tighter = draggingTpslText(level, 101, '0.01');
    expect(
      tighter.includes(
        t('tpsl-breakeven-floor-holds-below', { floor: '100.12' }),
      ),
    ).toBe(false);
  });

  test('after the amend the line sits on the floor, not the dropped price', () => {
    expect(amendedLinePrice(level, 99)).toBe(100.12);
    expect(amendedLinePrice(level, 101)).toBe(101);
    expect(amendedLinePrice({}, 99)).toBe(99);
  });
});

describe('optimistic cache patch keeps trigger.price = the line in effect (#1511)', () => {
  const run = async (view: ConditionalOrderView, price: string) => {
    const { QueryClient } = await import('@tanstack/react-query');
    const qc = new QueryClient();
    const key = ['activity', 'trigger-orders', 'perp'];
    qc.setQueryData(key, { exchangeSide: [], platformSide: [view] });
    await patchConditionalLegCache(
      qc,
      {
        conditionalOrderId: view.id,
        patch: { expectedRevision: 1, triggerPrice: price },
      },
      2,
    );
    const d = qc.getQueryData<{ platformSide: ConditionalOrderView[] }>(key);
    return d?.platformSide[0];
  };
  const view = {
    ...(cases[0]?.view as View),
    id: '00000000-0000-4000-8000-000000000001',
    exchange: 'okx',
    accountId: '00000000-0000-4000-8000-000000000002',
    simulated: true,
    symbol: 'BTC-USDT-SWAP',
    marketType: 'perp',
    status: 'active',
    createdAt: 0,
    revision: 1,
  } as ConditionalOrderView;

  test('a new stop past the floor: the line stays on the floor, the user price moves', async () => {
    const next = await run(view, '98');
    expect(next?.trigger?.price).toBe('100.12');
    expect(next?.userTriggerPrice).toBe('98');
    expect(next?.effectiveTriggerPrice).toBe('100.12');
  });

  test('a tighter stop: it becomes the line, the floor note goes', async () => {
    const next = await run(view, '101');
    expect(next?.trigger?.price).toBe('101');
    expect(next?.userTriggerPrice).toBe('101');
    expect(next?.effectiveTriggerPrice).toBeUndefined();
  });
});
