import { Alert, AlertDescription, AlertTitle, cn } from '@hoko/ui';
import { onlineManager } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { joinList, t } from '@/i18n';

/**
 * Unified presentation of "some section of data failed to load" within a
 * page.
 *
 * ## Why consolidate
 *
 * One screen of the option novice edition can have four sections failing at
 * once (account info, expiries, TP/SL strategy, option chain), and each
 * used to write its own red line plus a "重试" (Retry). The same root cause
 * (most likely a network drop or a backend-wide blip) was repeated four
 * times, and users had to click retry four times; worse, some lines were
 * stuffed into control rows — the expiry one landed in a horizontally
 * scrolling chip row and got squeezed by flex into a vertical strip over
 * the chips.
 *
 * ## Rule: always inline, at the top only on widespread failure
 *
 * - **Inline** (`LoadErrorLine`): one neutral placeholder line + retry,
 *   short enough not to break any layout. Which section failed must be said
 *   in that section's place; moved to the top, nobody can match it up.
 * - **Top** (`PageLoadAlert`): shown only when **≥2 sections fail at the
 *   same time**. Then the root cause is almost certainly shared, and one
 *   summary + one "全部重试" (Retry all) is the button that actually solves
 *   it; announcing a single-section failure at the top again would just
 *   push the page down for nothing and train users to treat the notice as
 *   noise.
 *
 * For sections shown in both places, the caller registers once with
 * `useReportLoadError` and puts a `LoadErrorLine` in place; whether it
 * escalates to the top is decided here by section count.
 *
 * ## Offline only **explains** failures, never counts on its own
 *
 * Queries site-wide no longer look at `navigator.onLine` (`providers.tsx`'s
 * `networkMode: 'always'`, Issue #330) — precisely because that signal
 * misreports on phones / PWA, using it alone for a global "你已离线"
 * (You're offline) banner would retell the lie we just removed, somewhere
 * else: requests return normally, yet the banner says you're offline.
 *
 * So this uses a **conjunction**: only once the top summary bar already
 * holds (≥2 sections really failed) do we glance at what the browser says,
 * adding a line naming the cause if offline. When truly online the line
 * doesn't appear, and a false offline reading with working requests never
 * gets this far (no failures = no summary bar).
 *
 * The value comes from react-query's `onlineManager` rather than our own
 * `window` listeners: it's the very signal source we just stopped using for
 * gating, and reading it back from the same source keeps the two judgments
 * from conflicting.
 */

type LoadErrorEntry = {
  id: string;
  /**
   * Section name ("到期日" (Expiry), "期权链" (Option chain)), listed by the
   * top bar.
   *
   * Deliberately carries no error text: at this layer it's "Failed to
   * fetch" (browser text, untranslatable) or API error codes like
   * `invalid_key`, meaningless to users and only alarming if shown; the raw
   * text needed for debugging is in the console and error reports.
   */
  label: string;
  retry: () => void;
};

type LoadErrorCtx = {
  entries: readonly LoadErrorEntry[];
  report: (id: string, entry: LoadErrorEntry | null) => void;
};

const Ctx = createContext<LoadErrorCtx | null>(null);

/**
 * Mounted in `<main>` wrapping the routes: the registry empties as page
 * components unmount (each `useReportLoadError` effect withdraws its own
 * entry on unmount), so nothing leaks across page changes.
 */
