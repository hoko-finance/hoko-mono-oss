import { describe, expect, test } from 'bun:test';
import type { OptionTpslRule } from './rules-shape';
import {
  perpAdhocTemplateCreate,
  TPSL_LEGACY_FORMAT_RETIRED,
  type TpslTemplateUpsert,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * Server-side risk validation of strategy upsert (audit A1).
 *
 * The frontend form has these rules too, but the API can be called directly
 * — financial risk control can't rely on the frontend alone. Focus on the
 * combinations of the "schema lets it through → silently ineffective
 * downstream" kind: out-of-range sizes computing trigger prices ≤0 (the
 * conditional order skips the whole leg / engine never triggers), and
 * semantically exclusive combinations.
 *
 * Since #1491 phase ④ the body is a rule list only. An option list is
 * checked rule by rule and then **through its lowered single-leg twin**
 * (`checkOptionRules` → `checkRule` / `checkBreakeven`), so the single-leg
 * bounds below still hold, asserted here on rule lists. Checks that only a
 * single-leg body could reach (risk-reward triggers, a trigger source on a
 * perp leg, fields of another execution mode, …) are gone with the format:
 * such a body gets `TPSL_LEGACY_FORMAT_RETIRED` and nothing else.
 */

const base = {
  name: '测试策略',
  scope: 'option',
  mode: 'all',
  breakevenAfterTp: false,
  isDefault: false,
} as const;

const fixed = (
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
    ...over,
  }) as OptionTpslRule;
const trailing = (
  side: 'tp' | 'sl',
  cb: string,
  over: Record<string, unknown> = {},
): OptionTpslRule =>
  ({
    kind: 'trailing',
    side,
    actBasis: 'change',
    ...(side === 'tp' ? { act: '10' } : {}),
    cbMode: 'ratio',
    cb,
    ratio: '100',
    ...over,
  }) as OptionTpslRule;
const breakeven: OptionTpslRule = { kind: 'breakeven', side: 'sl' };

const body = (optionRules: OptionTpslRule[]) => ({ ...base, optionRules });

/**
 * Text of the first issue (what the server's defaultHook returns to users)
 */
function reject(input: unknown): string {
  const r = tpslTemplateUpsert.safeParse(input);
  if (r.success) throw new Error('expected validation to fail');
  return r.error.issues[0]?.message ?? '';
}

function accept(input: unknown): TpslTemplateUpsert {
  const r = tpslTemplateUpsert.safeParse(input);
  if (!r.success) {
    throw new Error(`expected pass, got: ${r.error.issues[0]?.message}`);
  }
  return r.data;
}

describe('trigger price source', () => {
  test('perp_mark is a valid source on an option rule (Discussion #260)', () => {
    const tpl = accept(body([fixed('sl', '10', { source: 'perp_mark' })]));
    expect(tpl.optionRules?.[0]).toMatchObject({ source: 'perp_mark' });
  });
});

describe('SL pct upper bound', () => {
  test('≥100% rejected: trigger price ≤0, and a cross-instrument source would silently skip the whole SL leg', () => {
    expect(reject(body([fixed('sl', '150')]))).toContain('止损幅度需小于 100%');
    expect(reject(body([fixed('sl', '100')]))).toContain('止损幅度需小于 100%');
  });

  test('<100% allowed', () => {
    expect(accept(body([fixed('sl', '99.99')])).optionRules?.[0]).toMatchObject(
      { value: '99.99' },
    );
  });

  test('staged SL validated per stage', () => {
    expect(
      reject(
        body([
          fixed('sl', '50', { ratio: '50' }),
          fixed('sl', '120', { ratio: '50' }),
        ]),
      ),
    ).toContain('止损各档触发幅度需小于 100%');
  });

  /**
   * Under-full sides (Discussion #255): one rule "close 50%" lowers to a
   * one-stage staged leg, no bounds on the total — the under-full part of the
   * position has no protection on this side, flagged by the frontend; above
   * 100 is first come first served (Issue #729, engine caps at the group's
   * remainder).
   */
  test('staged: one stage allowed, total < 100 allowed, total > 100 allowed', () => {
    accept(body([fixed('sl', '20', { ratio: '50' })]));
    accept(
      body([
        fixed('sl', '20', { ratio: '40' }),
        fixed('sl', '40', { ratio: '30' }),
      ]),
    );
    accept(
      body([
        fixed('sl', '20', { ratio: '60' }),
        fixed('sl', '40', { ratio: '60' }),
      ]),
    );
  });

  test('TP is exempt (premiums can multiply several times)', () => {
    accept(body([fixed('tp', '300')]));
  });
});

