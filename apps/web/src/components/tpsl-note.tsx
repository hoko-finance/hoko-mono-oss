import { cn } from '@hoko/ui';
import { Hint } from '@/components/hint';
import { InfoTip } from '@/components/stat-row';
import { t } from '@/i18n';
import {
  backstopArmedPrice,
  backstopStateText,
} from '@/lib/breakeven-backstop';
import { breakevenFloorExplain } from '@/lib/breakeven-floor-hint';
import { fmtPrice } from '@/lib/price-format';

type NoteLeg = { leg: 'takeProfit' | 'stopLoss'; triggerPrice: string };
/**
 * Platform legs have two extra optional fields: trailing (the price is the
 * activation price) and the effective line after the breakeven ratchet has
 * lifted it (audit W-L2) — on a fixed leg a value means "已保本" (breakeven
 * secured); on a trailing leg a value is the line guarded before activation.
 */
type PlatformLeg = NoteLeg & {
  trailing?: boolean;
  effectiveTriggerPrice?: string;
  /**
   * Fixed SL: the breakeven floor on its own (#1511). Equal to
   * `effectiveTriggerPrice` = the floor is what fires, and `triggerPrice` is
   * the user's own price, printed alongside
   */
  breakevenFloorPrice?: string;
};
/**
 * A single fixed platform leg's price in the note, and the ⓘ text when that
 * price is the breakeven floor.
 *
 * #1511: the floor in effect and the user's own price are two numbers —
 * showing only the floor made an amend past it read as "didn't take".
 * #1536: the note itself only tags the floor ("X（保本线）"); the user's
 * price and the why go behind the ⓘ after the note. A legacy row (lifted,
 * floor not readable) gets the same tag, explained without a user price.
 * Both numbers padded to the tick, as everywhere else in the note.
 */
export function fixedLegNoteText(
  leg: PlatformLeg,
  tick: string | undefined,
): { text: string; tip?: string } {
  if (!leg.effectiveTriggerPrice) {
    return { text: fmtPrice(leg.triggerPrice, tick) };
  }
  const floor = fmtPrice(leg.effectiveTriggerPrice, tick);
  const governs =
    leg.breakevenFloorPrice !== undefined &&
    leg.effectiveTriggerPrice === leg.breakevenFloorPrice &&
    leg.triggerPrice !== leg.breakevenFloorPrice;
  return {
    text: t('tpsl-floor-break-even-floor', { floor }),
    tip: governs
      ? breakevenFloorExplain(floor, fmtPrice(leg.triggerPrice, tick))
      : breakevenFloorExplain(floor),
  };
}

/**
 * Breakeven backstop on duty (#1488, `perpPanelPosition.platformBackstops`):
 * no price = dormant
 */
type BackstopLeg = { effectiveTriggerPrice?: string | undefined };

