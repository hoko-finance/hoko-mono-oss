import type { ExchangeId, PerpAccountEligibility } from '@hoko/schemas';
import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import {
  accountModeBlockerLines,
  accountModeGateText,
  useSwitchPerpAccountMode,
} from '@/lib/perp-orders';
import { trackBlocker } from '@/lib/telemetry';
import { useTradeAccountId } from '@/lib/trade-account';

/**
 * Account-mode gate: when the account mode doesn't support perps, it
 * appears **in place of the order button**.
 *
 * Why not just grey out the button with a hint: most users don't know this
 * gate exists, and the exchange's reject reason (OKX 50123 "API Key 没有交易
 * 权限" (API key lacks trade permission)) sends people to rebind a perfectly
 * good key over and over. So this has to say clearly it's about account
 * mode, and put "how to change it" right where the button was.
 *
 * Whether we can switch on the user's behalf is only known once the server
 * asks the exchange (pre-check): the exchange has its own thresholds (open
 * positions / resting orders, derivatives risk assessment not completed,
 * sub-account governed by the master account); hitting one means guiding
 * users to change it in the App themselves. Where the exchange reports the
 * reason by type, list what to do first, by type (#218).
 */
export function AccountModeGate({
  exchange,
  eligibility,
}: {
  exchange: ExchangeId | undefined;
  eligibility: PerpAccountEligibility;
}) {
  const [confirming, setConfirming] = useState(false);
  const switchMode = useSwitchPerpAccountMode();
  /**
   * The gate asks about the account currently selected in the order panel
   * (same source as the account summary), and that's the one switched (#830)
   */
  const accountId = useTradeAccountId(exchange);

  // The exchange's raw text (e.g. OKX 51070 "不满足切换条件" (switch
  // conditions not met)) **stays out of the UI**: it's English,
  // developer-facing, and may not map to anything the user can do right
  // now. We are the ones who need it — how many were blocked, on which
  // condition — to decide whether to build product changes for it. Logged to
  // console for now; once PostHog is wired, just swap the sink.
  const { mode, switchable, blockedReason, blockedCodes } = eligibility;
  const codesKey = blockedCodes?.join(',');
  useEffect(() => {
    if (exchange === undefined) return;
    trackBlocker('perp_account_mode_blocked', {
      exchange,
      mode,
      switchable: switchable ?? false,
      reason: blockedReason,
      codes: codesKey,
    });
  }, [exchange, mode, switchable, blockedReason, codesKey]);
  const { hint, guide } = accountModeGateText(exchange, eligibility.mode);
  const blockers = accountModeBlockerLines(blockedCodes);

  return (
    <div className='mt-0.5 flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/8 p-2.5'>
      <div className='text-[11px] text-warning leading-snug'>{hint}</div>

      {eligibility.switchable ? (
        confirming ? (
          <div className='flex flex-col gap-2'>
            {/* This changes the user's **entire exchange account** settings,
                not a parameter of this one order: state the consequence at
                the confirm step instead of letting the user find out after
                switching */}
            <div className='text-[10px] text-muted-foreground leading-snug'>
              {t('perp-switching-puts-whole-exchange-account-futures')}
            </div>
            <div className='flex gap-2'>
              <button
                type='button'
                disabled={switchMode.isPending || exchange === undefined}
                onClick={() => {
                  if (exchange === undefined) return;
                  switchMode.mutate(
                    { exchange, accountId },
                    { onSuccess: () => setConfirming(false) },
                  );
                }}
                className='flex-1 rounded-md bg-primary py-2 text-center font-bold text-[12px] text-primary-foreground transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50'
              >
                {switchMode.isPending ? t('perp-switching') : t('perp-switch')}
              </button>
              <button
                type='button'
                onClick={() => setConfirming(false)}
                className='rounded-md border border-input px-3 py-2 text-[12px] text-muted-foreground hover:text-foreground'
              >
                {t('order-cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type='button'
            onClick={() => setConfirming(true)}
            className='rounded-md bg-primary py-2.25 text-center font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
          >
            {t('perp-switch-account-futures-mode')}
          </button>
        )
      ) : (
        // Can't switch on their behalf: the raw text still **stays out of
        // the UI** (it goes to tracking, see trackBlocker above); only the
        // categories the adapter normalized from the structured pre-check
        // (#218) may enter the UI — those are reported by the exchange by
        // type, not guessed by us, so they say concretely what to do first.
        // Unrecognized category (other / not given) falls back to just the
        // path. Exchanges without a guide (Bitget: the hint already says
        // where to change it) don't render that row
        <>
          {blockers.actions.length > 0 && (
            <div className='text-[10px] text-muted-foreground leading-snug'>
              <div>{t('perp-before-switching-exchange-requires')}</div>
              <ul className='mt-0.5 list-disc pl-4'>
                {blockers.actions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </div>
          )}
          {blockers.compliance && (
            <div className='text-[10px] text-warning leading-snug'>
              {t(
                'perp-exchange-reports-regional-compliance-restriction-futures',
              )}
            </div>
          )}
          {guide !== undefined && (
            <div className='text-[10px] text-muted-foreground leading-snug'>
              {guide}
            </div>
          )}
        </>
      )}
    </div>
  );
}
