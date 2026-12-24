import {
  applyAlertPatch,
  moveLineAnchors,
  pauseAlert,
  rearmAlert,
  resumeAlert,
} from '@hoko/price-alerts';
import {
  isPriceAlertEnded,
  type PriceAlert,
  type PriceAlertAnchor,
  type PriceAlertCreateRequest,
  type PriceAlertDrawingAnchorsRequest,
  type PriceAlertDrawingRemoveRequest,
  type PriceAlertImportResult,
  type PriceAlertLineTarget,
  type PriceAlertListResult,
  priceAlert,
  type PriceAlertPatch as ServerPatch,
} from '@hoko/schemas';
import { useEffect } from 'react';
import { toast } from 'react-toastify';
import { create } from 'zustand';
import { t } from '@/i18n';
import { modeScopedKey } from '@/lib/paper-mode';
import { setFiringLog } from './log';

/**
 * Chart price alerts on the server (#2025, #2066; phase 1, epic #2019,
 * kept them in `localStorage` and evaluated them in the page). The page
 * keeps a copy of the list for the chart, the panel and the dialog; engine
 * evaluates the server's rows and pushes firings back
 * (`price-alert-fired`, components/price-alert-runtime.tsx).
 *
 * ## Writes: local first, then the server, in order
 * Every change is applied to the page's copy at once — with the same
 * `@hoko/price-alerts` ops api runs, so the copy and the server agree — and
 * then sent; the callers keep their synchronous answer (a drag that moves a
 * line's alert, a toast that says how many alerts left with a drawing). The
 * requests go one at a time, in the order made: a create and the edit right
 * after it can't arrive the other way round. A request the server refuses
 * (or that never got an answer) shows one toast and reloads the list from
 * the server, so the page never keeps believing in a change that didn't
 * happen.
 *
 * ## Other tabs
 * A write is announced on a BroadcastChannel and the other tabs reload; a
 * tab also reloads when it comes back into view and once a minute while
 * visible (engine expires and fires alerts with no tab involved; a firing
 * also arrives as an event).
 *
 * ## Phase-1 alerts
 * The first load after sign-in imports this browser's phase-1 list
 * (`hoko:price-alerts:v2:<user>`, or v1 if v2 was never written) — as is,
 * ids and history kept, idempotent by id on the server. Then v2 is set to
 * `[]` (not removed: an old build still running would copy v1 over again
 * and evaluate them in the page, ringing twice) and the list is kept under
 * a backup key.
 */

// —— Phase-1 local list (read once, for the import) ——

// Mode-scoped (#2347, #2362): price alerts follow the trading mode, and the
// id is the Privy DID — the same in both modes. Phase 1 predates the
// in-page switch, so a list under the plain keys belongs to live; read from
// a live-host page switched to paper, it would be imported into the paper
// database and marked done, and the live account would never get it. The
// `paper:` keys never existed, so a switched page imports nothing
const KEY_PREFIX = modeScopedKey('hoko:price-alerts:v2:');
const V1_PREFIX = modeScopedKey('hoko:price-alerts:v1:');
const BACKUP_PREFIX = modeScopedKey('hoko:price-alerts:imported:');

/** Where phase 1 kept one user's alerts (since #2051) */
export function priceAlertsKey(userId: string): string {
  return `${KEY_PREFIX}${userId}`;
}

/** Where phase 1 kept them before #2051 */
export function priceAlertsV1Key(userId: string): string {
  return `${V1_PREFIX}${userId}`;
}

/** Where the imported list is kept after #2025's import */
export function priceAlertsBackupKey(userId: string): string {
  return `${BACKUP_PREFIX}${userId}`;
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    // Safari with storage blocked throws on the getter itself
    return undefined;
  }
}

/** Parses a stored value, dropping (and logging) anything the schema rejects */
export function parseStoredAlerts(raw: string | null): PriceAlert[] {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    console.warn('[price-alerts] stored value is not JSON; ignoring it');
    return [];
  }
  if (!Array.isArray(data)) {
    console.warn('[price-alerts] stored value is not a list; ignoring it');
    return [];
  }
  const out: PriceAlert[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    const parsed = priceAlert.safeParse(item);
    if (!parsed.success) {
      console.warn('[price-alerts] dropped an invalid alert', parsed.error);
      continue;
    }
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    out.push(parsed.data);
  }
  return out;
}

