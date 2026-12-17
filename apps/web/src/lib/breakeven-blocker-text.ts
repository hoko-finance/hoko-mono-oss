import type { BreakevenBlocker, LadderBlocker } from '@hoko/schemas';
import { t } from '@/i18n';

/**
 * Why breakeven can't be added / switched on, by the shared criterion's
 * reason (`breakevenBlocker` in @hoko/schemas). One sentence per reason for
 * the strategy form and both option forms (#1480): the option forms used to
 * say the same three things in their own words ("only works with staged
 * take-profit" for what the strategy form calls "the take-profit closes the
 * whole position"), so one condition read two ways depending on the entry.
 *
 * The perp order dialog (`perp-adhoc-tpsl-dialog`) keeps its own shorter
 * strings: they sit on a confirm button, not under a rule list.
 */
export const BREAKEVEN_BLOCKER_TEXT: Record<BreakevenBlocker, string> = {
  no_take_profit: t('tpsl-break-even-needs-take-profit-first'),
  tp_closes_all: t('tpsl-break-even-tp-closes-all-add'),
};

/**
 * Why the breakeven ladder (#2232) can't be switched on, by the shared
 * criterion's reason (`ladderBlocker` in @hoko/schemas). Shown next to the
 * greyed switch in every perp editor that offers it.
 */
export const LADDER_BLOCKER_TEXT: Record<LadderBlocker, string> = {
  ladder_tp_not_fixed: t('tpsl-ladder-tp-not-fixed'),
  ladder_too_few_rungs: t('tpsl-ladder-too-few-rungs'),
};
