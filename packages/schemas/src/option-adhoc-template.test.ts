import { describe, expect, test } from 'bun:test';
import type { OptionTpslRule } from './rules-shape';
import {
  optionAdhocTemplateCreate,
  TPSL_LEGACY_FORMAT_RETIRED,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * Input of option one-off strategies (the order panel's "自定义…" (Custom…),
 * Issue #455).
 *
 * It shares validation with attach / rebind "自定义" (Custom)
 * (`tpslRulesUpsert`); what's pinned here is that two shapes of the "the
 * dialog's OK works, only placing 422s" kind are rejected at the entry: no
 * rules at all, and breakeven not holding. Since #1491 phase ④ the body is
 * the option rule list only.
 */

const rule = (
  side: 'tp' | 'sl',
  value: string,
  over: Record<string, unknown> = {},
): OptionTpslRule =>
  ({
    kind: 'fixed',
    side,
    basis: 'change',
    value,
    ratio: '100',
    exec: 'market',
    source: 'premium',
    ...over,
  }) as OptionTpslRule;
const list = (...optionRules: OptionTpslRule[]) => ({
  breakevenAfterTp: false,
  optionRules,
});

describe('optionAdhocTemplateCreate', () => {
  test('a TP rule + an SL rule passes', () => {
    const r = optionAdhocTemplateCreate.safeParse(
      list(rule('tp', '50'), rule('sl', '30')),
    );
    expect(r.success).toBe(true);
  });

  test('SL only also passes (TP side omitted)', () => {
    const r = optionAdhocTemplateCreate.safeParse(list(rule('sl', '30')));
    expect(r.success).toBe(true);
  });

  test('no rule at all: rejected', () => {
    expect(
      optionAdhocTemplateCreate.safeParse({ breakevenAfterTp: false }).success,
    ).toBe(false);
    expect(optionAdhocTemplateCreate.safeParse(list()).success).toBe(false);
  });

  test('breakeven with a TP closing everything: rejected (the first fill closes out, leaving no position to protect)', () => {
    const r = optionAdhocTemplateCreate.safeParse(
      list(rule('tp', '50'), rule('sl', '30'), {
        kind: 'breakeven',
        side: 'sl',
      }),
    );
    expect(r.success).toBe(false);
  });
});

/**
 * Issue #467: one validation across all three entry points. Its subject used
 * to be risk-reward combinations (audit A1 / M1), which only the single-leg
 * format could express; since #1491 phase ④ that format is refused on all
 * three entries with the same code, so the parity now pins exactly that.
 */
describe('the retired single-leg body: same refusal across all three entry points', () => {
  const rrTrailing = {
    takeProfit: {
      triggerType: 'rr_ratio',
      execution: 'trailing',
      value: '2',
      trailingOffset: '10',
    },
    stopLoss: {
      triggerType: 'market_trigger',
      execution: 'market',
      value: '30',
    },
    breakevenAfterTp: false,
  };
  const tplOf = (rules: object) => ({
    name: 'x',
    scope: 'option',
    mode: 'all',
    isDefault: false,
    ...rules,
  });
  for (const [name, schema, wrap] of [
    ['optionAdhocTemplateCreate', optionAdhocTemplateCreate, (x: object) => x],
    ['tpslRulesUpsert', tpslRulesUpsert, (x: object) => x],
    ['tpslTemplateUpsert', tpslTemplateUpsert, tplOf],
  ] as const) {
    test(`${name}: one issue, the stable code`, () => {
      const r = schema.safeParse(wrap(rrTrailing));
      expect(r.success).toBe(false);
      expect(
        r.error?.issues.map(
          (i) => (i as { params?: { code?: string } }).params?.code,
        ),
      ).toEqual([TPSL_LEGACY_FORMAT_RETIRED]);
    });
  }
});

describe('unknown keys: the one-off entry is strict, the attach / rebind one is not tightened', () => {
  const ok = list(rule('sl', '30'));

  test('one-off entry with unknown keys: rejected (persisting entry points must not silently drop fields)', () => {
    const r = optionAdhocTemplateCreate.safeParse({ ...ok, isDefault: true });
    expect(r.success).toBe(false);
  });

  test('tpslRulesUpsert with unknown keys still passes and strips them (nested in the non-strict attach / rebind wrapper)', () => {
    const r = tpslRulesUpsert.safeParse({ ...ok, name: 'x' });
    expect(r.success).toBe(true);
    expect(r.data && 'name' in r.data).toBe(false);
  });
});
