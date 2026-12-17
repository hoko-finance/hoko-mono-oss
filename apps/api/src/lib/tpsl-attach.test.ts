import { describe, expect, test } from 'bun:test';
import type { TpslRule } from '@hoko/schemas';
import { optionRulesOfLegs } from '../../../../packages/schemas/src/planners/legs-testkit';
import { planOptionTpsl } from './tpsl-attach';

/** Premium 0.02 (coin-margined quote basis), buyer position */
const ENTRY = '0.02';

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/**
 * Cases are written in single-leg notation; the carrier reasons read the
 * stored rule list (#1619), so each case is raised to the list a template
 * stores
 */
const planOf = (
  legs: { takeProfit?: TpslRule; stopLoss?: TpslRule },
  entry: string,
  breakevenAfterTp = false,
) =>
  planOptionTpsl(
    {
      breakevenAfterTp: false,
      optionRules: optionRulesOfLegs({ ...legs, breakevenAfterTp }),
    },
    entry,
  );

/**
 * Options have one carrier, platform legs (#1481): every leg comes back in
 * `deferred`. The reason codes are user-facing (web maps each to copy) and
 * must stay what they were when the native half still existed — these cases
 * pin them.
 */
describe('planOptionTpsl', () => {
  test('limit + premium single-shot legs → native_attach_unsupported (no exchange attaches option TP/SL)', () => {
    const plan = planOf(
      {
        takeProfit: rule({ value: '30', execution: 'limit' }),
        stopLoss: rule({ value: '20', execution: 'limit' }),
      },
      ENTRY,
    );
    expect(plan).toEqual({
      deferred: [
        { leg: 'takeProfit', reason: 'native_attach_unsupported' },
        { leg: 'stopLoss', reason: 'native_attach_unsupported' },
      ],
    });
    expect(
      planOf({ takeProfit: rule({ value: '30', execution: 'limit' }) }, ENTRY)
        .deferred,
    ).toEqual([{ leg: 'takeProfit', reason: 'native_attach_unsupported' }]);
  });

  test('shapes with their own reason: cross-contract trigger source / premium_last / staged / trailing / SL ≥100%', () => {
    const plan = planOf(
      {
        takeProfit: rule({
          value: '30',
          triggerPriceSource: 'spot',
        }),
        stopLoss: rule({ value: '100' }),
      },
      ENTRY,
    );
    expect(plan.deferred).toEqual([
      { leg: 'takeProfit', reason: 'cross_instrument_source' },
      { leg: 'stopLoss', reason: 'sl_beyond_max_loss' },
    ]);

    const last = planOf(
      {
        takeProfit: rule({
          value: '30',
          execution: 'limit',
          triggerPriceSource: 'premium_last',
        }),
      },
      ENTRY,
    );
    expect(last.deferred).toEqual([
      { leg: 'takeProfit', reason: 'premium_last_source' },
    ]);

    const staged = planOf(
      {
        takeProfit: rule({
          execution: 'staged',
          stages: [
            { value: '20', ratio: '50' },
            { value: '40', ratio: '50' },
          ],
        }),
        stopLoss: rule({
          execution: 'trailing',
          value: '10',
          trailingOffset: '5',
        }),
      },
      ENTRY,
    );
    expect(staged.deferred.map((d) => d.reason)).toEqual([
      'staged_execution',
      'trailing_execution',
    ]);
  });

  test('non-positive premium / trigger value → throws (upper layer returns template_invalid)', () => {
    expect(() => planOf({ takeProfit: rule({ value: '30' }) }, '0')).toThrow();
    expect(() => planOf({ takeProfit: rule({ value: '0' }) }, ENTRY)).toThrow();
  });

  // Audit M2-8: market execution has its own reason (engine's IOC executor)
  test('market execution → market_execution', () => {
    const plan = planOf(
      {
        takeProfit: rule({ value: '30' }),
        stopLoss: rule({ value: '20' }),
      },
      ENTRY,
    );
    expect(plan.deferred).toEqual([
      { leg: 'takeProfit', reason: 'market_execution' },
      { leg: 'stopLoss', reason: 'market_execution' },
    ]);
  });

  // Audit M6: the breakeven ratchet reason takes precedence for legs with no
  // reason of their own; legs with one keep it
  test('breakevenAfterTp → breakeven_requires_platform for legs without their own reason', () => {
    const plan = planOf(
      {
        takeProfit: rule({ value: '30', execution: 'limit' }),
        stopLoss: rule({ value: '20', execution: 'limit' }),
      },
      ENTRY,
      true,
    );
    expect(plan.deferred).toEqual([
      { leg: 'takeProfit', reason: 'breakeven_requires_platform' },
      { leg: 'stopLoss', reason: 'breakeven_requires_platform' },
    ]);

    const mixed = planOf(
      {
        takeProfit: rule({ value: '30', execution: 'limit' }),
        stopLoss: rule({
          execution: 'trailing',
          value: '10',
          trailingOffset: '5',
        }),
      },
      ENTRY,
      true,
    );
    expect(mixed.deferred).toEqual([
      { leg: 'takeProfit', reason: 'breakeven_requires_platform' },
      { leg: 'stopLoss', reason: 'trailing_execution' },
    ]);
  });

  // Audit M2: one leg with its own reason pulls the other along
  test('carrier exclusivity: TP limit + SL market → TP reports carrier_exclusive', () => {
    const plan = planOf(
      {
        takeProfit: rule({ value: '20', execution: 'limit' }),
        stopLoss: rule({ value: '10' }),
      },
      '0.05',
    );
    expect(plan.deferred).toEqual([
      { leg: 'takeProfit', reason: 'carrier_exclusive' },
      { leg: 'stopLoss', reason: 'market_execution' },
    ]);
  });

  /**
   * A trigger price entered as a price (`triggerPrice`, Issue #492) has its
   * own reason; previously this path used `Number(undefined)` as the
   * distance, failing the whole order with 422 template_invalid.
   */
  test('premium + limit + triggerPrice → absolute_trigger_price, no throw', () => {
    const plan = planOf(
      {
        takeProfit: rule({ execution: 'limit', triggerPrice: '0.03' }),
        stopLoss: rule({ value: '20', execution: 'limit' }),
      },
      ENTRY,
    );
    expect(plan.deferred).toEqual([
      { leg: 'takeProfit', reason: 'absolute_trigger_price' },
      { leg: 'stopLoss', reason: 'carrier_exclusive' },
    ]);
  });
});

