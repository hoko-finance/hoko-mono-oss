import { t } from '@/i18n';
/**
 * The four order-type tabs of pro ordering.
 *
 * Mapping to the request contract (three layers, two names; don't "unify"
 * them):
 * - "限价" (Limit) / "高级限价" (Advanced limit) → `orderType: 'limit'`,
 *   differing only in `timeInForce` (advanced limit isn't a separate
 *   orderType value; the tab is a pure UI concept);
 * - "市价" (Market) → `orderType: 'market'`, i.e. a **market-limit order**;
 * - "计划委托" (Plan order) → `orderType: 'limit'` + `entryTrigger`; whether
 *   it's market is expressed by `entryTrigger.execution` (never expressed a
 *   second time via orderType).
 */
export type ProOrderTab = 'limit' | 'market' | 'advanced' | 'plan';

export const PRO_ORDER_TABS: {
  id: ProOrderTab;
  label: string;
  /**
   * Sub-label: narrows the "looks like market" behavior gap — it's actually a
   * limit order placed at the opposing price
   */
  sub?: string;
}[] = [
  { id: 'limit', label: t('order-limit') },
  { id: 'market', label: t('order-market'), sub: t('order-market-limit') },
  { id: 'advanced', label: t('order-advanced-limit') },
  { id: 'plan', label: t('order-trigger-order') },
];

export function OrderTypeTabs({
  value,
  onChange,
}: {
  value: ProOrderTab;
  onChange: (tab: ProOrderTab) => void;
}) {
  return (
    <div
      role='tablist'
      aria-label={t('order-order-type')}
      // One row that scrolls sideways on small screens instead of wrapping
      // ("高级限价" / "计划委托" broke onto two lines at 375px). The base
      // line is an inset shadow rather than border-b + the tabs' -mb-px:
      // with overflow-x the negative margin would be clipped or add a 1px
      // vertical scroll
      className='scrollbar-none flex items-center gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--color-border)]'
    >
      {PRO_ORDER_TABS.map((tab) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            type='button'
            role='tab'
            aria-selected={active}
            onClick={(e) => {
              onChange(tab.id);
              // A half-hidden tab tapped at the edge slides fully into view
              e.currentTarget.scrollIntoView({
                block: 'nearest',
                inline: 'nearest',
              });
            }}
            className={`shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors ${
              active
                ? 'border-primary font-semibold text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
            {tab.sub && (
              <span className='ml-1 text-[10px] text-faint'>{tab.sub}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
