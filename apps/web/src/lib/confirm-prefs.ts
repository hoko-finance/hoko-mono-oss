import {
  CONFIRM_PREFS_KEY,
  type ConfirmPrefsDoc,
  confirmPrefsDoc,
} from '@hoko/schemas';
import { useEffect } from 'react';
import { create } from 'zustand';
import { useAuth } from '@/lib/auth';
import {
  browserStore,
  type KeyValueStore,
  type RemoteChartStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { sharedRemoteChartStore } from '@/lib/vela/chart-remote';

/**
 * Trade confirmation toggles (#1039, Discussion #1036).
 *
 * **Callers only ask `useNeedsConfirm(action)` (or `needsConfirmNow` in
 * callbacks), never reading settings themselves.** One toggle governs one
 * kind of **action**, regardless of entry point: if the same action prompts
 * in a table but not on the chart, users can't keep track. Turning it off
 * skips only the confirm-dialog layer; mutation, idempotency key and
 * accepted / failed toasts all stay the same — callers extract the submit
 * logic behind "the confirm button in the dialog" and call it from both
 * paths; don't write a separate submit path for skipping confirmation.
 *
 * Form dialogs (amend, close / reduce, leverage) aren't here: they're for
 * filling things in, not confirming. The exception is drag-to-amend on an
 * order line (`drag-amend`): the new price is set on release, leaving the
 * dialog with just a confirm button.
 *
 * Follows the account: stored as `confirm:v1` in `/preferences/chart-states`
 * (the same mechanism as #1027's chart preferences), with the local cache
 * split per account. The server wins; local changes not yet confirmed
 * written (pending) win locally.
 */

/**
 * All actions. For a new chart / popover operation, first add an entry here
 * and list it in the settings page's `CONFIRM_GROUPS`, then wire up the
 * caller — an action not listed in settings can't be turned off by users,
 * which amounts to always confirming
 */
export type ConfirmAction =
  // —— Placing orders ——
  /**
   * Perp order panel (market / limit / plan order). Default is **no
   * confirmation**: keeps the behavior since launch
   */
  | 'perp-order-panel'
  /** Chart quick-order popover (#1034) */
  | 'quick-order'
  /**
   * Not a dialog: whether the order line shows a Confirm button. A resting
   * order picked on the chart (right-click / ⊕ Buy / Sell Limit, Buy / Sell
   * Stop) is first drawn as a draft line with Confirm / Discard on it;
   * Confirm places it with no dialog. Off = the `quick-order` behavior
   * (dialog, or straight out). Default **off**: keeps the behavior it
   * shipped with — the draft line is opt-in. Not in the settings'
   * confirmation list: it's 「图上挂单先画待确认线」 under 图表 › 从图表交易
   * (#1839, `ChartPickLineToggleRow`), flipped without the risk notice
   */
  | 'chart-pick-line'
  // —— Cancelling ——
  /**
   * Cancel one regular order: the cancel button in the order table, the × on
   * a chart order line
   */
  | 'cancel-order'
  /**
   * "全部撤单" (Cancel all) for several orders at one price: touches many at
   * once. Not toggleable
   */
  | 'cancel-all'
  // —— Amending ——
  /**
   * Releasing a dragged order line amends directly at the new price (no
   * amend dialog)
   */
  | 'drag-amend'
  // —— Closing ——
  /**
   * Market close all: the button on the position row, the × on the entry
   * line (#1035)
   */
  | 'close-all'
  /**
   * Reverse: two market orders at once (close, then open). Not toggleable
   */
  | 'reverse'
  // —— TP/SL ——
  /** Cancel one TP (the × on a chart TP line, #1035) */
  | 'cancel-take-profit'
  /**
   * Cancel SL: leaves the position unprotected afterwards. Not toggleable
   */
  | 'cancel-stop-loss'
  /** Drag TP/SL out of the entry line; placed on release (#1035) */
  | 'drag-tpsl'
  /**
   * The "changes about to be made" list before the protection-set editor
   * submits
   */
  | 'protection-preview';

/**
 * The three always-confirmed actions with grayed-out toggles (finalized in
 * #1039)
 */
export const LOCKED_CONFIRM_ACTIONS = [
  'cancel-all',
  'cancel-stop-loss',
  'reverse',
] as const satisfies readonly ConfirmAction[];
export type LockedConfirmAction = (typeof LOCKED_CONFIRM_ACTIONS)[number];
export type ToggleableConfirmAction = Exclude<
  ConfirmAction,
  LockedConfirmAction
>;

/**
 * Values when the user hasn't changed anything. The perp order panel and the
 * chart's draft line default to off (keeping the status quo); all others
 * confirm
 */
export const CONFIRM_DEFAULTS: Readonly<
  Record<ToggleableConfirmAction, boolean>
> = {
  'perp-order-panel': false,
  'quick-order': true,
  'chart-pick-line': false,
  'cancel-order': true,
  'drag-amend': true,
  'close-all': true,
  'cancel-take-profit': true,
  'drag-tpsl': true,
  'protection-preview': true,
};

export const EMPTY_CONFIRM_PREFS: ConfirmPrefsDoc = { confirm: {}, acked: [] };

export function isLockedConfirmAction(
  action: ConfirmAction,
): action is LockedConfirmAction {
  return (LOCKED_CONFIRM_ACTIONS as readonly string[]).includes(action);
}

/**
 * The check itself. Non-toggleable actions are always true — even a stored
 * false (from an old version / hand-edited) is ignored. Unknown actions
 * (unreachable in theory: the types prevent it) count as needing
 * confirmation
 */
export function needsConfirm(
  doc: ConfirmPrefsDoc,
  action: ConfirmAction,
): boolean {
  if (isLockedConfirmAction(action)) return true;
  const set = doc.confirm[action];
  if (typeof set === 'boolean') return set;
  return CONFIRM_DEFAULTS[action] ?? true;
}

/**
 * Server / cached value → document. If the whole thing is unrecognizable,
 * treat it as never set (all defaults).
 * Unknown actions are **kept as is**: entries added by a newer frontend
 * must not be wiped when an older frontend (an old PWA-cached bundle)
 * changes another toggle
 */
export function resolveConfirmPrefs(raw: unknown): ConfirmPrefsDoc {
  const parsed = confirmPrefsDoc.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_CONFIRM_PREFS;
}

/**
 * Sets one entry. Stored explicitly (even if equal to the default): what the
 * user chose by hand shouldn't flip if the default changes later
 */
export function withConfirm(
  doc: ConfirmPrefsDoc,
  action: ToggleableConfirmAction,
  on: boolean,
): ConfirmPrefsDoc {
  return { ...doc, confirm: { ...doc.confirm, [action]: on } };
}

/**
 * Whether to show a risk notice before turning this off: once per action,
 * following the account
 */
export function needsRiskNotice(
  doc: ConfirmPrefsDoc,
  action: ToggleableConfirmAction,
): boolean {
  return !doc.acked.includes(action);
}

/**
 * Result of flipping a toggle in settings: non-toggleable ones don't move;
 * turning one off for the first time first needs the risk notice (`'ask'`),
 * then {@link turnOffAcked} turns it off after confirmation; turning on, or
 * turning off after the notice was seen, returns the new document directly
 */
export function toggleConfirm(
  doc: ConfirmPrefsDoc,
  action: ConfirmAction,
  next: boolean,
): ConfirmPrefsDoc | 'ask' | null {
  if (isLockedConfirmAction(action)) return null;
  if (!next && needsRiskNotice(doc, action)) return 'ask';
  return withConfirm(doc, action, next);
}

/**
 * "关闭确认" (Turn off confirmation) clicked in the risk notice: record it as
 * seen, then turn off
 */
export function turnOffAcked(
  doc: ConfirmPrefsDoc,
  action: ToggleableConfirmAction,
): ConfirmPrefsDoc {
  return withConfirm(withAcked(doc, action), action, false);
}

export function withAcked(
  doc: ConfirmPrefsDoc,
  action: ToggleableConfirmAction,
): ConfirmPrefsDoc {
  if (doc.acked.includes(action)) return doc;
  return { ...doc, acked: [...doc.acked, action] };
}

// —— State and read/write ——

interface ConfirmPrefsState {
  doc: ConfirmPrefsDoc;
}

const useConfirmPrefsStore = create<ConfirmPrefsState>(() => ({
  doc: EMPTY_CONFIRM_PREFS,
}));

/**
 * The current account's read/write channel, attached by
 * useConfirmPrefsSync; when not attached only memory changes
 */
let channel: {
  cache: KeyValueStore | null;
  remote: RemoteChartStore | null;
  /**
   * User changed something after the pull started: the pulled value won't
   * overwrite
   */
  touched: boolean;
} | null = null;

/** The caller's check: should this action show a confirm dialog right now */
export function useNeedsConfirm(action: ConfirmAction): boolean {
  return useConfirmPrefsStore((s) => needsConfirm(s.doc, action));
}

/**
 * Read on the spot in callbacks (outside render, like drag release or menu
 * clicks); same definition as useNeedsConfirm
 */
export function needsConfirmNow(action: ConfirmAction): boolean {
  return needsConfirm(useConfirmPrefsStore.getState().doc, action);
}

/**
 * For the settings page: the whole document (toggle states + actions whose
 * risk notice was seen)
 */
export function useConfirmPrefs(): ConfirmPrefsDoc {
  return useConfirmPrefsStore((s) => s.doc);
}

/**
 * Change a toggle: takes effect locally immediately, writing to cache and
 * server at the same time (no debounce: it's a single click in settings)
 */
export function updateConfirmPrefs(
  next: (doc: ConfirmPrefsDoc) => ConfirmPrefsDoc,
): void {
  const doc = next(useConfirmPrefsStore.getState().doc);
  useConfirmPrefsStore.setState({ doc });
  if (!channel) return;
  channel.touched = true;
  writeCache(channel.cache, doc);
  channel.remote?.write(CONFIRM_PREFS_KEY, doc);
  channel.remote?.flush();
}

function readCache(cache: KeyValueStore | null): ConfirmPrefsDoc {
  try {
    const raw = cache?.getItem(CONFIRM_PREFS_KEY);
    return raw == null
      ? EMPTY_CONFIRM_PREFS
      : resolveConfirmPrefs(JSON.parse(raw));
  } catch {
    return EMPTY_CONFIRM_PREFS;
  }
}

function writeCache(cache: KeyValueStore | null, doc: ConfirmPrefsDoc): void {
  try {
    cache?.setItem(CONFIRM_PREFS_KEY, JSON.stringify(doc));
  } catch {
    // Storage disabled: next visit just starts from defaults until the
    // server's copy is pulled
  }
}

/**
 * Pull the server's copy (pure logic, tested directly). Same rules as
 * ChartPrefsSync.pull:
 * - local changes not yet written: local wins and is resent;
 * - user changed something / another place wrote during the pull: don't
 *   overwrite;
 * - server has one: it wins; none: keep local (the cache belongs to this
 *   account, so if non-empty upload it once).
 * Returns the document to apply; `undefined` = leave as is
 */
export async function pullConfirmPrefs(
  remote: RemoteChartStore,
  local: ConfirmPrefsDoc,
  stillWanted: () => boolean,
): Promise<ConfirmPrefsDoc | undefined> {
  if (remote.pending(CONFIRM_PREFS_KEY)) {
    remote.write(CONFIRM_PREFS_KEY, local);
    remote.flush();
    return undefined;
  }
  let got: Map<string, unknown>;
  try {
    got = await remote.read([CONFIRM_PREFS_KEY]);
  } catch {
    // Offline: keep the local copy
    return undefined;
  }
  if (!stillWanted() || remote.pending(CONFIRM_PREFS_KEY)) return undefined;
  if (got.has(CONFIRM_PREFS_KEY)) {
    return resolveConfirmPrefs(got.get(CONFIRM_PREFS_KEY));
  }
  if (Object.keys(local.confirm).length > 0 || local.acked.length > 0) {
    remote.write(CONFIRM_PREFS_KEY, local);
    remote.flush();
  }
  return undefined;
}

/**
 * Mounted once at the App root: switching accounts switches the document
 * (served synchronously from the local cache first, then pulled from the
 * server). The settings page and callers only read the store and needn't
 * mount it themselves
 */
export function useConfirmPrefsSync(): void {
  const { ready, authenticated, did } = useAuth();
  const scope = did ?? 'local';
  const online = ready && authenticated;
  useEffect(() => {
    const raw = browserStore();
    const cache = raw ? scopedStore(raw, scope) : null;
    // Shares the same one as chart preferences (#1022): pending flags,
    // auto-retry and the top-bar sync icon all come from that mechanism
    const remote = online ? sharedRemoteChartStore(scope, cache) : null;
    const mine = { cache, remote, touched: false };
    channel = mine;
    const local = readCache(cache);
    useConfirmPrefsStore.setState({ doc: local });
    if (remote) {
      void pullConfirmPrefs(
        remote,
        local,
        () => channel === mine && !mine.touched,
      ).then((doc) => {
        if (!doc || channel !== mine || mine.touched) return;
        writeCache(cache, doc);
        useConfirmPrefsStore.setState({ doc });
      });
    }
    return () => {
      if (channel === mine) channel = null;
    };
  }, [scope, online]);
}