/**
 * Custom-rule re-attach (2026-09-16): two attribution invariants on the
 * re-attach path.
 *
 * Source assertions rather than running `attachCore`: it needs DB, Redis, an
 * exchange client and a close lock; bringing all that up to check two
 * assignments isn't worth it, and these two are exactly what **regressions
 * most easily change back** ("only append history when a snapshot exists"
 * looks right, until the re-attach source can change).
 */
describe('attachCore: current-state attribution on attach', () => {
  test('every attach rewrites currentTemplate (not only when the first snapshot is created)', async () => {
    const src = await Bun.file(
      new URL('./tpsl-amend.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('async function attachCore'),
      src.indexOf('function errMsg'),
    );
    expect(fn.length).toBeGreaterThan(0);
    // The attribution object is computed once outside both branches, then
    // spread into the "existing snapshot" (in-place SQL,
    // attributionPatchSql) and "new snapshot" (spread) paths
    const attributionAt = fn.indexOf('const attribution = {');
    const snapshotAt = fn.indexOf('const snapshot: OrderTpslSnapshot');
    expect(attributionAt).toBeGreaterThan(-1);
    expect(attributionAt).toBeLessThan(snapshotAt);
    const after = fn.slice(snapshotAt);
    expect(after).toContain('attributionPatchSql(attribution, amendment)');
    expect(after.match(/\.\.\.attribution/g)?.length).toBe(1);
  });

  test('custom attach clears the attribution columns (same basis as rebinding); only template attach writes template_id', async () => {
    const src = await Bun.file(
      new URL('./tpsl-amend.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('async function attachCore'),
      src.indexOf('function errMsg'),
    );
    expect(fn).toContain('templateId: template ? template.id : null');
    expect(fn).toContain('templateVersion: template ? template.version : null');
    // The rule source is always source.rules — reading template.takeProfit
    // directly would fail to build custom legs
    expect(fn).toContain('template: rules,');
    expect(fn).not.toMatch(/deferred = \[[\s\S]{0,80}template\.takeProfit/);
  });
});

/**
 * Switching back to a template must clear `currentRules` (added in code
 * review, when rebind and re-attach both wrote it; rebind went with #1492
 * stage 7, the invariant stays on re-attach).
 *
 * If it weren't cleared, after a custom → template change the panel's
 * currentRules would still read the stale custom text (option-activity's
 * currentRulesOf reads it first), and when the new template only sets TP, a
 * nonexistent SL would be shown as an active leg.
 */
describe('attachCore: switching back to a template must clear currentRules', () => {
  test('written explicitly (not a "delete if present" branch)', async () => {
    const src = await Bun.file(
      new URL('./tpsl-amend.ts', import.meta.url),
    ).text();
    const attach = src.slice(
      src.indexOf('async function attachCore'),
      src.indexOf('function errMsg'),
    );
    expect(attach).toContain('currentRules: template ? undefined : rules');
  });
});
