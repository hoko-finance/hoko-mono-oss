import { marketsStateKey } from '@hoko/schemas';
import type { KeyValueStore } from '@/lib/vela/chart-persistence';
import { flushPendingEdits } from '@/lib/vela/pending-edits';
import type { LayoutHub } from './layout-hub';
import {
  type MarketsLayoutStatus,
  type MarketsSaveFailure,
  type MarketsStateRemote,
  type MarketsStateStore,
  openMarketsState,
} from './state';

/** What the layouts talk to, swapped for fakes in tests */
export interface MarketsLayoutsEnv {
  /** The account's store, by key */
  remote?: (key: string) => MarketsStateRemote;
  store?: KeyValueStore | null;
  hub?: LayoutHub;
  schedule?: (fn: () => void, ms: number) => () => void;
}

/**
 * Opens a layout for the 「行情」 page's chart, as the browser's only window
 * saving it (state.ts `exclusive`), and tells it what the store can't see
 * for itself: an edit Vela still holds back, and whether the user has
 * touched anything yet.
 *
 * "Touched" is any press or key in this window since the chart was built,
 * not only on the chart: menus and dialogs edit it too. What Vela changed
 * by itself up to then is written out first, so it counts as its own
 */
export async function openChartStore(opts: {
  scope: string;
  layoutId: string | null;
  /** The chart's workspace once built, null before and after */
  workspace: () => object | null;
  onStatus: (status: MarketsLayoutStatus) => void;
  onFailure: (failure: MarketsSaveFailure) => void;
  env?: MarketsLayoutsEnv;
}): Promise<MarketsStateStore> {
  const { layoutId, workspace, env = {} } = opts;
  const collect = () => flushPendingEdits(workspace());
  let touched = false;
  const stopListening = () => {
    window.removeEventListener('pointerdown', onInput, true);
    window.removeEventListener('keydown', onInput, true);
  };
  const onInput = () => {
    if (!workspace()) return;
    collect();
    touched = true;
    stopListening();
  };
  window.addEventListener('pointerdown', onInput, true);
  window.addEventListener('keydown', onInput, true);

  const store = await openMarketsState({
    scope: opts.scope,
    layoutId,
    onFailure: opts.onFailure,
    exclusive: {
      onStatus: opts.onStatus,
      collect,
      touched: () => touched,
      ...(env.hub ? { hub: env.hub } : {}),
    },
    ...(env.remote ? { remote: env.remote(marketsStateKey(layoutId)) } : {}),
    ...(env.store === undefined ? {} : { store: env.store }),
    ...(env.schedule ? { schedule: env.schedule } : {}),
  });
  return {
    ...store,
    dispose() {
      stopListening();
      store.dispose();
    },
  };
}
