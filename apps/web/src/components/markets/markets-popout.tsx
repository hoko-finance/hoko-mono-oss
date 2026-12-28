import { marketsLayoutNameProblem } from '@hoko/schemas';
import { LayoutDashboard } from 'lucide-react';
import {
  type ComponentType,
  type ReactNode,
  type RefObject,
  useRef,
  useState,
} from 'react';
import { toast } from 'react-toastify';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import type { MarketsLayoutsEnv } from '@/lib/markets/chart-store';
import { layoutHub } from '@/lib/markets/layout-hub';
import {
  atLayoutLimit,
  layoutLimitText,
  suggestLayoutName,
} from '@/lib/markets/layout-names';
import { useMarketsTitle } from '@/lib/markets/window-title';
import type { MarketsPopout } from './markets-chart';
import { LayoutNameDialog } from './markets-layout-dialogs';
import { useLayoutList } from './use-markets-layouts';

export interface MarketsPopoutChartProps {
  popout: MarketsPopout;
  /** Goes at the front of the chart's top bar */
  menu: ReactNode;
  /** The chart puts the way to read its document here while it is up */
  docRef: RefObject<(() => string) | null>;
}

/**
 * A chart window popped out of 「行情」 in the desktop app (#2338), and the way
 * to keep what was done in it: 「另存为布局」 makes a layout of its content
 * (#2492).
 *
 * The window itself stays what it was, one chart in memory: turned into the
 * new layout's window it would hold that layout, and the user who then opens
 * it on the Markets page would find it read-only there.
 *
 * `Chart` is passed in for the same reason as in markets-layouts.tsx
 */
export function MarketsPopoutWindow({
  Chart,
  popout,
}: {
  Chart: ComponentType<MarketsPopoutChartProps>;
  popout: MarketsPopout;
}) {
  const scope = useAuth().did ?? 'local';
  return (
    <AccountPopout key={scope} scope={scope} Chart={Chart} popout={popout} />
  );
}

export function AccountPopout({
  scope,
  Chart,
  popout,
  env,
}: {
  scope: string;
  Chart: ComponentType<MarketsPopoutChartProps>;
  popout: MarketsPopout;
  /** Fixed; tests only */
  env?: MarketsLayoutsEnv;
}) {
  useMarketsTitle(t('markets-nav'));
  const docRef = useRef<(() => string) | null>(null);
  const { layouts, list } = useLayoutList(
    scope,
    env?.hub ?? layoutHub(scope),
    env,
  );
  /** What is being saved, read when asked for; null = no dialog */
  const [doc, setDoc] = useState<string | null>(null);

  const save = async (name: string) => {
    if (!layouts || doc === null)
      return { ok: false, reason: 'retry' } as const;
    const result = await layouts.create(name, doc);
    if (!result.ok) return result;
    setDoc(null);
    toast.success(t('markets-popout-saved', { name }));
    return null;
  };

  return (
    <>
      <Chart
        popout={popout}
        docRef={docRef}
        menu={
          <ActionHint text={t('markets-popout-save-as-hint')}>
            <button
              type='button'
              onClick={() => {
                // Another window or device may have changed the names
                void layouts?.refresh();
                setDoc(docRef.current?.() ?? null);
              }}
              // The same box as the layout menu's button, which is here in
              // the page's other windows (markets-layout-menu.tsx)
              className='tap-y flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 text-foreground text-xs hover:bg-accent'
            >
              <LayoutDashboard className='size-3.5 shrink-0 text-muted-foreground' />
              {t('markets-popout-save-as')}
            </button>
          </ActionHint>
        }
      />
      {doc === null ? null : (
        <LayoutNameDialog
          title={t('markets-popout-save-as')}
          initial={suggestLayoutName(list.doc)}
          submit={t('markets-layout-save')}
          blocked={atLayoutLimit(list.doc) ? layoutLimitText() : undefined}
          problemOf={(n) => marketsLayoutNameProblem(n, list.doc)}
          onSubmit={save}
          onClose={() => setDoc(null)}
        />
      )}
    </>
  );
}