/** This browser's phase-1 alerts for `userId` still waiting to be imported */
export function localAlertsToImport(userId: string): PriceAlert[] {
  const s = storage();
  if (!s) return [];
  try {
    const v2 = s.getItem(priceAlertsKey(userId));
    if (v2 !== null) return parseStoredAlerts(v2);
    return parseStoredAlerts(s.getItem(priceAlertsV1Key(userId)));
  } catch {
    return [];
  }
}

/** After a successful import: empty v2, keep the list as a backup */
function markImported(userId: string, alerts: readonly PriceAlert[]): void {
  const s = storage();
  if (!s) return;
  try {
    const before = parseStoredAlerts(s.getItem(priceAlertsBackupKey(userId)));
    const ids = new Set(alerts.map((a) => a.id));
    s.setItem(
      priceAlertsBackupKey(userId),
      JSON.stringify([...before.filter((a) => !ids.has(a.id)), ...alerts]),
    );
    s.setItem(priceAlertsKey(userId), '[]');
  } catch (err) {
    // The import itself stands (idempotent by id): the next load tries the
    // same list again and the server leaves it as it is
    console.warn('[price-alerts] could not mark the import', err);
  }
}

// —— Server transport (injected in tests) ——

export type PriceAlertAction = 'pause' | 'resume' | 'rearm';

export interface PriceAlertsTransport {
  list(): Promise<PriceAlertListResult>;
  create(req: PriceAlertCreateRequest): Promise<PriceAlert>;
  patch(id: string, patch: ServerPatch): Promise<PriceAlert>;
  action(id: string, action: PriceAlertAction): Promise<PriceAlert>;
  remove(id: string): Promise<void>;
  import(alerts: readonly PriceAlert[]): Promise<PriceAlertImportResult>;
  moveDrawing(req: PriceAlertDrawingAnchorsRequest): Promise<PriceAlert[]>;
  removeDrawing(req: PriceAlertDrawingRemoveRequest): Promise<PriceAlert[]>;
  /** Deletes the ended ones among `ids`; the ids actually deleted */
  clearEnded(ids: readonly string[]): Promise<string[]>;
  clearFirings(): Promise<void>;
}

let transport: PriceAlertsTransport | undefined;

/** Installs the server client (api.ts's, at startup; a fake in tests) */
export function setPriceAlertsTransport(next: PriceAlertsTransport): void {
  transport = next;
}

function server(): PriceAlertsTransport {
  if (!transport) throw new Error('price alerts transport not installed');
  return transport;
}

// —— The page's copy ——

interface PriceAlertsState {
  /** Whose alerts are loaded; null = signed out, nothing loaded */
  userId: string | null;
  alerts: PriceAlert[];
  /** The first load from the server finished */
  loaded: boolean;
}

export const usePriceAlertsStore = create<PriceAlertsState>(() => ({
  userId: null,
  alerts: [],
  loaded: false,
}));

/** Requests in flight or waiting, in order */
let queue: Promise<unknown> = Promise.resolve();
/** Writes not yet answered: a reload waits for them (see `refresh`) */
let pending = 0;
/** Bumped on sign-out / user change: answers for the old user are dropped */
let generation = 0;

