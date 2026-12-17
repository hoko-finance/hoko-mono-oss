import type { TpslSkippedStage } from '@hoko/schemas';
import { type MessageKey, t } from '@/i18n';

/**
 * One line per tier skipped while the rest of its leg was placed (#1479):
 * 「第 N 档止盈触发价已越过现价，未挂」 (TP tier N not placed: its trigger price
 * has already been crossed). The ack used to say "placed" with the tier
 * silently missing — the server only logged it.
 *
 * Shared by the order ack view and the attach / rebind / position-attach
 * toasts so the wording is the same wherever the skip is reported.
 */
const SKIPPED_STAGE_TEXT = {
  takeProfit: {
    price_crossed: 'tpsl-take-profit-tier-v0-trigger-already-crossed',
    invalid_price: 'tpsl-take-profit-tier-v0-trigger-invalid',
  },
  stopLoss: {
    price_crossed: 'tpsl-stop-loss-tier-v0-trigger-already-crossed',
    invalid_price: 'tpsl-stop-loss-tier-v0-trigger-invalid',
  },
} as const satisfies Record<
  TpslSkippedStage['leg'],
  Record<TpslSkippedStage['reason'], MessageKey>
>;

export function skippedStageText(s: TpslSkippedStage): string {
  return t(SKIPPED_STAGE_TEXT[s.leg][s.reason], { v0: s.stage });
}
