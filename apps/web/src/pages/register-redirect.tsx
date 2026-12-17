import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  EXCHANGE_SIGNUPS,
  SIGNUP_EXCHANGE_IDS,
  type SignupExchangeId,
} from '@/lib/exchange-signup';
import { signupBenefitLabel } from '@/lib/exchange-signup-copy';

/**
 * Exchange sign-up redirect page (/register/:exchange): a stable in-product
 * link that redirects per exchange to the configured sign-up link (single
 * source in lib/exchange-signup.ts; defaults to the Hoko invite link). In-app
 * entries (the novice options page, etc.) all point here, so changing a link
 * doesn't mean going back to edit every place.
 */
export function RegisterRedirectPage() {
  const { exchange } = useParams();
  const target = SIGNUP_EXCHANGE_IDS.includes(exchange as SignupExchangeId)
    ? EXCHANGE_SIGNUPS[exchange as SignupExchangeId]
    : undefined;

  useEffect(() => {
    if (target) window.location.replace(target.url);
  }, [target]);

  if (!target) {
    return (
      <div className='mx-auto max-w-360 px-4 py-16 text-center text-muted-foreground text-sm md:px-6'>
        {tNodes('exchange-unknown-exchange-sign-up-link-v0', {
          v0: (
            <div className='mt-3 text-xs'>
              <Link to='/' className='text-primary hover:brightness-108'>
                {t('exchange-back-dashboard')}
              </Link>
            </div>
          ),
        })}
      </div>
    );
  }

  const fallback = (
    <div className='mt-3 text-faint text-xs'>
      {tNodes('exchange-not-redirected-v0', {
        v0: (
          <a href={target.url} className='text-primary hover:brightness-108'>
            {t('exchange-here')}
          </a>
        ),
      })}
    </div>
  );
  // With no perk (a plain sign-up link), drop the parentheses too, rather
  // than showing "新用户享 0%" (0% for new users)
  const benefit = signupBenefitLabel(target.benefit);
  return (
    <div className='mx-auto max-w-360 px-4 py-16 text-center text-muted-foreground text-sm md:px-6'>
      {benefit
        ? tNodes('signup-offer-taking-v0-sign-up-page-new', {
            v0: target.name,
            v1: benefit,
            v2: fallback,
          })
        : tNodes('exchange-taking-v0-sign-up-page', {
            v0: target.name,
            v1: fallback,
          })}
    </div>
  );
}
