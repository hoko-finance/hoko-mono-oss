import { marketsLayoutNameProblem } from '@hoko/schemas';
import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import { marketsScope, writeMaximizedCell } from '@/lib/chart-view-state';
import {
  type MarketsLayoutsEnv,
  openChartStore,
} from '@/lib/markets/chart-store';
import type { LayoutHub } from '@/lib/markets/layout-hub';
import {
  atLayoutLimit,
  layoutLimitText,
  layoutName,
  suggestLayoutName,
} from '@/lib/markets/layout-names';
import {
  canFocusLayoutWindow,
  canOpenLayoutWindow,
  openLayoutWindow,
} from '@/lib/markets/layout-window';
import type { MarketsLayoutsFailure } from '@/lib/markets/layouts';
import type {
  MarketsLayoutStatus,
  MarketsSaveFailure,
  MarketsStateStore,
} from '@/lib/markets/state';
import { isUnsaved, MarketsLayoutBanner } from './markets-layout-banner';
import {
  LayoutDeleteDialog,
  LayoutNameDialog,
  LayoutTakeOverDialog,
} from './markets-layout-dialogs';
import { MarketsLayoutMenu } from './markets-layout-menu';
import { useMarketsLayouts } from './use-markets-layouts';

/** The layout a chart is built from, fixed for the chart's life */
export interface MarketsChartLayout {
  /** Null = the default one */
  id: string | null;
  open: (opts: {
    /** The workspace once built, null before and after */
    workspace: () => object | null;
    onFailure: (failure: MarketsSaveFailure) => void;
  }) => Promise<MarketsStateStore>;
  /**
   * The chart goes on with this store. Not called by one that was closed
   * while opening (StrictMode's first mount)
   */
  onOpened: (store: MarketsStateStore) => void;
}

export interface MarketsLayoutChartProps {
  layout: MarketsChartLayout;
  /** Goes at the front of the chart's top bar */
  menu: ReactNode;
}

type Asking =
  /**
   * `doc`: what the new layout starts with (null = blank), read when asked
   * for — the page may open the layout again while its name is typed
   */
  | { what: 'new'; title: string; doc: string | null }
  | { what: 'rename'; id: string | null; name: string }
  | { what: 'delete'; id: string; name: string; inUse: boolean }
  | { what: 'take-over' };

/**
 * The 「行情」 page on one of its layouts (epic #2488): which one, the menu
 * and dialogs around it, and what it says when another window has it.
 *
 * Another layout is another chart: the chart is mounted afresh (`key`), so
 * nothing of the one before — its store, its windows, an open dialog — can
 * reach the next one's document. On the way out it hands its last edit to
 * its own store (markets-chart.tsx' cleanup: workspace first, then store).
 *
 * `Chart` is passed in so that this file, and its tests, don't load Vela
 */
export function MarketsLayouts({
  Chart,
}: {
  Chart: ComponentType<MarketsLayoutChartProps>;
}) {
  const scope = useAuth().did ?? 'local';
  return <AccountLayouts key={scope} scope={scope} Chart={Chart} />;
}

