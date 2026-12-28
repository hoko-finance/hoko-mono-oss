import { Button } from '@hoko/ui';
import { AppWindow } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import {
  BottomPromptSlot,
  useUpdatePromptShown,
} from '@/components/bottom-prompt-slot';
import { t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import { useMarketsAccess } from '@/lib/markets/access';
import { isAppSolo, layoutOfSearch } from '@/lib/markets/layout-names';
import { openPopup } from '@/lib/markets/layout-window';
import { useSoloMarkets } from '@/lib/markets/nav';
import {
  createWindowRestore,
  type RestoreRun,
  type WindowBounds,
  type WindowRestore,
} from '@/lib/markets/window-restore';
import { isStandalone } from '@/lib/notifications';
import { canOpenBrowserWindow } from '@/platform';

/**
 * An installed web app's 「行情」 layout windows come back when it is opened
 * again (#2554, lib/markets/window-restore.ts). Mounted on every page: the
 * app opens on the dashboard, not on 「行情」. A browser tab has nothing to do
 * with it, nor have phones and the iPad's home-screen app (one window), nor
 * the desktop app (its shell restores its own)
 */
export function MarketsWindowRestore() {
  const { search } = useLocation();
  const solo = useSoloMarkets();
  const scope = useAuth().did ?? 'local';
  const params = new URLSearchParams(search);
  // Fixed for the page's life, bar a window that goes on from its charts
  const [installed] = useState(
    () => canOpenBrowserWindow() && (isStandalone() || isAppSolo(params)),
  );
  if (!installed) return null;
  return <Runtime key={scope} scope={scope} solo={solo} />;
}

function Runtime({ scope, solo }: { scope: string; solo: boolean }) {
  const windows = useMemo(() => browserWindowRestore(scope), [scope]);
  useEffect(() => windows.watchClosed(), [windows]);
  // What this window is for doesn't change with where it goes next
  const [opened] = useState(solo);
  if (opened) return solo ? <Tracked windows={windows} /> : null;
  return <Restorer windows={windows} />;
}

/** Sized once per page load, on what the window opened with */
let sized = false;

function Tracked({ windows }: { windows: WindowRestore }) {
  const { search } = useLocation();
  const layout = layoutOfSearch(new URLSearchParams(search));
  useEffect(() => {
    if (layout === undefined || layout === 'invalid') return;
    const tracked = windows.track(layout, windowBounds, (saved) => {
      // `window.open`'s size is the page's in one browser and the window's in
      // another: left alone it would lose a title bar's height every time
      if (sized || (saved.w === outerWidth && saved.h === outerHeight)) return;
      window.resizeTo(saved.w, saved.h);
    });
    sized = true;
    window.addEventListener('resize', tracked.update);
    window.addEventListener('pagehide', tracked.closing);
    window.addEventListener('pageshow', tracked.update);
    return () => {
      window.removeEventListener('resize', tracked.update);
      window.removeEventListener('pagehide', tracked.closing);
      window.removeEventListener('pageshow', tracked.update);
      tracked.stop();
    };
  }, [windows, layout]);
  return null;
}

function Restorer({ windows }: { windows: WindowRestore }) {
  // Asked only when there is something to restore: on the live terminal each
  // answer costs the api a strictly rate-limited lookup (lib/markets/nav.ts)
  const [wanted] = useState(windows.hasRecords);
  const allowed = useMarketsAccess({ enabled: wanted });
  const [run, setRun] = useState<RestoreRun | null>(null);
  useEffect(() => {
    if (!wanted || !allowed) return;
    const started = windows.restore();
    setRun(started);
    return () => {
      started.dispose();
      setRun(null);
    };
  }, [windows, wanted, allowed]);
  return run ? <RestoreCard run={run} /> : null;
}

/** Chromium opens one window per click, WebKit as many as asked for */
const isChromium = () => /Chrome\//.test(navigator.userAgent);

export function RestoreCard({ run }: { run: RestoreRun }) {
  const { missing, phase } = useSyncExternalStore(run.subscribe, run.get);
  const updateShown = useUpdatePromptShown();
  /** Said once blocked, and stays while a click's windows are opening */
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (phase === 'blocked') setAsked(true);
  }, [phase]);
  if (phase === 'idle' || updateShown || !(asked || phase === 'blocked')) {
    return null;
  }
  return (
    <BottomPromptSlot>
      <div className='flex gap-3 rounded-lg border border-input bg-card p-3.5 shadow-lg'>
        <AppWindow size={16} className='mt-0.5 shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div role='status' className='font-semibold text-[13px]'>
            {t('markets-restore-title', { n: missing })}
          </div>
          <div className='mt-0.5 text-[11px] text-muted-foreground leading-relaxed'>
            {isChromium()
              ? t('markets-restore-hint-chromium')
              : t('markets-restore-hint')}
          </div>
          <div className='mt-2 flex items-center gap-2'>
            <Button
              size='sm'
              className='h-7 px-3 text-[11px]'
              disabled={phase === 'opening'}
              onClick={run.retry}
            >
              {phase === 'opening'
                ? t('markets-restore-opening')
                : t('markets-restore-open')}
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-3 text-[11px] text-muted-foreground'
              onClick={run.dismiss}
            >
              {t('markets-restore-dismiss')}
            </Button>
          </div>
        </div>
      </div>
    </BottomPromptSlot>
  );
}

const windowBounds = (): WindowBounds => ({
  x: window.screenX,
  y: window.screenY,
  w: window.outerWidth,
  h: window.outerHeight,
});

/** Reading the property alone can throw where site data is blocked */
function storageOf(name: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return window[name];
  } catch {
    return null;
  }
}

function browserWindowRestore(scope: string): WindowRestore {
  const [nav] = performance.getEntriesByType(
    'navigation',
  ) as PerformanceNavigationTiming[];
  return createWindowRestore({
    scope,
    store: storageOf('localStorage'),
    session: storageOf('sessionStorage'),
    locks: (navigator as { locks?: LockManager }).locks,
    now: Date.now,
    schedule: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    onStorage: (cb) => {
      const listen = (e: StorageEvent) => {
        if (e.key !== null) cb(e.key, e.newValue);
      };
      window.addEventListener('storage', listen);
      return () => window.removeEventListener('storage', listen);
    },
    reloaded: nav?.type === 'reload',
    open: openPopup,
  });
}
