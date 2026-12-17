import { describe, expect, test } from 'bun:test';
import {
  LIQUIDATION_BUCKETS,
  LIQUIDATION_IMMINENT_BUCKET,
  LIQUIDATION_PROTECTED_BUCKET,
} from '@hoko/position-risk';
import type { PositionTpslLeg } from '@hoko/schemas';
import { liquidationAlertDecision, wrongSideStopLossDecision } from './monitor';

/**
 * The liquidation alert's **three-state behavior**: effective protection
 * downgrades / ineffective protection reports every bucket / `tpsl` not read
 * reports every bucket (fail-open).
 *
 * The judgement is a pure function (`liquidationAlertDecision`), so this group
 * touches no DB and sends nothing — what really needs pinning isn't "how to
 * query and send" but "when to send less". Sending one fewer looks exactly
 * like sending none in a test; only walking every bucket one by one reveals
 * the difference.
 */

/**
 * Long: entry 100000, liquidation 50000. A wide buffer range (roughly a 2x
 * position) is necessary — with a range too narrow, the most severe bucket
 * itself falls into the "<2% from liquidation" absolute fallback bucket, all
 * buckets get overtaken by the fallback before the walk finishes, and the
 * test can't observe the downgrade.
 */
const LONG = {
  side: 'long' as const,
  liquidationPrice: 50000,
  entryPrice: 100000,
  quantity: 1,
};

/**
 * Mark price at `used`% of buffer used (over the entry 100000 → liquidation
 * 50000 range)
 */
function markAt(used: number): number {
  return 100000 - (100000 - 50000) * (used / 100);
}

/**
 * Full-size market SL at 55000 (far enough from liquidation, and not yet
 * crossed at any of the three bucket sample points)
 */
const GOOD_LEG: PositionTpslLeg = {
  leg: 'stopLoss',
  orderId: 'algo-1',
  triggerPrice: '55000',
  source: 'mark',
  execution: 'market',
};

/**
 * Walk each bucket at the usage ratio just entering it, returning the bucket
 * values that would actually be sent
 */
function bucketsFiredWith(tpsl: PositionTpslLeg[] | null): number[] {
  const fired: number[] = [];
  for (const used of LIQUIDATION_BUCKETS) {
    const decision = liquidationAlertDecision({
      ...LONG,
      markPrice: markAt(used),
      tpsl,
    });
    if (decision) fired.push(decision.bucketPct);
  }
  return fired;
}

/**
 * A single shot right at the liquidation price (<2% away), for the absolute
 * fallback bucket only
 */
function imminent(tpsl: PositionTpslLeg[] | null): number | undefined {
  return liquidationAlertDecision({ ...LONG, markPrice: 50900, tpsl })
    ?.bucketPct;
}

describe('no protection (or unreadable): all tiers as usual', () => {
  test('empty array (really no SL) → three tiers + the absolute fallback tier all send', () => {
    expect(bucketsFiredWith([])).toEqual([...LIQUIDATION_BUCKETS]);
    expect(imminent([])).toBe(LIQUIDATION_IMMINENT_BUCKET);
  });

  /**
   * **The core test of this file.** NULL in `perp_positions.tpsl` means "not
   * read", not "none" (the column comment fixes this): exchange doesn't
   * implement getPositionTpsl, read failure during sync, or an old snapshot
   * from before the column shipped all land here. Treating NULL as
   * "protected" and going silent means the whole alert vanishes exactly when
   * markets are wildest and sync is most likely to break — the one moment the
   * user needs it.
   *
   * If this ever gets inverted, the symptom is **nothing gets sent**: no
   * error, no log, monitoring just shows "fewer alerts today", discovered only
   * after the user gets liquidated.
   */
  test('tpsl is NULL (not read) → sends all tiers like a naked position, never silenced', () => {
    expect(bucketsFiredWith(null)).toEqual([...LIQUIDATION_BUCKETS]);
    expect(imminent(null)).toBe(LIQUIDATION_IMMINENT_BUCKET);
  });

  test('NULL carries unknown into the notification, so the body never falsely claims "you have a stop-loss"', () => {
    const d = liquidationAlertDecision({
      ...LONG,
      markPrice: markAt(85),
      tpsl: null,
    });
    expect(d?.protection.effective).toBe(false);
    expect(d?.protection.flaws).toEqual(['unknown']);
  });
});

