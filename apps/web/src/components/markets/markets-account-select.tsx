import type { ExchangeId } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
} from '@hoko/ui';
import { t } from '@/i18n';
import { useExchangeAccounts } from '@/lib/exchange-accounts';
import { useMarketsTradeStore, venueEnvOf } from '@/lib/markets/window-env';
import { tradeAccountLabel, tradeAccountsOf } from '@/lib/trade-account';
import { useTradeAccountStore } from '@/lib/trade-account-store';
import { CONTROL_BOX } from './markets-topbar-controls';

const VIEW_ONLY = 'view-only';

/**
 * The account the active window's venue trades on, or 「只看行情」 (#2518).
 * One per venue, the perps page's own choice: picking here changes it there
 * too. Nothing to pick on a venue with no account bound (「去交易」 beside it
 * leads to where one is bound), so nothing shows
 */
export function MarketsAccountSelect({ exchange }: { exchange: ExchangeId }) {
  const { data: accounts } = useExchangeAccounts();
  const stored = useTradeAccountStore((s) => s.byExchange[exchange]);
  const setAccount = useTradeAccountStore((s) => s.setAccount);
  const viewOnly = useMarketsTradeStore((s) => s.viewOnly[exchange] === true);
  const setViewOnly = useMarketsTradeStore((s) => s.setViewOnly);
  const usable = tradeAccountsOf(accounts, exchange);
  if (usable.length === 0) return null;
  const env = venueEnvOf(exchange, accounts, stored, viewOnly);
  const current = usable.find((a) => a.id === env.accountId);
  return (
    <Select
      value={current?.id ?? VIEW_ONLY}
      onValueChange={(v) => {
        setViewOnly(exchange, v === VIEW_ONLY);
        if (v !== VIEW_ONLY) setAccount(exchange, v);
      }}
    >
      <SelectTrigger
        aria-label={t('markets-account')}
        className={cn(CONTROL_BOX, 'mr-1.5 max-w-52 gap-1.5 border-border')}
      >
        <span className={cn('truncate', !current && 'text-muted-foreground')}>
          {current ? tradeAccountLabel(current) : t('markets-view-only')}
        </span>
        {current?.simulated ? <DemoTag /> : null}
      </SelectTrigger>
      <SelectContent align='end'>
        {usable.map((a) => (
          <SelectItem key={a.id} value={a.id}>
            <span className='flex items-center gap-1.5'>
              {tradeAccountLabel(a)}
              {a.simulated ? <DemoTag /> : null}
            </span>
          </SelectItem>
        ))}
        <SelectSeparator />
        <SelectItem value={VIEW_ONLY}>{t('markets-view-only')}</SelectItem>
      </SelectContent>
    </Select>
  );
}

function DemoTag() {
  return (
    <span className='shrink-0 rounded border border-warning/40 px-1 font-semibold text-[10px] text-warning'>
      {t('shell-demo')}
    </span>
  );
}