// Per mode: a live tab and a switched paper tab of the same user read
// different lists, so one's write is no reason for the other to reload
const CHANNEL = modeScopedKey('hoko:price-alerts');
let broadcast: BroadcastChannel | undefined;
function announce(userId: string): void {
  try {
    broadcast ??= new BroadcastChannel(CHANNEL);
    broadcast.postMessage({ userId });
  } catch {
    // No BroadcastChannel (old Safari): other tabs catch up on focus
  }
}

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Sends one write after the earlier ones; on success announces it to the
 * other tabs (and applies the server's record when `apply` is given), on
 * failure tells the user once and reloads the server's list.
 */
function send<T>(run: () => Promise<T>, apply?: (result: T) => void): void {
  const { userId } = usePriceAlertsStore.getState();
  if (!userId) return;
  const gen = generation;
  pending += 1;
  void enqueue(run).then(
    (result) => {
      pending -= 1;
      if (gen !== generation) return;
      apply?.(result);
      announce(userId);
    },
    (err: unknown) => {
      pending -= 1;
      if (gen !== generation) return;
      console.warn('[price-alerts] write failed', err);
      toast.error(t('price-alert-sync-failed'), {
        toastId: 'price-alert-sync-failed',
      });
      void refresh();
    },
  );
}

/** Puts the server's version of one alert in place (unless newer writes wait) */
function applyServer(alert: PriceAlert): void {
  if (pending > 0) return;
  usePriceAlertsStore.setState((s) => ({
    alerts: s.alerts.map((a) => (a.id === alert.id ? alert : a)),
  }));
}

/**
 * Loads the list and the firing log from the server. Queued behind the
 * writes not yet answered: a reload in between would put back the state
 * from before them (the page's copy already shows them).
 */
export function refresh(): Promise<void> {
  const { userId } = usePriceAlertsStore.getState();
  if (!userId || !transport) return Promise.resolve();
  const gen = generation;
  return enqueue(() => server().list()).then(
    (r) => {
      if (gen !== generation || pending > 0) return;
      usePriceAlertsStore.setState({ alerts: r.alerts, loaded: true });
      setFiringLog(r.firings);
    },
    (err: unknown) => {
      console.warn('[price-alerts] could not load alerts', err);
    },
  );
}

/** Imports this browser's phase-1 alerts once (see the file comment) */
async function importLocal(userId: string): Promise<void> {
  const local = localAlertsToImport(userId);
  if (local.length === 0) return;
  const gen = generation;
  try {
    const r = await enqueue(() => server().import(local));
    if (gen !== generation) return;
    markImported(userId, local);
    if (r.skipped.length > 0) {
      toast.warn(
        t('price-alert-import-skipped', { n: String(r.skipped.length) }),
      );
    }
    if (r.added.length > 0) await refresh();
  } catch (err) {
    // Kept locally: the next sign-in tries again
    console.warn('[price-alerts] import failed', err);
  }
}

/** Loads `userId`'s alerts (null clears) and imports the phase-1 list */
export async function loadPriceAlerts(userId: string | null): Promise<void> {
  generation += 1;
  pending = 0;
  usePriceAlertsStore.setState({ userId, alerts: [], loaded: false });
  setFiringLog([]);
  if (!userId) return;
  await refresh();
  await importLocal(userId);
}

/** How often a visible page reloads (expiries, firings while it slept) */
const REFRESH_MS = 60_000;

/**
 * Binds the store to the signed-in user and keeps it in step with the
 * server and the other tabs.
 */
export function usePriceAlertsUser(userId: string | null): void {
  useEffect(() => {
    void loadPriceAlerts(userId);
    if (!userId || typeof window === 'undefined') return;
    const visible = () => document.visibilityState === 'visible';
    const onVisible = () => {
      if (visible()) void refresh();
    };
    const tick = setInterval(() => {
      if (visible()) void refresh();
    }, REFRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (e: MessageEvent<{ userId?: string }>) => {
        if (e.data?.userId === userId) void refresh();
      };
    } catch {
      channel = undefined;
    }
    return () => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
      channel?.close();
      void loadPriceAlerts(null);
    };
  }, [userId]);
}

/**
 * Applies `fn` to the page's copy; every record it returns must pass the
 * schema, otherwise nothing changes (a caller bug should not show a record
 * the server would refuse). Returns whether it applied.
 */
function mutate(fn: (alerts: PriceAlert[]) => PriceAlert[] | null): boolean {
  const { userId, alerts } = usePriceAlertsStore.getState();
  if (!userId) return false;
  const next = fn(alerts);
  if (next === null) return false;
  for (const a of next) {
    const parsed = priceAlert.safeParse(a);
    if (!parsed.success) {
      console.warn('[price-alerts] refused an invalid alert', {
        id: a.id,
        error: parsed.error,
      });
      return false;
    }
  }
  usePriceAlertsStore.setState({ alerts: next });
  return true;
}

