import { t } from '@/i18n';
import { IS_PAPER_MODE } from '@/lib/paper-mode';

/**
 * The environment word on order confirmations ("OKX · account · Live").
 * Paper accounts are `simulated=false` on purpose (they trade on live market
 * data, #1901), so the demo / live split alone would print "Live" on a
 * paper order's confirmation — the one place a user checks before sending.
 * In paper mode (the paper host, or a live host switched to paper, epic
 * #2346) it says "Paper" instead: it is the order's destination that
 * matters here, not the origin. `paper` is a parameter so tests can ask
 * for both modes.
 */
export function tradeEnvLabel(
  simulated: boolean | undefined,
  paper: boolean = IS_PAPER_MODE,
): string {
  if (paper) return t('paper-entry');
  return simulated ? t('shell-demo') : t('perp-quick-live');
}

/**
 * The environment suffix after the exchange name in confirmation dialogs
 * ("OKX (demo)": order, close-all / flip, cancel confirmations) — the single
 * source for that row (#1930). The call sites used to append `perp-demo` on
 * `simulated` alone, and paper accounts are `simulated=false`, so a paper
 * confirmation read exactly like a live one. In paper mode it is "(paper)";
 * in live mode an exchange-demo account keeps "(demo)" and a live account
 * gets nothing, as before. Mode, not host: a live host switched to paper
 * sends these orders to the paper api. `paper` is a parameter so tests can
 * ask for both modes.
 */
export function tradeEnvSuffix(
  simulated: boolean | undefined,
  paper: boolean = IS_PAPER_MODE,
): string {
  if (paper) return t('paper-confirm-suffix');
  return simulated ? t('perp-demo') : '';
}