/**
 * Tri-state rendering of position-level protection legs (shared by the perp
 * trading page and the position management page).
 *
 * The three states are this component's entire reason to exist; don't decide
 * them at call sites:
 * - `undefined` → **render nothing**. Not read is not the same as no
 *   protection; rendering "未设" (Not set) is a false alarm, and a user's
 *   first reaction to a false alarm is to attach another one, stacking two
 *   stop-losses on the same position.
 * - `[]`        → "未设止盈止损" (No TP/SL set). Read, and genuinely none —
 *   the kind you can act on by attaching.
 * - non-empty   → trigger price per leg.
 *
 * `platformLegs` are legs monitored **on the platform side** (engine
 * conditional orders) — exchange read-back never sees them. With platform
 * legs present, never report "未设" (Not set) based only on the exchange-side
 * `legs`: that's the very false-alarm shape this component warns about. The
 * two sides are shown as separate segments, the platform segment prefixed
 * with "平台" (Platform); a trailing leg's price is the **activation price**
 * and is always labeled "移动" (Trailing).
 *
 * `planLegs` are legs of the **plan order** carrier (audit M1, 2026-09-02): a
 * native attach lands as a reduceOnly trigger order, which is neither in the
 * exchange's position-level protection leg list (those are the oco /
 * conditional order types) nor in the platform-side conditional order table.
 * Without this segment, after a successful native attach this would still
 * say "未设止盈止损" (No TP/SL set) — the same false alarm with the same
 * consequence: the user attaches again as prompted, a different template
 * version bypasses the idempotency key, and each batch gets a second full set
 * of stop-losses.
 * **All three segments empty** is the only true "未设" (Not set).
 *
 * `awaitingCount` (#440): the number of platform legs attached to **orders
 * not yet filled**. They are **not** protection for this position (they only
 * protect the portion that order fills in the future), so they take no part
 * in any segment above and can't overwrite "未设" (Not set) — only a trailing
 * note "另有 N 条随委托成交后生效" (N more take effect once the order fills),
 * so users who see them in the list and "未设" (Not set) here don't think the
 * two places contradict each other.
 *
 * `backstops` (#1488): the breakeven backstop is its own segment
 * ("保本兜底 首档止盈后生效" / "保本兜底 79,900"), never folded into the
 * platform segment's "止损" (SL) — it's not a stop the user set, and a dormant
 * one protects nothing. For the same reason it can't turn "未设" (Not set)
 * into protection (it only exists next to user legs anyway).
 *
 * `tick` only affects decimals; without it `fmtPrice` falls back by magnitude
 * (the position management page spans exchanges and products and has no
 * per-contract quoting rules anyway).
 */
