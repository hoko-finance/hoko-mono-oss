import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  EXCHANGE_SIGNUPS,
  MAX_SIGNUP_REBATE_PCT,
  SIGNUP_EXCHANGE_IDS,
} from '@/lib/exchange-signup';
import { signupBenefitLabel } from '@/lib/exchange-signup-copy';
import { EXCHANGES } from '@/lib/exchanges';

const LOGOS: Record<string, string | undefined> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e.logo]),
);

/**
 * "还没有交易所账户？" (No exchange account yet?) → expands the exchanges
 * available for sign-up.
 *
 * Used in three places, ordered by how many people actually pass through:
 * 1. Exchange API management (pages/exchange-manage.tsx) — the mandatory
 *    entry for binding; both the empty state and the workbench's bind button
 *    go here first, so this is the main one;
 * 2. The binding empty state (components/bind-exchange-empty.tsx);
 * 3. Step 1 of the binding wizard (pages/api-binding.tsx) — arriving from the
 *    management page carries ?exchange= and skips this step, so it's only
 *    seen when visiting /api-binding directly; a fallback.
 *
 * It solves the same dead end: the user wants to bind but has no exchange
 * account at all, and the page's only way forward leads into a form they
 * can't fill a Key into.
 *
 * Previously it was a button straight to an invite page that could only quote
 * a vague percentage; the offers actually vary a lot by exchange (see
 * lib/exchange-signup.ts), so laying out the differences here lets users
 * choose.
 *
 * Always opens in a new tab: sign-up means a long form and often SMS
 * verification, and the user will most likely come back to bind a Key; this
 * page (most likely the binding entry) shouldn't be replaced.
 *
 * Entries always point to the in-app `/register/:exchange` rather than the
 * exchange's raw link — the links are maintained only in
 * lib/exchange-signup.ts, so changing a code doesn't mean revisiting every
 * entry; that page's "正在跳转到 X 注册页（新用户享 …）" (Redirecting to X's
 * sign-up page (new users get …)) is also a deliberately kept interstitial
 * confirmation. The cost is that the new tab boots the whole web bundle and
 * passes AuthGate before the redirect runs (~1–2s); this is an informed
 * choice — don't change href back to EXCHANGE_SIGNUPS[id].url to save it.
 *
 * When the deployer configures an exchange with a plain sign-up link without
 * an offer, that entry shows only the name, no percentage; when no exchange
 * has an offer, the button's "最高省 x%" (Save up to x%) and the fee
 * discount/cashback note at the bottom of the popover aren't rendered at all
 * (no 0% shown).
 *
 * Order follows the declaration order of SIGNUP_EXCHANGE_IDS, not re-sorted
 * by percentage (percentages change, and re-sorting would make positions
 * jump).
 */
export function RegisterExchangePicker({
  className,
  variant = 'outline',
}: {
  /**
   * The outer container controls width: the empty state is a centered narrow
   * column, wizard step 1 sits below a three-column grid
   */
  className?: string;
  /**
   * primary = solid primary color (the exchange API management page treats it
   * as the primary action); the other two places keep the outline
   */
  variant?: 'outline' | 'primary';
}) {
  const [open, setOpen] = useState(false);
  const entries = SIGNUP_EXCHANGE_IDS.map(
    (id) => [id, EXCHANGE_SIGNUPS[id]] as const,
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          className={cn(
            'relative flex w-full items-center justify-center gap-1.5 rounded-[10px] px-10 py-3 text-[14px] transition-colors',
            variant === 'primary'
              ? 'bg-primary font-semibold text-primary-foreground hover:brightness-108'
              : [
                  'border border-input bg-card hover:border-primary',
                  open && 'border-primary',
                ],
            className,
          )}
        >
          {/* Two lines on small screens (question on top, the offer as a
              subtitle below, all centered); still one line on wide screens:
              squeezed into one line on narrow screens the two sentences each
              wrap and interleave into four pieces, with no clear hierarchy.
              On wide screens the single line must not wrap: English is a good
              deal longer than Chinese, and in a fixed-width button both
              sentences would wrap into two lines each, four pieces side by
              side, the end overlapping the arrow — width is left to the
              caller (md:w-auto in the wizard, growing with the text), and
              px-10 on both sides leaves room for the absolutely positioned
              arrow so the text never touches it */}
          <span className='flex flex-col items-center gap-0.5 md:flex-row md:gap-1.5 md:whitespace-nowrap'>
            <span>{t('exchange-no-exchange-account-yet')}</span>
            {/* "最高 x%" (Up to x%) takes the highest tier across exchanges
                and follows config automatically; mechanisms differ by
                exchange (fee discount / cashback), so the aggregate sentence
                can only use the neutral "省" (save) */}
            {MAX_SIGNUP_REBATE_PCT !== null && (
              <span
                className={cn(
                  'font-normal text-[12px] md:text-[14px]',
                  variant === 'primary'
                    ? 'text-primary-foreground/85 md:font-semibold md:text-primary-foreground'
                    : 'text-muted-foreground md:text-foreground',
                )}
              >
                {tNodes('signup-offer-save-up-max-pct', {
                  maxPct: MAX_SIGNUP_REBATE_PCT,
                })}
              </span>
            )}
          </span>
          {/* Absolutely positioned: laid out inline with the text it would push
              the whole text block left, visibly off-center in two-line
              mode */}
          <ChevronDown
            size={15}
            className={cn(
              'absolute top-1/2 right-4 -translate-y-1/2 transition-transform',
              open && 'rotate-180',
            )}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align='center'
        // Match the trigger's width: a dropdown narrower or wider than the
        // button looks like a different control
        className='w-[var(--radix-popover-trigger-width)] p-1.5'
      >
        {entries.map(([id, ex]) => {
          const benefit = signupBenefitLabel(ex.benefit);
          return (
            <Link
              key={id}
              to={`/register/${id}`}
              target='_blank'
              rel='noopener noreferrer'
              onClick={() => setOpen(false)}
              className='flex items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left hover:bg-accent'
            >
              {LOGOS[id] ? (
                <img
                  src={LOGOS[id]}
                  alt={ex.name}
                  className='size-7 shrink-0 rounded-lg'
                />
              ) : null}
              <span className='min-w-0 flex-1'>
                <span className='block font-semibold text-[13px]'>
                  {ex.name}
                </span>
                {benefit && (
                  <span className='block text-[11px] text-faint'>
                    {tNodes('signup-offer-new-accounts-get-v0', {
                      v0: benefit,
                    })}
                  </span>
                )}
              </span>
            </Link>
          );
        })}
        {/* Each entry above says whether it's "减免" (fee discount) or "返现"
            (cashback); this explains the difference between the two words.
            The subject must be the exchange — the money doesn't go through
            our books and we can't see payout details, so we only quote the
            percentage and the entry point, never promise an amount (see the
            internal "手续费减免 / 返现命名口径" (fee discount / cashback
            naming) doc) */}
        {MAX_SIGNUP_REBATE_PCT !== null && (
          <div className='px-2.5 pt-1.5 pb-1 text-[10px] text-faint leading-normal'>
            {t('signup-offer-discount-at-order-time-cashback-afterwards')}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