export function AccountLayouts({
  scope,
  Chart,
  env,
}: {
  scope: string;
  Chart: ComponentType<MarketsLayoutChartProps>;
  /** Fixed; tests only */
  env?: MarketsLayoutsEnv;
}) {
  const { id, list, layouts, hub, go } = useMarketsLayouts(scope, env);
  /** Bumped to open the same layout again, on its latest saved content */
  const [round, setRound] = useState(0);
  const chartKey = `${id ?? 'default'}:${round}`;
  const [opened, setOpened] = useState<{
    store: MarketsStateStore;
    status: MarketsLayoutStatus;
  } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [taking, setTaking] = useState(false);
  const name = layoutName(id, list);
  useWindowTitle(
    name === undefined
      ? t('markets-nav')
      : t('markets-layout-window-title', { name }),
  );

  /** An answer that comes after the user left must not bring them back */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: one per chart; `env` is fixed
  const layout = useMemo<MarketsChartLayout>(
    () => ({
      id,
      async open({ workspace, onFailure }) {
        let own: MarketsStateStore | null = null;
        const base = await openChartStore({
          scope,
          layoutId: id,
          workspace,
          onFailure,
          onStatus: () =>
            setOpened((cur) =>
              cur && cur.store === own
                ? { store: cur.store, status: cur.store.status() }
                : cur,
            ),
          ...(env ? { env } : {}),
        });
        own = {
          ...base,
          dispose() {
            setOpened((cur) => (cur?.store === own ? null : cur));
            base.dispose();
          },
        };
        return own;
      },
      onOpened: (s) => setOpened({ store: s, status: s.status() }),
    }),
    [chartKey],
  );

  const store = opened?.store ?? null;
  const status = opened?.status;
  const latestStore = useRef(store);
  latestStore.current = store;
  useEffect(() => {
    // This window has the layout but shows an older document than the saved
    if (status === 'reload') setRound((n) => n + 1);
  }, [status]);

  const create = async (doc: string | null, newName: string) => {
    const result = await (layouts?.create(newName, doc) ?? UNREACHABLE);
    if (!result.ok) return result;
    if (alive.current) {
      setAsking(null);
      go(result.id, status === 'deleted');
    }
    return null;
  };
  const rename = async (
    { id: target, name: before }: { id: string | null; name: string },
    newName: string,
  ) => {
    if (newName === before) {
      setAsking(null);
      return null;
    }
    const result = await (layouts?.rename(target, newName) ?? UNREACHABLE);
    if (!result.ok) return result;
    setAsking(null);
    return null;
  };
  const remove = async (target: string) => {
    const result = await (layouts?.remove(target) ?? UNREACHABLE);
    if (!result.ok) return result;
    writeMaximizedCell(null, undefined, marketsScope(target));
    if (alive.current) {
      setAsking(null);
      if (target === id) go(null, true);
    }
    return null;
  };
  const takeOver = async () => {
    if (!store || taking) return;
    setAsking(null);
    setTaking(true);
    const ok = await store.takeOver();
    setTaking(false);
    // Not if the user went to another layout meanwhile
    if (!ok && latestStore.current === store && store.status() !== 'deleted') {
      toast.error(t('markets-layout-take-over-failed'));
    }
  };

  const watchInUse = hub.watchInUse;
  const onRefresh = useCallback(() => void layouts?.refresh(), [layouts]);
  // Its own dialog says it: no "was deleted" row under it meanwhile
  const deletingShown = asking?.what === 'delete' && asking.id === id;

  return (
    <div className='absolute inset-0 flex flex-col'>
      {status && isUnsaved(status) && !deletingShown ? (
        <MarketsLayoutBanner
          status={status}
          taking={taking}
          onSaveAs={() =>
            setAsking({
              what: 'new',
              title: t('markets-layout-save-as'),
              doc: store?.current() ?? null,
            })
          }
          onTakeOver={() => {
            if (store?.edited()) setAsking({ what: 'take-over' });
            else void takeOver();
          }}
          onGoDefault={() => go(null, true)}
        />
      ) : null}
      <div className='relative min-h-0 flex-1'>
        <Chart
          key={chartKey}
          layout={layout}
          menu={
            <MarketsLayoutMenu
              list={list}
              current={id}
              watchInUse={watchInUse}
              canCopy={store !== null}
              onPick={(next) => go(next)}
              onNew={(from) =>
                setAsking(
                  from === 'copy'
                    ? {
                        what: 'new',
                        title: t('markets-layout-copy'),
                        doc: store?.current() ?? null,
                      }
                    : {
                        what: 'new',
                        title: t('markets-layout-new'),
                        doc: null,
                      },
                )
              }
              onOpenWindow={
                canOpenLayoutWindow()
                  ? (...args) => openWindow(hub, ...args)
                  : undefined
              }
              canFocusWindow={canFocusLayoutWindow()}
              onRename={(target, was) =>
                setAsking({ what: 'rename', id: target, name: was })
              }
              onDelete={(target, was) => {
                setAsking({
                  what: 'delete',
                  id: target,
                  name: was,
                  inUse: false,
                });
                void hub
                  .inUse()
                  .then((used) =>
                    setAsking((cur) =>
                      cur?.what === 'delete' && cur.id === target
                        ? { ...cur, inUse: used.has(target) }
                        : cur,
                    ),
                  );
              }}
              onRefresh={onRefresh}
            />
          }
        />
        {store ? null : (
          <div className='pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground text-sm'>
            {t('shell-loading')}
          </div>
        )}
      </div>
      {asking?.what === 'new' ? (
        <LayoutNameDialog
          title={asking.title}
          initial={suggestLayoutName(list.doc)}
          submit={t('markets-layout-create')}
          blocked={atLayoutLimit(list.doc) ? layoutLimitText() : undefined}
          problemOf={(n) => marketsLayoutNameProblem(n, list.doc)}
          onSubmit={(n) => create(asking.doc, n)}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.what === 'rename' ? (
        <LayoutNameDialog
          title={t('markets-layout-rename')}
          initial={asking.name}
          submit={t('markets-layout-save')}
          problemOf={(n) => marketsLayoutNameProblem(n, list.doc, asking.id)}
          onSubmit={(n) => rename(asking, n)}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.what === 'delete' ? (
        <LayoutDeleteDialog
          name={asking.name}
          inUse={asking.inUse}
          onConfirm={() => remove(asking.id)}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.what === 'take-over' ? (
        <LayoutTakeOverDialog
          onConfirm={() => void takeOver()}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </div>
  );
}

function openWindow(hub: LayoutHub, id: string, name: string, inUse: boolean) {
  void openLayoutWindow(id, inUse, hub).then((result) => {
    if (result === 'in-use') {
      toast.info(t('markets-layout-open-window-in-use', { name }));
    } else if (result === 'blocked') {
      toast.error(t('markets-layout-open-window-blocked'));
    } else if (result === 'failed') {
      toast.error(t('markets-open-in-window-failed'));
    }
  });
}

const UNREACHABLE: MarketsLayoutsFailure = { ok: false, reason: 'retry' };

/**
 * The window's title while the page shows, so that several windows can be
 * told apart in the Dock and the window menu; the one before comes back
 */
function useWindowTitle(title: string) {
  useEffect(() => {
    const before = document.title;
    return () => {
      document.title = before;
    };
  }, []);
  useEffect(() => {
    document.title = title;
  }, [title]);
}
