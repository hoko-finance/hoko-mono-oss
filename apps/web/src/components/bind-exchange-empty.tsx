import { Link } from 'react-router-dom';
import { RegisterExchangePicker } from '@/components/register-exchange-picker';
import { t } from '@/i18n';

/**
 * Empty state when no exchange API is bound (mockup 5e).
 * Shared by workspace, perp and copy-trading pages: with no bound accounts
 * (GET /exchange-accounts empty) the whole page is replaced by this.
 * The two option pages don't use it — market data and the option chain
 * there are visible without binding; see the note at the routes in App.tsx.
 */
export function BindExchangeEmpty() {
  return (
    <div className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-6'>
      <div className='flex items-center justify-center px-6 pt-20 pb-22.5'>
        <div className='w-full max-w-140 text-center'>
          <img
            src='/logo.svg'
            alt='Hoko'
            className='mx-auto mb-5.5 h-13 w-13 rounded-xl'
          />
          <div className='mb-3 font-bold text-[24px]'>
            {t('shell-connect-exchange-start-trading')}
          </div>
          <div className='mb-7 text-[14px] text-muted-foreground leading-[1.7]'>
            {t('shell-connect-own-exchange-account-funds-stay')}
          </div>
          {/* Go to the "交易所 API 管理" (Exchange API management) list to pick
              an exchange, then ?exchange= jumps straight to wizard step 2 */}
          <Link
            to='/exchange-api'
            className='mb-3 block rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground hover:brightness-108'
          >
            {t('shell-connect-exchange-api')}
          </Link>
          <RegisterExchangePicker />
        </div>
      </div>
    </div>
  );
}