describe('trailing TP/SL callback pct', () => {
  test('≥100% rejected: callback trigger price ≤0, so the engine trailingHit never holds', () => {
    // The panel would show "监控中" (Monitoring) while it's actually a dead
    // order that never triggers — more dangerous than an error
    expect(reject(body([trailing('sl', '150')]))).toContain('回调幅度');
    expect(reject(body([trailing('tp', '100')]))).toContain('回调幅度');
  });

  test('(0,100) allowed', () => {
    accept(body([trailing('sl', '99')]));
    accept(body([trailing('tp', '0.5')]));
  });
});

describe('fields unrelated to the execution mode rejected', () => {
  test('a limit offset on a market rule is rejected: the offset is never read', () => {
    expect(reject(body([fixed('sl', '10', { offsetPct: '1' })]))).toContain(
      '限价偏移只在限价执行下生效',
    );
    accept(body([fixed('sl', '10', { exec: 'limit', offsetPct: '1' })]));
  });
});

/**
 * Audit 2026-09-03 (high severity): H3 changed the limit offset's semantics
 * from "signed addition" to an **absolute-value concession size**, so `100`
 * went from "double" to "concede the full 100% = order price zero", while the
 * upper bound was still inclusive then. Such values passed all the way until
 * the moment of trigger, when the executor computed 0 → invalid_limit_price,
 * non-retryable → leg terminal failed, protection evaporating exactly when
 * needed.
 */
describe('limit offset bounds (exclusive at both ends)', () => {
  const limitTp = (offset: string) =>
    body([fixed('tp', '10', { exec: 'limit', offsetPct: offset })]);

  test('100 and -100 rejected: a full 100% concession makes the order price exactly 0', () => {
    expect(reject(limitTp('100'))).toContain('限价偏移');
    expect(reject(limitTp('-100'))).toContain('限价偏移');
  });

  test('anything beyond either end rejected', () => {
    expect(reject(limitTp('150'))).toContain('限价偏移');
    expect(reject(limitTp('-150'))).toContain('限价偏移');
  });

  test('valid values right at the bound still pass', () => {
    expect(accept(limitTp('99.99')).optionRules?.[0]).toMatchObject({
      offsetPct: '99.99',
    });
  });
});

/**
 * Breakeven ratchet preconditions (see checkBreakeven, run on the option
 * list's lowered twin). All of these used to pass, and the stored strategy
 * would promise "首次止盈后保本止损" (Breakeven SL after first TP) in the
 * panel summary while nothing would happen on the engine side.
 */
describe('breakeven SL preconditions', () => {
  const stagedTp = [
    fixed('tp', '30', { ratio: '50' }),
    fixed('tp', '60', { ratio: '50' }),
  ];
  const singleSl = fixed('sl', '30');

  test('staged TP + premium-source SL: allowed', () => {
    accept(body([...stagedTp, singleSl, breakeven]));
  });

  test('no TP: rejected', () => {
    expect(reject(body([singleSl, breakeven]))).toContain('需先启用止盈');
  });

  test('a TP closing everything at once: rejected (no position left to protect)', () => {
    expect(reject(body([fixed('tp', '50'), singleSl, breakeven]))).toContain(
      '没有剩余仓位可保',
    );
    expect(reject(body([trailing('tp', '5'), singleSl, breakeven]))).toContain(
      '没有剩余仓位可保',
    );
  });

  test('one rule closing 50%: allowed (#974)', () => {
    accept(body([fixed('tp', '30', { ratio: '50' }), singleSl, breakeven]));
  });

  test('no SL (#1645): allowed — the breakeven backstop is then the whole stop', () => {
    accept(body([...stagedTp, breakeven]));
    accept(body([fixed('tp', '30', { ratio: '50' }), breakeven]));
    expect(reject(body([fixed('tp', '50'), breakeven]))).toContain(
      '没有剩余仓位可保',
    );
  });

  test('cross-instrument-source SL: rejected (monitor skips SL legs on non-premium sources)', () => {
    expect(
      reject(
        body([
          ...stagedTp,
          fixed('sl', '30', { source: 'underlying' }),
          breakeven,
        ]),
      ),
    ).toContain('权利金触发源');
  });

  test('the strategy-level switch is not the breakeven rule', () => {
    expect(
      reject({
        ...body([...stagedTp, singleSl]),
        breakevenAfterTp: true,
      }),
    ).toContain('规则清单里的保本是一条规则');
  });
});