/** Replaces one alert with `fn(alert)`; null from `fn` = leave it */
function mutateOne(
  id: string,
  fn: (a: PriceAlert) => PriceAlert | null,
): PriceAlert | undefined {
  let changed: PriceAlert | undefined;
  const ok = mutate((list) => {
    const i = list.findIndex((a) => a.id === id);
    const cur = list[i];
    if (!cur) return null;
    const next = fn(cur);
    if (!next) return null;
    changed = next;
    const out = [...list];
    out[i] = next;
    return out;
  });
  return ok ? changed : undefined;
}

/** What the creator supplies; the rest is set here */
export type NewPriceAlert = Omit<
  PriceAlert,
  | 'id'
  | 'status'
  | 'createdAt'
  | 'triggeredAt'
  | 'lastTriggeredAt'
  | 'triggerCount'
  | 'lastBarStart'
  | 'armedAt'
>;

/**
 * Creates an active alert. Returns it, or undefined when it fails the
 * schema or nobody is signed in.
 */
export function createPriceAlert(
  input: NewPriceAlert,
  now: number = Date.now(),
): PriceAlert | undefined {
  const parsed = priceAlert.safeParse({
    ...input,
    id: crypto.randomUUID(),
    status: 'active',
    createdAt: now,
  });
  if (!parsed.success) {
    console.warn('[price-alerts] invalid new alert', parsed.error);
    return undefined;
  }
  const created = parsed.data;
  if (!mutate((list) => [...list, created])) return undefined;
  const { status: _s, createdAt: _c, ...req } = created;
  send(() => server().create(req), applyServer);
  return created;
}

/** The fields an edit may change; identity, status and history stay */
export type PriceAlertPatch = Partial<
  Pick<
    PriceAlert,
    | 'target'
    | 'condition'
    | 'frequency'
    | 'name'
    | 'note'
    | 'activeWindow'
    | 'end'
    | 'channels'
  >
>;

const CLEARABLE = ['name', 'note', 'activeWindow', 'end'] as const;

/**
 * The page's patch as the server takes it: a clearable key present with no
 * value (`undefined` / '') means "clear it", which JSON can only say as
 * `null`
 */
export function serverPatchOf(patch: PriceAlertPatch): ServerPatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) out[k] = v;
  }
  for (const k of CLEARABLE) {
    if (k in patch && !patch[k]) out[k] = null;
  }
  return out as ServerPatch;
}

/**
 * An edit. A new level or condition re-arms the alert (the server does the
 * same with its own clock; see `applyAlertPatch`).
 */
export function updatePriceAlert(
  id: string,
  patch: PriceAlertPatch,
  now: number = Date.now(),
): boolean {
  const body = serverPatchOf(patch);
  const changed = mutateOne(id, (a) => applyAlertPatch(a, body, now));
  if (!changed) return false;
  send(() => server().patch(id, body), applyServer);
  return true;
}

export function removePriceAlert(id: string): boolean {
  const ok = mutate((list) =>
    list.some((a) => a.id === id) ? list.filter((a) => a.id !== id) : null,
  );
  if (ok) send(() => server().remove(id));
  return ok;
}

/**
 * Deletes every ended (fired / expired) alert on the page's list. Returns
 * the removed records, for the toast's undo (restorePriceAlerts). The server
 * keeps one that is running again (re-enabled in another tab): the reload
 * then brings it back here.
 */
export function clearEndedAlerts(): PriceAlert[] {
  let removed: PriceAlert[] = [];
  const ok = mutate((list) => {
    removed = list.filter(isPriceAlertEnded);
    return removed.length > 0
      ? list.filter((a) => !isPriceAlertEnded(a))
      : null;
  });
  if (!ok) return [];
  const ids = removed.map((a) => a.id);
  send(
    () => server().clearEnded(ids),
    (gone) => {
      if (gone.length < ids.length) void refresh();
    },
  );
  return removed;
}

function action(
  id: string,
  name: PriceAlertAction,
  fn: (a: PriceAlert) => PriceAlert | null,
): boolean {
  if (!mutateOne(id, fn)) return false;
  send(() => server().action(id, name), applyServer);
  return true;
}

