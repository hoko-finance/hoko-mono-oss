import type { FillAttribution } from '@hoko/schemas';
import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { t } from '@/i18n';

/**
 * **Attribution toggle** for trade history (this platform only / including
 * exchange side), shared by three places: the position management page's
 * "历史" (History) tab, the perp panel, and the option panel.
 *
 * ## Why it must be on the trading panels, not just position management
 * The server defaults to `attribution='hoko'` (only fills of orders placed
 * through this platform), and that default is right — the panels are only
 * responsible for orders they sent. But before the rework, both **trading
 * panels hardcoded it**, and the toggle only existed on the position
 * management page. So: a user closed a position manually in the exchange
 * App, that fill had long been synced into the DB (`source='external'`),
 * yet refreshing "历史成交" (Trade history) on the perp/option panel over
 * and over showed not a single row, leading only to the conclusion "you
 * didn't sync".
 *
 * Data in the DB, toggle on another page, no hint on the current page —
 * stacked together, a bug that doesn't look like a bug. Putting the same
 * toggle on the page where the data is was the cheapest, most direct fix
 * for that feedback.
 *
 * Attribution is **chosen explicitly by the user**, with its meaning stated
 * alongside: it determines the denominator of every stat on the page.
 *
 * Buttons are 28px on touch (pointer-coarse:min-h-7), not tap-h's 40: they
 * sit in a row with the sub-tab pills and the page-size select, all 28px.
 */
export function FillAttributionToggle({
  value,
  onChange,
  className,
}: {
  value: FillAttribution;
  onChange: (v: FillAttribution) => void;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-1', className)}>
      <span className='text-faint'>{t('positions-origin')}</span>
      {(
        [
          ['hoko', t('positions-hoko-only')],
          ['all', t('positions-include-exchange-side')],
        ] as const
      ).map(([k, label]) => (
        <Tooltip key={k}>
          <TooltipTrigger asChild>
            <button
              type='button'
              onClick={() => onChange(k)}
              className={cn(
                'pointer-coarse:min-h-7 rounded-md px-2 py-1',
                value === k
                  ? 'bg-secondary text-foreground'
                  : 'text-muted-foreground',
              )}
            >
              {label}
            </button>
          </TooltipTrigger>
          <TooltipContent className='max-w-64 leading-relaxed'>
            {k === 'hoko'
              ? t('positions-only-fills-from-orders-placed-through')
              : t('positions-plus-fills-made-directly-exchange-app')}
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Definition note for "order history only includes orders placed through
 * this platform".
 *
 * **Asymmetric** with the fills toggle, **on purpose**: fills can fill in
 * the half from other clients (the `fills` table distinguishes attribution
 * by `source`, and both kinds are stored), orders can't — we never backfill
 * a local order row for orders placed in the exchange App (product
 * definition, see the perp-activity.ts file header).
 *
 * Since it can't be backfilled, it must be **said**. Users read
 * "历史委托" (Order history) by default as "every order I placed on this
 * account", while it's actually "orders I placed via Hoko". Without this
 * line, the missing part looks like sync losing data.
 *
 * Exchange-triggered execution orders (child orders of TP/SL / plan orders)
 * **are included** — they're claimed back by reconciliation and carry the
 * "交易所代发" (Exchange-placed) badge, so the copy calls this category out;
 * otherwise users would think those are also "orders outside Hoko" and look
 * elsewhere.
 */
export function OrderHistoryScopeNote({ className }: { className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            'cursor-help text-[11px] text-faint underline decoration-dotted underline-offset-2',
            className,
          )}
        >
          {t('order-hoko-orders-only')}
        </span>
      </TooltipTrigger>
      <TooltipContent className='max-w-72 leading-relaxed'>
        {t('order-lists-orders-placed-through-hoko-including')}
      </TooltipContent>
    </Tooltip>
  );
}
