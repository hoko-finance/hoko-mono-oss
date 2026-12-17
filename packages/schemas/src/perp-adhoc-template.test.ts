import { describe, expect, test } from 'bun:test';
import {
  PERP_RULES_LOWER_REASON_MESSAGE,
  perpAdhocTemplateCreate,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * Input of one-off strategies (the order panel's "自定义…" (Custom…), Issue
 * #444).
 *
 * What's pinned is "what's stored must be placeable": storing rules certain
 * to 422 at placement when the dialog's OK is clicked means users see
 * "自定义" (Custom) selected and only get an error on placing, with the cause
 * one step removed from what they just did in the dialog.
 */

const fixed = (over: Record<string, unknown> = {}) => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value: '5',
  ratio: '100',
  exec: 'market',
  ...over,
});

describe('perpAdhocTemplateCreate', () => {
  test('single TP + single SL (the most common shape) passes', () => {
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [fixed(), fixed({ side: 'sl', value: '2' })],
      triggerPriceType: 'mark',
    });
    expect(r.success).toBe(true);
  });

  test('staged + trailing tail passes (a platform shape that can be lowered)', () => {
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [
        fixed({ value: '3', ratio: '50' }),
        {
          kind: 'trailing',
          side: 'tp',
          actBasis: 'change',
          act: '6',
          cbMode: 'ratio',
          cb: '1',
          ratio: '50',
        },
      ],
      triggerPriceType: 'last',
    });
    expect(r.success).toBe(true);
  });

  test('ROE basis with no leverage to convert: rejected (frontend always stores price change, #924)', () => {
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [fixed({ basis: 'roi', value: '20' })],
      triggerPriceType: 'last',
    });
    expect(r.success).toBe(false);
    // The message is human-readable, not a reason code (Issue #467: it used to
    // spell out "挂不出去（basis_unsupported）" (Can't be placed
    // (basis_unsupported)))
    expect(r.error?.issues[0]?.message).toBe(
      PERP_RULES_LOWER_REASON_MESSAGE.sizing_required,
    );
    expect(r.error?.issues[0]?.message).not.toMatch(/[a-z]_[a-z]/);
  });

  test('staged SL with limit cannot be lowered: rejected (TP side allowed, #696)', () => {
    expect(
      perpAdhocTemplateCreate.safeParse({
        rules: [
          fixed({ value: '3', ratio: '50', exec: 'limit' }),
          fixed({ value: '6', ratio: '50' }),
        ],
        triggerPriceType: 'last',
      }).success,
    ).toBe(true);
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [
        fixed({ side: 'sl', value: '3', ratio: '50', exec: 'limit' }),
        fixed({ side: 'sl', value: '6', ratio: '50' }),
      ],
      triggerPriceType: 'last',
    });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe(
      PERP_RULES_LOWER_REASON_MESSAGE.staged_limit_unsupported,
    );
  });

  test('checkPerpRules still applies: SL ≥ 100% rejected', () => {
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [fixed({ side: 'sl', value: '100' })],
      triggerPriceType: 'last',
    });
    expect(r.success).toBe(false);
  });

  test('name / category / default flag not accepted: fixed by the server', () => {
    const r = perpAdhocTemplateCreate.safeParse({
      rules: [fixed()],
      triggerPriceType: 'last',
      isDefault: true,
    });
    expect(r.success).toBe(false);
  });

  test('empty rules rejected', () => {
    expect(
      perpAdhocTemplateCreate.safeParse({ rules: [], triggerPriceType: 'last' })
        .success,
    ).toBe(false);
  });
});

test('lowering reason copy: every message is plain Chinese prose with no reason code', () => {
  for (const [code, text] of Object.entries(PERP_RULES_LOWER_REASON_MESSAGE)) {
    expect(text).not.toContain(code);
    expect(text).not.toMatch(/[a-z]_[a-z]/);
    expect(text.length).toBeGreaterThan(0);
  }
});

describe('regular strategy upsert does not accept adhoc', () => {
  test('client-sent adhoc: true is stripped; a regular strategy cannot be created as a hidden row', () => {
    const r = tpslTemplateUpsert.safeParse({
      name: 'x',
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      isDefault: false,
      rules: [fixed()],
      triggerPriceType: 'last',
      adhoc: true,
    });
    expect(r.success).toBe(true);
    expect(r.data && 'adhoc' in r.data).toBe(false);
  });
});