export function pausePriceAlert(id: string): boolean {
  return action(id, 'pause', pauseAlert);
}

export function resumePriceAlert(id: string): boolean {
  return action(id, 'resume', resumeAlert);
}

/** A fired or expired alert back to active (refused past its end time) */
export function rearmPriceAlert(id: string, now: number = Date.now()): boolean {
  return action(id, 'rearm', (a) => rearmAlert(a, now));
}

/**
 * Where a drawing lives. Drawing ids are only unique within one drawings
 * document, and the chart keeps one document per environment + contract
 * (chart-persistence's `drawingsKey`, shared by every exchange): ETH's
 * `dw-3` and BTC's `dw-3` are different lines. Not the exchange: the same
 * document shows on every exchange's chart of that contract, and an alert
 * on it follows it from any of them. The server matches the same way.
 */
export interface DrawingScope {
  env: PriceAlert['env'];
  symbol: string;
}

function onDrawing(a: PriceAlert, scope: DrawingScope, drawingId: string) {
  return (
    a.target.kind === 'line' &&
    a.target.drawingId === drawingId &&
    a.env === scope.env &&
    a.symbol === scope.symbol
  );
}

/**
 * The drawing `drawingId` moved or was edited: every alert on it follows.
 * A new geometry the schema rejects (a two-point line dragged vertical)
 * leaves the alerts on the old one.
 */
export function updateLineAnchors(
  scope: DrawingScope,
  drawingId: string,
  anchors: PriceAlertAnchor[],
  extra: Partial<Pick<PriceAlertLineTarget, 'extend' | 'scale'>> = {},
): boolean {
  const ok = mutate((list) => {
    let hit = false;
    const next = list.map((a) => {
      if (!onDrawing(a, scope, drawingId)) return a;
      const moved = moveLineAnchors(a, anchors, extra);
      if (!moved) return a;
      hit = true;
      return moved;
    });
    return hit ? next : null;
  });
  if (ok) {
    send(() =>
      server().moveDrawing({ ...scope, drawingId, anchors, ...extra }),
    );
  }
  return ok;
}

/**
 * The drawing was deleted: its alerts go with it. Returns the removed
 * records (the caller's toast says how many, and keeps them so an undo of
 * the deletion can put them back — restorePriceAlerts).
 */
export function removeByDrawing(
  scope: DrawingScope,
  drawingId: string,
): PriceAlert[] {
  let removed: PriceAlert[] = [];
  const ok = mutate((list) => {
    removed = list.filter((a) => onDrawing(a, scope, drawingId));
    return removed.length > 0
      ? list.filter((a) => !onDrawing(a, scope, drawingId))
      : null;
  });
  if (!ok) return [];
  send(() => server().removeDrawing({ ...scope, drawingId }));
  return removed;
}

/**
 * Puts back alerts removed with their drawing (or by the panel's delete),
 * as they were. One already there is left as is. Returns how many came
 * back.
 */
export function restorePriceAlerts(alerts: readonly PriceAlert[]): number {
  let back: PriceAlert[] = [];
  const ok = mutate((list) => {
    const have = new Set(list.map((a) => a.id));
    back = alerts.filter((a) => !have.has(a.id));
    return back.length > 0 ? [...list, ...back] : null;
  });
  if (!ok) return 0;
  send(() => server().import(back));
  return back.length;
}

/**
 * The server recorded a firing (the `price-alert-fired` event carries the
 * alert as stored after it): the page's copy takes it. An alert the page
 * doesn't have (deleted meanwhile, another tab's create not loaded yet) is
 * left out; the next reload settles it.
 */
export function applyFiredAlert(alert: PriceAlert): void {
  if (pending > 0) return;
  usePriceAlertsStore.setState((s) => ({
    alerts: s.alerts.map((a) => (a.id === alert.id ? alert : a)),
  }));
}

/** Empties the signed-in user's firing log (server and page) */
export function clearFiringLog(): boolean {
  if (!usePriceAlertsStore.getState().userId) return false;
  setFiringLog([]);
  send(() => server().clearFirings());
  return true;
}
