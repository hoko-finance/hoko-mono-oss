import { lazy, Suspense, useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import { useMarketsAccess } from '@/lib/markets/access';
import { reportLayoutWindow } from '@/lib/markets/layout-window';
import { MARKETS_WIDE_QUERY } from '@/lib/markets/nav';
import { isPopoutWindow } from '@/platform';

/** Vela (~1MB) and its locale pack load with the chart, not the page shell */
const MarketsChart = lazy(() =>
  Promise.all([
    import('@/components/markets/markets-chart'),
    import('@/components/markets/markets-layouts'),
    import('@/components/markets/markets-popout'),
    import('@/lib/vela/locale').then((m) => m.loadVelaLocale()),
  ]).then(([m, l, p]) => ({
    default: (props: { popoutSearch: URLSearchParams | null }) => {
      const popout =
        props.popoutSearch && m.parseMarketsPopout(props.popoutSearch);
      return popout ? (
        <p.MarketsPopoutWindow Chart={m.MarketsChart} popout={popout} />
      ) : (
        <l.MarketsLayouts Chart={m.MarketsChart} />
      );
    },
  })),
);

/**
 * 「行情」 (Markets): several contracts / intervals side by side in one split
 * chart. Who may open it is the access seam's (lib/markets/access.ts: on the
 * hosted live terminal the accounts in `MARKETS_PAGE_EMAILS`, everyone on
 * paper and in the public edition); large screens only for now. Anyone else
 * who lands on the URL goes back to the dashboard, a narrow window gets a
 * notice instead of the charts
 */
export function MarketsPage() {
  const allowed = useMarketsAccess();
  /**
   * A chart window popped out of this page in the desktop app (#2338)
   * opens on `?popout=`; one of a layout (#2492) on `?layout=`, as any tab.
   * Read once: the window rewrites it as its chart changes, which must not
   * rebuild the chart. A browser tab ignores it
   */
  const [popoutSearch] = useState(() =>
    isPopoutWindow() ? new URLSearchParams(window.location.search) : null,
  );
  const wide = useMediaQuery(MARKETS_WIDE_QUERY);
  // Before anything that can keep the charts from showing
  useEffect(() => {
    reportLayoutWindow(new URLSearchParams(window.location.search));
  }, []);
  if (allowed === undefined) return <Pending />;
  if (!allowed) return <Navigate to='/' replace />;
  if (!wide) {
    return (
      <div className='mx-auto max-w-md px-4 py-16 text-center text-muted-foreground text-sm'>
        {t('markets-wide-screen-only')}
      </div>
    );
  }
  return (
    // The chart fills what the top bar and the status bar leave
    <div className='relative h-[max(480px,calc(100dvh_-_var(--desktop-topbar-h)_-_var(--statusbar-h)))] w-full'>
      <Suspense fallback={<Pending />}>
        <MarketsChart popoutSearch={popoutSearch} />
      </Suspense>
    </div>
  );
}

function Pending() {
  return (
    <div className='flex min-h-[50vh] items-center justify-center text-muted-foreground text-sm'>
      {t('shell-loading')}
    </div>
  );
}