export function LoadErrorProvider({ children }: { children: ReactNode }) {
  const [map, setMap] = useState<Record<string, LoadErrorEntry>>({});

  const report = useCallback((id: string, entry: LoadErrorEntry | null) => {
    setMap((prev) => {
      if (!entry) {
        // Withdrawing something never registered: don't create a new object
        // that would trigger a re-render
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      const cur = prev[id];
      // retry isn't compared: every effect creates a new function (wrapping
      // the ref), so comparing it would always report "changed"
      if (cur && cur.label === entry.label) return prev;
      return { ...prev, [id]: entry };
    });
  }, []);

  const entries = useMemo(() => Object.values(map), [map]);
  const value = useMemo<LoadErrorCtx>(
    () => ({ entries, report }),
    [entries, report],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * Registers a query's failure state in this page's summary registry.
 *
 * `id` need only be unique within a page (a panel rendered twice needs one
 * per instance, or the latter overwrites the former).
 * `label` is the human-readable section name listed in the top bar.
 */
export function useReportLoadError(
  id: string,
  label: string,
  q: { isError: boolean; refetch: () => unknown },
): void {
  const ctx = useContext(Ctx);
  // refetch's reference is stable in react-query, but callers may pass
  // their own wrapper; going through a ref spares callers from useCallback
  const retryRef = useRef(q.refetch);
  retryRef.current = q.refetch;

  const active = q.isError;

  /**
   * The dependency is `report` (`useCallback([])`, one global reference),
   * **never the whole `ctx`**: `ctx`'s identity follows `entries`, and this
   * effect itself changes `entries`, so in the failure state it closes into
   * an infinite loop —
   *
   *   register → map changes → entries change → ctx changes → effect reruns
   *   → **cleanup runs first** `report(id, null)` withdrawing itself → map
   *   changes again → ctx changes again → registers again → …
   *
   * Every round really changes state, so React hits its limit and throws
   * "Maximum update depth exceeded" (reproducible by any failing query on
   * /positions, flooding the console with hundreds of lines), and the top
   * summary bar flickers between "this section present / absent".
   *
   * The success state didn't blow up back then only because its branch
   * returns no cleanup, and repeated `null` reports are stopped by `report`
   * returning `prev` as is — each of the loop's two necessary conditions
   * happened to be missing.
   */
  const report = ctx?.report;

  useEffect(() => {
    if (!report) return;
    if (!active) {
      report(id, null);
      return;
    }
    report(id, {
      id,
      label,
      retry: () => {
        retryRef.current();
      },
    });
    return () => report(id, null);
  }, [report, id, label, active]);
}

/**
 * Inline placeholder: one line of neutral text + retry, `inline-flex` and
 * non-wrapping, so it doesn't grow taller even inside a horizontally
 * scrolling row.
 *
 * Deliberately no specific reason (browser text like "Failed to fetch"
 * means nothing to users); the reason is left to the top bar. This only
 * answers "why is this cell empty" and "how to try again".
 */
export function LoadErrorLine({
  onRetry,
  className,
  label,
}: {
  onRetry: () => void;
  className?: string;
  /**
   * Overrides the default "暂时取不到" (Temporarily unavailable), for spots
   * needing a more specific message
   */
  label?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-normal font-sans text-muted-foreground text-xs',
        className,
      )}
    >
      {label ?? t('shell-unavailable-right-now')}
      <button
        type='button'
        onClick={onRetry}
        className='tap-h font-semibold text-primary underline underline-offset-2 hover:brightness-108'
      >
        {t('shell-retry')}
      </button>
    </span>
  );
}

/**
 * Top summary bar. Placed at the very top of the page content container
 * (same position as the workspace's ExchangeConnectionAlert).
 *
 * Renders null with fewer than two failed sections — see the rules in the
 * file header.
 */
export function PageLoadAlert({ className }: { className?: string }) {
  const ctx = useContext(Ctx);
  const entries = ctx?.entries ?? [];
  // Hooks can't come after an early return, so subscribe unconditionally;
  // whether it's used depends on the conjunction below
  const online = useOnline();
  if (entries.length < 2) return null;

  return (
    <Alert variant='warning' className={cn('flex flex-col gap-2', className)}>
      <div>
        <AlertTitle>
          {t('shell-count-sections-failed-load', { count: entries.length })}
        </AlertTitle>
        <AlertDescription>
          {joinList(entries.map((e) => e.label))}
          {/* Only name a cause when "several sections really failed"; see
              the file header for why */}
          {online ? null : (
            <div className='mt-1'>{t('shell-device-appears-offline')}</div>
          )}
        </AlertDescription>
      </div>
      {/* "全部重试" (Retry all) rather than per section: with two or more
          failing at once, the root cause is almost certainly shared */}
      <button
        type='button'
        onClick={() => {
          for (const e of entries) e.retry();
        }}
        className='tap-h self-start rounded-md border border-input bg-card px-3 py-1.5 font-semibold text-xs hover:border-primary'
      >
        {t('shell-retry-all')}
      </button>
    </Alert>
  );
}

/**
 * The browser's self-reported online status, subscribed via react-query's
 * `onlineManager` (the same source as the `online` / `offline` events).
 * **Only for `PageLoadAlert` to explain failures** — don't use it to gate
 * requests, disable buttons or return early; that's exactly the behavior
 * Issue #330 removed.
 */
function useOnline(): boolean {
  return useSyncExternalStore(
    (onChange) => onlineManager.subscribe(onChange),
    () => onlineManager.isOnline(),
    // SSR / first-frame fallback: without window, assume online — better no
    // explanation than wrongly accusing the user of being offline
    () => true,
  );
}