describe('trigger by price (basis=price, Issue #492)', () => {
  test('strategy templates reject trigger prices', () => {
    expect(
      reject(body([fixed('tp', '82000', { basis: 'price', exec: 'limit' })])),
    ).toBe('策略模板不支持按价格触发（价位只对具体一笔有意义），请改用幅度');
  });

  test('one specific order (custom rules) accepts them; an SL by price is not bound by "pct < 100%"', () => {
    expect(
      tpslRulesUpsert.safeParse({
        breakevenAfterTp: false,
        optionRules: [
          fixed('sl', '1', { basis: 'price', source: 'underlying' }),
        ],
      }).success,
    ).toBe(true);
  });
});

/**
 * #746: per-rule close ratio (0, 100]; the same-side total still has no cap
 * (first come first served, #695 / #729).
 */
describe('per-rule close ratio upper bound (#746)', () => {
  test('ratio = 100 allowed, > 100 rejected', () => {
    accept(body([fixed('tp', '10')]));
    expect(reject(body([fixed('tp', '10', { ratio: '150' })]))).toContain(
      '平仓比例需在 0–100% 之间',
    );
    expect(
      reject(
        body([
          fixed('tp', '10', { ratio: '50' }),
          trailing('tp', '5', { ratio: '250' }),
        ]),
      ),
    ).toContain('平仓比例需在 0–100% 之间');
  });

  test('same-side total > 100 still allowed (first come first served)', () => {
    accept(
      body([
        fixed('tp', '10', { ratio: '60' }),
        fixed('tp', '20', { ratio: '100' }),
        trailing('tp', '5', { act: '30', ratio: '80' }),
      ]),
    );
  });
});

describe('the retired single-leg body (#1491 phase ④)', () => {
  test('whatever it carries, one issue with the stable code', () => {
    for (const leg of [
      { triggerType: 'rr_ratio', execution: 'market', value: '2' },
      { triggerType: 'market_trigger', execution: 'market', value: '150' },
      {
        triggerType: 'market_trigger',
        execution: 'market',
        value: '10',
        triggerPriceSource: 'premium',
      },
    ]) {
      for (const scope of ['option', 'perp'] as const) {
        const r = tpslTemplateUpsert.safeParse({
          ...base,
          scope,
          takeProfit: leg,
        });
        expect(r.success).toBe(false);
        expect(
          r.error?.issues.map(
            (i) => (i as { params?: { code?: string } }).params?.code,
          ),
        ).toEqual([TPSL_LEGACY_FORMAT_RETIRED]);
      }
    }
  });
});

describe('per-side trigger types (#1627)', () => {
  const perp = {
    name: 't',
    scope: 'perp',
    mode: 'all',
    isDefault: false,
    breakevenAfterTp: false,
    triggerPriceType: 'mark',
    rules: [
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: '2',
        ratio: '100',
        exec: 'market',
      },
    ],
  };
  test('accepted with a perp rule list', () => {
    expect(
      tpslTemplateUpsert.safeParse({
        ...perp,
        tpTriggerPriceType: 'last',
        slTriggerPriceType: 'mark',
      }).success,
    ).toBe(true);
  });
  test('refused off the enum', () => {
    expect(
      tpslTemplateUpsert.safeParse({ ...perp, tpTriggerPriceType: 'premium' })
        .success,
    ).toBe(false);
  });
  test('refused without a perp rule list', () => {
    const { rules: _r, ...noRules } = perp;
    expect(
      tpslTemplateUpsert.safeParse({ ...noRules, tpTriggerPriceType: 'last' })
        .success,
    ).toBe(false);
  });
  test('adhoc create takes them optionally', () => {
    const body = { rules: perp.rules, triggerPriceType: 'mark' };
    expect(perpAdhocTemplateCreate.safeParse(body).success).toBe(true);
    expect(
      perpAdhocTemplateCreate.safeParse({
        ...body,
        tpTriggerPriceType: 'last',
        slTriggerPriceType: 'mark',
      }).success,
    ).toBe(true);
  });
});
