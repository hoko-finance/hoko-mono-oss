import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import type { MarketsLayoutsEnv } from '@/lib/markets/chart-store';
import { type LayoutHub, layoutHub } from '@/lib/markets/layout-hub';
import { layoutOfSearch, withLayout } from '@/lib/markets/layout-names';
import {
  lastMarketsLayout,
  type MarketsLayouts,
  type MarketsLayoutsSnapshot,
  openMarketsLayouts,
  rememberMarketsLayout,
} from '@/lib/markets/layouts';
import { useSoloMarkets } from '@/lib/markets/nav';

const UNREAD: MarketsLayoutsSnapshot = {
  status: 'loading',
  doc: { version: 1, items: [] },
};
const readNothing = () => UNREAD;
const watchNothing = () => () => {};

/** The account's layout list, kept up to date while the component shows */
export function useLayoutList(
  scope: string,
  hub: LayoutHub,
  /** Fixed; tests only */
  env: MarketsLayoutsEnv = {},
): {
  /** Null for the first render only */
  layouts: MarketsLayouts | null;
  list: MarketsLayoutsSnapshot;
} {
  const { store } = env;
  const [layouts, setLayouts] = useState<MarketsLayouts | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one list per account; `env` is fixed
  useEffect(() => {
    const opened = openMarketsLayouts({
      scope,
      hub,
      ...(env.remote ? { remote: env.remote } : {}),
      ...(store === undefined ? {} : { store }),
    });
    setLayouts(opened);
    return () => opened.dispose();
  }, [scope, hub]);
  const list = useSyncExternalStore(
    layouts?.subscribe ?? watchNothing,
    layouts?.get ?? readNothing,
  );
  return { layouts, list };
}

export interface MarketsLayoutChoice {
  /** The layout to show; null = the default one */
  id: string | null;
  list: MarketsLayoutsSnapshot;
  /** Null for the first render only */
  layouts: MarketsLayouts | null;
  hub: LayoutHub;
  /** Shows another layout; `replace` = Back doesn't return to this one */
  go: (id: string | null, replace?: boolean) => void;
}

/**
 * Which layout the 「行情」 page shows (epic #2488). The address decides
 * (`/markets?layout={id}`), so a refresh, Back / Forward and a second window
 * each get theirs; without one it is the layout last switched to on this
 * device, the default one if none was, written into the address.
 *
 * The page doesn't wait for the layout list to open the layout. If the list
 * then turns out not to have it, the default one opens instead; a list that
 * couldn't be read proves nothing, and the layout stays
 */
export function useMarketsLayouts(
  scope: string,
  env: MarketsLayoutsEnv = {},
): MarketsLayoutChoice {
  const { store } = env;
  const hub = env.hub ?? layoutHub(scope);
  const { layouts, list } = useLayoutList(scope, hub, env);

  const [search, setSearch] = useSearchParams();
  const named = layoutOfSearch(search);
  /**
   * What an address without a layout means. Once the page shows one it is
   * that one: the nav's 「行情」 link clicked on the page itself must not jump
   * to the layout another window switched to
   */
  const [unnamed, setUnnamed] = useState(() => lastMarketsLayout(scope, store));
  const id = named === undefined ? unnamed : named === 'invalid' ? null : named;
  const go = useCallback(
    (next: string | null, replace = false) =>
      setSearch((cur) => withLayout(cur, next), { replace }),
    [setSearch],
  );
  const notFound = () =>
    // One id: StrictMode runs the effects below twice
    toast.info(t('markets-layout-not-found'), {
      toastId: 'markets-layout-not-found',
    });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `go` changes with every address
  useEffect(() => {
    if (named === undefined) go(id, true);
    if (named === 'invalid') {
      notFound();
      go(null, true);
    }
    setUnnamed(id);
  }, [named, id]);

  const listed = id === null || list.doc.items.some((l) => l.id === id);
  /** The layout shown, once the list had it (or couldn't be read) */
  const known = useRef<string | null>(null);
  /** The layout the list was asked about since it is shown */
  const asked = useRef<string | null>(id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: judged when the layout or the list changes
  useEffect(() => {
    if (id === null || listed) {
      known.current = id;
      return;
    }
    if (list.status !== 'ready') {
      // Couldn't be read, so the page goes on with it, maybe for long: found
      // missing later, it is treated as deleted, not swapped away with what
      // the user did meanwhile
      if (list.status !== 'loading') known.current = id;
      return;
    }
    if (known.current === id) {
      // Deleted while on screen, maybe on another device, which this
      // browser's windows didn't hear of: the page says so and offers to
      // keep what it shows, rather than saving on where nobody can open it
      hub.layoutDeleted(id);
      return;
    }
    if (asked.current !== id) {
      // An address opened just now (Back, a link): the list on hand may be
      // older than the layout
      asked.current = id;
      void layouts?.refresh();
      return;
    }
    // Already open while the list was read: nothing of it may be saved
    hub.layoutDeleted(id);
    notFound();
    go(null, true);
  }, [id, listed, list]);

  // —— Where the page opens next time: the layout switched to here. Not the
  // one it merely opened on (a link, a refresh), nor anything shown in a
  // window opened for a layout: that one is extra, and must not change what
  // the page itself comes back to ——
  const solo = useSoloMarkets();
  const settledOn = useRef(id);
  useEffect(() => {
    if (!listed || settledOn.current === id) return;
    settledOn.current = id;
    if (!solo) rememberMarketsLayout(scope, id, store);
  }, [scope, id, listed, solo, store]);

  return { id, list, layouts, hub, go };
}