describe('valid protection: downgraded to a single send at the strictest tier', () => {
  test('earlier tiers do not send, the strictest tier sends one', () => {
    expect(bucketsFiredWith([GOOD_LEG])).toEqual([
      LIQUIDATION_PROTECTED_BUCKET,
    ]);
  });

  /**
   * The absolute fallback bucket (<2% from liquidation) is stricter than the
   * most severe bucket and still fires — downgrading only means "skip the
   * earlier buckets", not "mute the last call". Still only one a day: the
   * downgrade key carries no bucket (see notifyLiquidationRisk's dedupeKey),
   * so 85 and 100 share one key.
   */
  test('right at the liquidation price, valid protection still sends that one alert', () => {
    // SL at 50600: still above the liquidation price with enough slippage
    // margin, and not yet crossed by 50900
    const d = liquidationAlertDecision({
      ...LONG,
      markPrice: 50900,
      tpsl: [{ ...GOOD_LEG, triggerPrice: '50600' }],
    });
    expect(d?.protection.effective).toBe(true);
    expect(d?.bucketPct).toBe(LIQUIDATION_IMMINENT_BUCKET);
  });

  test('the downgraded alert carries the trigger price so the body can say "your stop-loss is at X"', () => {
    const d = liquidationAlertDecision({
      ...LONG,
      markPrice: markAt(LIQUIDATION_PROTECTED_BUCKET),
      tpsl: [GOOD_LEG],
    });
    expect(d?.protection.effective).toBe(true);
    expect(d?.protection.triggerPrice).toBe(55000);
  });

  /**
   * Self-correcting: once price crosses the SL trigger price, that leg is no
   * longer one that "triggers before liquidation" (it should have filled and
   * didn't), the criterion invalidates itself, and alerts return to every
   * bucket. **SL placed but not filled** is exactly when it should sound.
   */
  test('once price crosses the SL trigger price, protection is void → back to all tiers', () => {
    // 54000 is already below the SL trigger 55000: that SL should have
    // filled, yet the position remains
    const d = liquidationAlertDecision({
      ...LONG,
      markPrice: 54000,
      tpsl: [GOOD_LEG],
    });
    expect(d?.protection.effective).toBe(false);
    expect(d?.protection.flaws).toContain('already_passed');
    expect(d?.bucketPct).toBe(85);
  });
});

describe('invalid protection: all tiers as usual, with the reason', () => {
  test.each([
    [
      '挂在爆仓价的另一侧',
      { ...GOOD_LEG, triggerPrice: '49000' },
      'wrong_side',
    ],
    [
      '限价执行',
      { ...GOOD_LEG, execution: 'limit' as const },
      'limit_execution',
    ],
    ['被交易所暂停', { ...GOOD_LEG, paused: true }, 'paused'],
    ['只覆盖三成', { ...GOOD_LEG, quantity: '0.3' }, 'partial_coverage'],
  ])('%s → all tiers send, flaws names %s', (_label, leg, flaw) => {
    expect(bucketsFiredWith([leg])).toEqual([...LIQUIDATION_BUCKETS]);
    const d = liquidationAlertDecision({
      ...LONG,
      markPrice: markAt(50),
      tpsl: [leg],
    });
    expect(d?.protection.flaws).toContain(flaw as never);
  });
});

describe('still silent when there is nothing to report', () => {
  test('moving out of danger (liquidation price above the mark price instead): no alert with or without an SL', () => {
    for (const tpsl of [null, [], [GOOD_LEG]]) {
      expect(
        liquidationAlertDecision({
          ...LONG,
          liquidationPrice: 110000,
          markPrice: 95000,
          tpsl,
        }),
      ).toBeUndefined();
    }
  });

  test('buffer consumption not yet in the widest tier → no alert', () => {
    expect(
      liquidationAlertDecision({
        ...LONG,
        markPrice: markAt(40),
        tpsl: null,
      }),
    ).toBeUndefined();
  });

  /**
   * With a dirty entry price the usage ratio can't be computed, leaving only
   * the single "<2% from liquidation" absolute fallback shot
   */
  test('missing open price: consumption ratio cannot be computed, only the absolute fallback tier remains', () => {
    const noEntry = { ...LONG, entryPrice: undefined };
    expect(
      liquidationAlertDecision({
        ...noEntry,
        markPrice: markAt(85),
        tpsl: null,
      })?.bucketPct,
    ).toBeUndefined();
    expect(
      liquidationAlertDecision({ ...noEntry, markPrice: 50900, tpsl: null })
        ?.bucketPct,
    ).toBe(LIQUIDATION_IMMINENT_BUCKET);
  });
});

/**
 * The **independent alert** for a wrong-side SL (Issue #281).
 *
 * This group pins "it's independent of buckets" — the criterion itself
 * (which side counts as wrong) is pinned in `@hoko/position-risk`'s tests;
 * here only the **trigger condition** and **dedupe fingerprint** matter: if
 * the former becomes "only judged after hitting a bucket", the notification
 * degrades into a mention in the liquidation alert body (exactly what this
 * Issue set out to change); if the latter is hardcoded, the flip back is
 * never received.
 */