export function TpslNote({
  legs,
  platformLegs,
  planLegs,
  tick,
  className,
  emphasizeMissing = false,
  nested = false,
  awaitingCount = 0,
  backstops,
}: {
  legs: NoteLeg[] | undefined;
  platformLegs?: PlatformLeg[] | undefined;
  backstops?: BackstopLeg[] | undefined;
  planLegs?: NoteLeg[] | undefined;
  tick?: string | undefined;
  className?: string;
  /**
   * The call site puts this inside a `<button>` (the whole-row clickable
   * TpslSummary on perp position cards): the Hint in the "未设" (Not set) state
   * must render as a span instead of a button, see components/hint.tsx.
   */
  nested?: boolean;
  /**
   * Render "未设" (Not set) in the warning color instead of gray.
   *
   * Off by default: the trading page's order/position tables are dense
   * operating panels where every row reports status, and coloring one only
   * steals attention from the rest. The position management page is the
   * opposite — its job is triage: a position 3.6% from liquidation with no
   * stop-loss is the fact most worth seeing on that screen, and gray text is
   * as good as not writing it.
   */
  emphasizeMissing?: boolean;
  /**
   * Number of platform legs attached to unfilled orders, not yet on duty
   * (#440; not counted as protection)
   */
  awaitingCount?: number;
}) {
  const platform = platformLegs ?? [];
  const plan = planLegs ?? [];
  if (!legs && platform.length === 0 && plan.length === 0) return null;
  if ((legs?.length ?? 0) === 0 && platform.length === 0 && plan.length === 0) {
    return (
      <Hint
        nested={nested}
        text={t('tpsl-position-has-no-tp-sl-resting')}
        className={cn(
          'font-normal text-[10px]',
          emphasizeMissing ? 'text-warning' : 'text-faint',
          className,
        )}
      >
        {t('tpsl-no-tp-sl-set')}
        {awaitingCount > 0
          ? t('tpsl-count-more-take-effect-once-their', {
              count: awaitingCount,
            })
          : ''}
      </Hint>
    );
  }
  // Multiple levels per position (staged TP levels, multi-batch attaches): one
  // level reports its trigger price, several report "N 档 低~高" (N levels
  // low~high) — taking only the first would silently hide the rest, and users
  // would think there's only one level of protection
  /** Explanations of the floor tags in this note, shown in one ⓘ */
  const floorTips: string[] = [];
  const price = (source: PlatformLeg[], leg: 'takeProfit' | 'stopLoss') => {
    const found = source.filter((l) => l.leg === leg);
    if (found.length === 0) return '—';
    if (found.length === 1) {
      const only = found[0];
      if (!only) return '—';
      // Effective line after the breakeven ratchet lifted it: a fixed leg
      // reports it directly, labeled "保本线" (break-even floor) (the original
      // trigger price is no longer the line that triggers); a trailing leg
      // still reports its activation price, with the effective line labeled
      // separately as "保本线" (Breakeven line) — before activation it's the
      // only thing engine guards, and reporting only the activation price
      // would hide the sole stop-loss
      const floor = only.effectiveTriggerPrice
        ? fmtPrice(only.effectiveTriggerPrice, tick)
        : undefined;
      // A trailing leg's triggerPrice is the **activation price**: without the
      // "移动" (Trailing) label it would be read as a fixed trigger price
      if (only.trailing) {
        return t('tpsl-trailing-activates-v0-v1', {
          v0: fmtPrice(only.triggerPrice, tick),
          v1: floor ? t('tpsl-break-even-floor-floor', { floor }) : '',
        });
      }
      const fixed = fixedLegNoteText(only, tick);
      if (fixed.tip) floorTips.push(fixed.tip);
      return fixed.text;
    }
    const prices = found
      .map((l) =>
        Number(
          !l.trailing && l.effectiveTriggerPrice
            ? l.effectiveTriggerPrice
            : l.triggerPrice,
        ),
      )
      .sort((a, b) => a - b);
    const lo = prices[0];
    const hi = prices[prices.length - 1];
    const trailingMark = found.some((l) => l.trailing)
      ? t('tpsl-includes-trailing')
      : '';
    return t('tpsl-length-step-v1-v2-trailingmark', {
      length: found.length,
      v1: fmtPrice(String(lo), tick),
      v2: fmtPrice(String(hi), tick),
      trailingMark,
    });
  };
  const segments: string[] = [];
  if (legs?.length) {
    segments.push(
      t('tpsl-tp-v0-sl-v1', {
        v0: price(legs, 'takeProfit'),
        v1: price(legs, 'stopLoss'),
      }),
    );
  }
  if (platform.length) {
    segments.push(
      t('tpsl-hoko-tp-v0-sl-v1', {
        v0: price(platform, 'takeProfit'),
        v1: price(platform, 'stopLoss'),
      }),
    );
  }
  if (plan.length) {
    segments.push(
      t('tpsl-trigger-order-tp-v0-sl-v1', {
        v0: price(plan, 'takeProfit'),
        v1: price(plan, 'stopLoss'),
      }),
    );
  }
  for (const b of backstops ?? []) {
    const armed = backstopArmedPrice(b.effectiveTriggerPrice);
    segments.push(
      `${t('tpsl-breakeven-backstop')} ${backstopStateText(
        armed === undefined ? undefined : fmtPrice(armed, tick),
      )}`,
    );
  }
  if (awaitingCount > 0) {
    segments.push(
      t('tpsl-count-more-take-effect-once-their-orders', {
        count: awaitingCount,
      }),
    );
  }
  const title = platform.length
    ? t('tpsl-hoko-part-monitored-fired-hoko-none')
    : plan.length
      ? t('tpsl-trigger-order-part-rests-exchange-amend')
      : undefined;
  return (
    <span
      className={cn('font-normal text-[10px] text-faint', className)}
      {...(title ? { title } : {})}
    >
      {segments.join(' · ')}
      {floorTips.length ? (
        <InfoTip
          nested={nested}
          className='ml-0.5'
          text={
            <span className='flex flex-col gap-1'>
              {floorTips.map((tip) => (
                <span key={tip}>{tip}</span>
              ))}
            </span>
          }
        />
      ) : null}
    </span>
  );
}
