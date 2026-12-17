import { describe, expect, test } from 'bun:test';
import type { ConditionalAmendRequest, ConditionalSpec } from '@hoko/schemas';
import { amendNeedsRefPrice } from './tpsl-amend';

/**
 * Issue #737: amending only the trail distance can also push the derived
 * hard stop line past the current price. For trailing stops that track from
 * entry (perp #698, option #734) the hard stop line = anchor × (1 ∓ trail%),
 * which the domain layer recomputes on a trail amend; previously no current
 * price was fetched here, so `hard_stop_crossed` passed without a refPrice,
 * the amend succeeded, and engine closed at the new line on its next round.
 * The check matches the preconditions of derivedHardStop exactly.
 */
const trailSl = (hardStopPrice?: string): ConditionalSpec =>
  ({
    kind: 'sl',
    positionSide: 'long',
    trigger: { source: 'mark', direction: 'risesTo', price: '100000' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '100000',
    trailing: {
      activationPrice: '100000',
      callbackPct: '1',
      ...(hardStopPrice ? { hardStopPrice } : {}),
    },
  }) as ConditionalSpec;

const patch = (p: Record<string, unknown>) =>
  ({ expectedRevision: 0, ...p }) as ConditionalAmendRequest;

describe('amendNeedsRefPrice (#737)', () => {
  test('a grouped SL trailing leg with a derived hard-stop line: even a pullback-only change needs the current price', () => {
    expect(
      amendNeedsRefPrice(
        { groupId: 'g', spec: trailSl('99000') },
        patch({ trailing: { callbackPct: '0.3' } }),
      ),
    ).toBe(true);
  });

  test('no hard-stop line / standalone leg (a user-set line is not recomputed with the pullback) / TP leg: not needed', () => {
    expect(
      amendNeedsRefPrice(
        { groupId: 'g', spec: trailSl() },
        patch({ trailing: { callbackPct: '0.3' } }),
      ),
    ).toBe(false);
    expect(
      amendNeedsRefPrice(
        { groupId: null, spec: trailSl('99000') },
        patch({ trailing: { callbackPct: '0.3' } }),
      ),
    ).toBe(false);
    expect(
      amendNeedsRefPrice(
        {
          groupId: 'g',
          spec: { ...trailSl('99000'), kind: 'tp' } as ConditionalSpec,
        },
        patch({ trailing: { callbackPct: '0.3' } }),
      ),
    ).toBe(false);
  });

  test('existing criteria unchanged: price change, source change, setting a hard-stop line need it; clearing the hard-stop line (null) does not', () => {
    const row = { groupId: null, spec: trailSl() };
    expect(amendNeedsRefPrice(row, patch({ triggerPrice: '1' }))).toBe(true);
    expect(amendNeedsRefPrice(row, patch({ triggerSource: 'mark' }))).toBe(
      true,
    );
    expect(
      amendNeedsRefPrice(row, patch({ trailing: { hardStopPrice: '95' } })),
    ).toBe(true);
    expect(
      amendNeedsRefPrice(row, patch({ trailing: { hardStopPrice: null } })),
    ).toBe(false);
  });
});
