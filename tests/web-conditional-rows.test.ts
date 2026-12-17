import { describe, expect, test } from 'bun:test';
import {
  conditionalTriggerBrief,
  triggerSourceLabel,
} from '../apps/web/src/lib/conditional-rows';

/**
 * The trigger source name is **a fact on the leg**, not guessed from the
 * page. The option amend dialog once hardcoded "权利金" (premium) for the whole
 * table, so an SL triggering on the underlying price at 77,000 was printed as
 * "权利金 ≤ 77,000.95" (premium ≤ 77,000.95) — while that order's premium
 * was 0.192.
 *
 * The assertions deliberately **don't compare specific translations**:
 * `t()`'s language follows the process under bun test, and the module
 * registry is shared in a full run (if an earlier file switched languages,
 * this follows). The four sources are all distinct, basis overrides source,
 * and unknown sources pass through verbatim — these three hold in any
 * language, and they're exactly the checks the "one name for the whole
 * table" and "ignoring basis" regressions would break.
 */
describe('trigger source short names', () => {
  type Trig = Parameters<typeof triggerSourceLabel>[0];
  const trig = (source: string, basis?: 'index' | 'mark'): Trig =>
    ({
      source,
      direction: 'fallsTo',
      price: '56000',
      ...(basis ? { basis } : {}),
    }) as Trig;

  test('option sources each have their own name (one name for the whole table was that bug); underlying and spot share a name', () => {
    const names = (['premium', 'underlying', 'perp'] as const).map((s) =>
      triggerSourceLabel(trig(s)),
    );
    expect(new Set(names).size).toBe(3);
    expect(names.every((n) => n.trim() !== '')).toBe(true);
    // underlying and spot yield the same number (the underlying's USD index,
    // measured on both exchanges), so the name should be the same too — two
    // names side by side would make users think switching sources moves the
    // trigger line (Discussion #260)
    expect(triggerSourceLabel(trig('spot'))).toBe(
      triggerSourceLabel(trig('underlying')),
    );
  });

  test('basis only qualifies the perp source: perp + mark is "underlying mark price", separate from the own mark price of the perp leg', () => {
    expect(triggerSourceLabel(trig('perp', 'mark'))).not.toBe(
      triggerSourceLabel(trig('perp')),
    );
    expect(triggerSourceLabel(trig('perp', 'mark'))).not.toBe(
      triggerSourceLabel(trig('mark', 'mark')),
    );
    /**
     * The `basis:'index'` on `spot` / `underlying` is **redundant**, not
     * another track: the underlying index source is the index price itself.
     * Early versions unconditionally wrote `basis: entry.basis` (commit
     * 5da9778), and such existing rows were for a time printed with the perp
     * leg's short name "指数价" (index price), mismatching the other
     * underlying legs' "标的指数价" (underlying index price) in the same table
     * as well as the amend dialog's prefill (#299 re-review).
     */
    expect(triggerSourceLabel(trig('spot', 'index'))).toBe(
      triggerSourceLabel(trig('spot')),
    );
    expect(triggerSourceLabel(trig('underlying', 'index'))).toBe(
      triggerSourceLabel(trig('underlying')),
    );
    // perp + index has never been produced by any writer, so don't invent a
    // third meaning: print it by its own source name
    expect(triggerSourceLabel(trig('perp', 'index'))).toBe(
      triggerSourceLabel(trig('perp')),
    );
  });

  test('unknown source codes are printed as is, no name invented', () => {
    expect(triggerSourceLabel(trig('brand_new'))).toBe('brand_new');
  });

  test('shorthand shares its source with source names: changing a source touches one place', () => {
    const brief = conditionalTriggerBrief({
      trigger: trig('underlying'),
    } as Parameters<typeof conditionalTriggerBrief>[0]);
    expect(brief).toBe(`${triggerSourceLabel(trig('underlying'))} ≤ 56000`);
  });
});
