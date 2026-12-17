import { describe, expect, test } from 'bun:test';
import type { schema } from '@hoko/db';
import {
  type OptionTpslRule,
  TPSL_LEGACY_FORMAT_RETIRED,
  tpslTemplate,
} from '@hoko/schemas';
import { HTTPException } from 'hono/http-exception';
import {
  customStrategyOf,
  templateStrategyColumns,
} from '../lib/tpsl-strategy-write';
import { toDto } from './templates';

/**
 * #1491: what the template routes store and return.
 * - Bodies → columns: rule lists are the only write format for both
 *   products; a single-leg body is refused (phase ④).
 * - Rows → DTO: an option rule list goes out as `optionRules` alone (a
 *   perp-style `rules` would lose the per-rule source). Until #1619 its
 *   lowered single legs rode along for clients predating the field; no web
 *   code reads them any more.
 */

const OPTION_RULES: OptionTpslRule[] = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '25',
    ratio: '50',
    exec: 'limit',
    offsetPct: '2.50',
    source: 'premium',
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '60',
    ratio: '50',
    exec: 'market',
    source: 'premium',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '5',
    ratio: '100',
    exec: 'market',
    source: 'underlying',
  },
];

const base = {
  name: 't',
  mode: 'all',
  isDefault: false,
  breakevenAfterTp: false,
} as const;

type Row = typeof schema.tpslTemplates.$inferSelect;
const rowOf = (
  cols: ReturnType<typeof templateStrategyColumns>,
  scope: 'option' | 'perp',
): Row =>
  ({
    id: '00000000-0000-4000-8000-000000149221',
    userId: '00000000-0000-4000-8000-000000149222',
    name: 't',
    scope,
    mode: 'all',
    ...cols,
    selectedByDefault: false,
    adhoc: false,
    isDefault: false,
    version: 1,
    lastUsedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletedAt: null,
  }) as Row;

describe('template writes: the rule list is the only write format (#1491)', () => {
  test('an option rule list lands in `rules` with canonical offsets, legs NULL', () => {
    const cols = templateStrategyColumns({
      ...base,
      scope: 'option',
      optionRules: OPTION_RULES,
    });
    expect(cols.takeProfit).toBeNull();
    expect(cols.stopLoss).toBeNull();
    expect(cols.breakevenAfterTp).toBe(false);
    expect(cols.triggerPriceType).toBeNull();
    expect(cols.laddered).toBe(true);
    expect(cols.rules?.[0]).toMatchObject({ offsetPct: '2.5' });
  });

  test('a single-leg body that reaches a writer is refused, never converted (#1491 phase ④)', async () => {
    // The routes' schemas already refuse it; this is the backstop for a
    // caller that skipped them — the same 400 and code, nothing stored
    const leg = {
      triggerType: 'market_trigger' as const,
      execution: 'market' as const,
      value: '10',
    };
    const refusals = [
      () =>
        templateStrategyColumns({ ...base, scope: 'option', takeProfit: leg }),
      () => templateStrategyColumns({ ...base, scope: 'perp', stopLoss: leg }),
      () => customStrategyOf({ breakevenAfterTp: false, takeProfit: leg }),
    ];
    for (const call of refusals) {
      let caught: unknown;
      try {
        call();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HTTPException);
      const res = (caught as HTTPException).getResponse();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: TPSL_LEGACY_FORMAT_RETIRED });
    }
  });

  test('perp rule lists keep their trigger type', () => {
    const own = templateStrategyColumns({
      ...base,
      scope: 'perp',
      triggerPriceType: 'last',
      rules: [
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '3',
          ratio: '100',
          exec: 'market',
        },
      ],
    });
    expect(own.triggerPriceType).toBe('last');
    expect(own.takeProfit).toBeNull();
    expect(own.stopLoss).toBeNull();
  });

  test('custom rules (attach / rebind / option adhoc) store the rule list too', () => {
    expect(
      customStrategyOf({ breakevenAfterTp: false, optionRules: OPTION_RULES }),
    ).toEqual({
      breakevenAfterTp: false,
      optionRules: OPTION_RULES.map((r) =>
        r.kind === 'fixed' && r.offsetPct ? { ...r, offsetPct: '2.5' } : r,
      ),
    });
  });
});

describe('template DTO for option rule lists (#1491 phase ②)', () => {
  test('optionRules alone: no lowered single legs (#1619), no perp-style `rules`', () => {
    const cols = templateStrategyColumns({
      ...base,
      scope: 'option',
      optionRules: OPTION_RULES,
    });
    const dto = toDto(rowOf(cols, 'option'));
    expect(tpslTemplate.safeParse(dto).success).toBe(true);
    expect(dto.rules).toBeUndefined();
    expect(dto.triggerPriceType).toBeUndefined();
    expect(dto.optionRules).toEqual(cols.rules as OptionTpslRule[]);
    for (const field of ['takeProfit', 'stopLoss', 'breakevenAfterTp'])
      expect(dto).not.toHaveProperty(field);
  });

  test('perp rows: the rule list and its trigger type, no single-leg fields', () => {
    const cols = templateStrategyColumns({
      ...base,
      scope: 'perp',
      triggerPriceType: 'mark',
      rules: [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '2',
          ratio: '100',
          exec: 'market',
        },
      ],
    });
    const dto = toDto(rowOf(cols, 'perp'));
    expect(dto.rules).toHaveLength(1);
    expect(dto.optionRules).toBeUndefined();
    expect(dto.triggerPriceType).toBe('mark');
    for (const field of ['takeProfit', 'stopLoss', 'breakevenAfterTp'])
      expect(dto).not.toHaveProperty(field);
  });
});

/**
 * #1627: per-side trigger types round-trip body → columns → DTO, and an
 * edit without them clears the columns (no stale side left behind). Old
 * rows (both NULL) return the same DTO as before.
 */
describe('perp per-side trigger types (#1627)', () => {
  const PERP_RULES = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '2',
      ratio: '100',
      exec: 'limit',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '1',
      ratio: '100',
      exec: 'market',
    },
  ] as const;
  const perp = {
    ...base,
    scope: 'perp' as const,
    rules: [...PERP_RULES],
    triggerPriceType: 'mark' as const,
  };

  test('set → stored and returned', () => {
    const cols = templateStrategyColumns({
      ...perp,
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'mark',
    });
    expect([cols.tpTriggerPriceType, cols.slTriggerPriceType]).toEqual([
      'last',
      'mark',
    ]);
    const dto = toDto(rowOf(cols, 'perp'));
    expect([
      dto.triggerPriceType,
      dto.tpTriggerPriceType,
      dto.slTriggerPriceType,
    ]).toEqual(['mark', 'last', 'mark']);
    expect(tpslTemplate.safeParse(dto).success).toBe(true);
  });

  test('absent → NULL columns, DTO without the fields', () => {
    const cols = templateStrategyColumns(perp);
    expect([cols.tpTriggerPriceType, cols.slTriggerPriceType]).toEqual([
      null,
      null,
    ]);
    const dto = toDto(rowOf(cols, 'perp'));
    expect('tpTriggerPriceType' in dto).toBe(false);
    expect('slTriggerPriceType' in dto).toBe(false);
  });

  test('option templates never carry them', () => {
    const cols = templateStrategyColumns({
      ...base,
      scope: 'option',
      optionRules: OPTION_RULES,
    });
    expect([cols.tpTriggerPriceType, cols.slTriggerPriceType]).toEqual([
      null,
      null,
    ]);
  });
});