describe('wrong side: independent of tiers', () => {
  /**
   * Below the liquidation price 50000: it can never trigger first
   */
  const WRONG_LEG: PositionTpslLeg = {
    leg: 'stopLoss',
    orderId: 'algo-2',
    triggerPrice: '49000',
    source: 'mark',
    execution: 'market',
  };

  function wrongSideAt(markPrice: number, liquidationPrice = 50000) {
    return wrongSideStopLossDecision({
      side: 'long',
      markPrice,
      liquidationPrice,
      tpsl: [WRONG_LEG],
    });
  }

  /**
   * **The core test of this group.** Only 20% of the buffer used, no bucket
   * entered (the `bucketsFiredWith` path returns nothing here), yet this SL is
   * just as broken and should be reported once found — the user still has
   * time to calmly fix the price.
   */
  test('alerts even when no tier has been entered: it is not "one tier more dangerous"', () => {
    const mark = markAt(20);
    expect(
      liquidationAlertDecision({ ...LONG, markPrice: mark, tpsl: [WRONG_LEG] }),
    ).toBeUndefined();
    expect(wrongSideAt(mark)?.triggerPrices).toEqual([49000]);
  });

  test('right side / none / unreadable → no alert', () => {
    expect(
      wrongSideStopLossDecision({
        side: 'long',
        markPrice: markAt(20),
        liquidationPrice: 50000,
        tpsl: [GOOD_LEG],
      }),
    ).toBeUndefined();
    for (const tpsl of [[], null]) {
      expect(
        wrongSideStopLossDecision({
          side: 'long',
          markPrice: markAt(20),
          liquidationPrice: 50000,
          tpsl,
        }),
      ).toBeUndefined();
    }
  });

  test('short mirror: SL price above the liquidation price → alerts', () => {
    const d = wrongSideStopLossDecision({
      side: 'short',
      markPrice: 95000,
      liquidationPrice: 100000,
      tpsl: [{ ...WRONG_LEG, triggerPrice: '101000' }],
    });
    expect(d?.triggerPrices).toEqual([101000]);
  });

  /**
   * A cross position's liquidation price moves with the account balance and
   * other positions, so **the same unmoving SL leg** can flip back and forth
   * between the right and wrong side. The dedupe fingerprint must change on
   * the flip back, or the second occurrence gets swallowed by the first's
   * dedupe row.
   */
  test('flip: a liquidation price move turns the same leg from the right side to the wrong side', () => {
    const leg: PositionTpslLeg = { ...WRONG_LEG, triggerPrice: '49000' };
    const ask = (liq: number) =>
      wrongSideStopLossDecision({
        side: 'long',
        markPrice: 60000,
        liquidationPrice: liq,
        tpsl: [leg],
      });
    // Liquidation 48000: the SL is above it, correct side, no send
    expect(ask(48000)).toBeUndefined();
    // Losses on other positions push liquidation to 50000: the same leg is
    // now on the wrong side
    const first = ask(50000);
    expect(first?.triggerPrices).toEqual([49000]);
    // The user adds margin, liquidation back to 48000: correct side again
    expect(ask(48000)).toBeUndefined();
    // Pushed up again, and further (out of the fingerprint's band) → a new
    // event, so the fingerprint must differ
    const again = ask(52000);
    expect(again?.triggerPrices).toEqual([49000]);
    expect(again?.fingerprint).not.toBe(first?.fingerprint);
  });

  /**
   * The opposite direction: while the liquidation price keeps jittering
   * slightly (a cross position moves every round), the fingerprint mustn't
   * change with every small move, or one configuration error spams a whole
   * series. The criterion is **at most two keys within one band's width**
   * (band boundaries can't be straddled; notify-events' 6-hour window is the
   * fallback).
   */
  test('small liquidation price jitter → fingerprint changes at most once, no spam', () => {
    const seen = new Set<string | undefined>();
    for (let i = 0; i <= 50; i++) {
      seen.add(wrongSideAt(60000, 50000 + i * 10)?.fingerprint);
    }
    expect(seen.size).toBeLessThanOrEqual(2);
  });

  test('user changed the trigger price → fingerprint changes too, one more reminder allowed', () => {
    const a = wrongSideAt(60000)?.fingerprint;
    const b = wrongSideStopLossDecision({
      side: 'long',
      markPrice: 60000,
      liquidationPrice: 50000,
      tpsl: [{ ...WRONG_LEG, triggerPrice: '48000' }],
    })?.fingerprint;
    expect(a).not.toBe(b);
  });

  /**
   * The mark price only filters dirty data in the safe direction: when the
   * geometry doesn't hold, say nothing at all
   */

  test('moving out of danger → no alert', () => {
    expect(
      wrongSideStopLossDecision({
        side: 'long',
        markPrice: 40000,
        liquidationPrice: 50000,
        tpsl: [WRONG_LEG],
      }),
    ).toBeUndefined();
  });
});
