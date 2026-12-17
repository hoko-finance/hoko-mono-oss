import { cn } from '@hoko/ui';
import { InfoTip } from '@/components/stat-row';
import { t } from '@/i18n';
import { breakevenFloorExplain } from '@/lib/breakeven-floor-hint';

/**
 * The one-line breakeven-floor note under a fixed stop in the editors and
 * amend dialogs (#1511), with the explanation behind an ⓘ (#1536): the line
 * says only which number fires ("保本线 X 生效中" / "保本线 X"); the user's
 * own price, why it didn't win, and how the floor differs from the
 * exchange's break-even price are in the tooltip, which opens on hover and
 * on tap.
 *
 * Prices arrive formatted by the caller's grid (perps padded to the tick,
 * option premiums as stored) — the note and its tooltip print the same
 * strings, so the two numbers never disagree in decimals.
 */
export function BreakevenFloorNote({
  floor,
  user,
  className,
}: {
  floor: string;
  /**
   * The user's own stop while the floor is what fires; `undefined` = the
   * user's price is the tighter one and fires itself
   */
  user?: string | undefined;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex items-center gap-1 text-[10.5px] text-faint leading-relaxed',
        className,
      )}
    >
      <span>
        {user
          ? t('tpsl-breakeven-floor-v0-in-effect', { v0: floor })
          : t('tpsl-break-even-floor-v0', { v0: floor })}
      </span>
      <InfoTip
        text={
          user
            ? breakevenFloorExplain(floor, user)
            : t('tpsl-breakeven-floor-explain-standby-v0', { v0: floor })
        }
      />
    </div>
  );
}
