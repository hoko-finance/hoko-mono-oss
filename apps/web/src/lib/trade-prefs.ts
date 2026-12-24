import {
  ALERT_SOUND_DEFAULT,
  DRAFT_RISK_ACCOUNT_BALANCE_DEFAULT,
  DRAFT_RISK_ATR_INTERVAL_DEFAULT,
  DRAFT_RISK_ATR_LENGTH_DEFAULT,
  DRAFT_RISK_ATR_MULT_DECIMALS,
  DRAFT_RISK_ATR_MULT_DEFAULT,
  DRAFT_RISK_COST_PCT_DEFAULT,
  DRAFT_RISK_ENABLED_DEFAULT,
  DRAFT_RISK_INCLUDE_FEES_DEFAULT,
  DRAFT_RISK_LOSS_AMOUNT_DECIMALS,
  DRAFT_RISK_LOSS_AMOUNT_DEFAULT,
  DRAFT_RISK_LOSS_FILL_DEFAULT,
  DRAFT_RISK_MODE_DEFAULT,
  DRAFT_RISK_REWARD_RISK_DECIMALS,
  DRAFT_RISK_REWARD_RISK_DEFAULT,
  DRAFT_RISK_RISK_PCT_DECIMALS,
  DRAFT_RISK_RISK_PCT_DEFAULT,
  DRAFT_RISK_STOP_BASIS_DEFAULT,
  type DraftRiskAtrInterval,
  type DraftRiskLossFill,
  type DraftRiskMode,
  type DraftRiskPrefs,
  type DraftRiskStopBasis,
  draftRiskAccountBalance,
  draftRiskAtrLength,
  draftRiskAtrMult,
  draftRiskCostPct,
  draftRiskLossAmount,
  draftRiskRewardRisk,
  draftRiskRiskPct,
  FILL_SOUND_DEFAULT,
  PENDING_ORDER_TTL_DEFAULT,
  type PendingOrderTtl,
  SLIPPAGE_PCT_DECIMALS,
  SLIPPAGE_PCT_DEFAULT,
  SLIPPAGE_PCT_MAX,
  SLIPPAGE_PCT_MIN,
  SOUND_IN_SILENT_MODE_DEFAULT,
  TPSL_SOUND_DEFAULT,
  TRADE_PREFS_KEY,
  type TradePrefsDoc,
  tradePrefsDoc,
} from '@hoko/schemas';
import { useEffect, useMemo } from 'react';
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
 * Order preferences from the trade settings: the slippage — how far past
 * its trigger a stop limit's limit price sits (#1166) — whether a confirmed
 * fill plays a sound (lib/fill-sound.ts), whether a triggered price alert
 * plays its sound (lib/sounds.ts), and the chart draft order
 * stop-loss & sizing preset (#1818, read by the draft line in #1819).
 *
 * Follows the account like the confirmation toggles (confirm-prefs.ts, the
 * same rules and the same channel): stored as `trade:v1` in
 * `/preferences/chart-states`, local cache split per account, the server
 * wins, local changes not yet confirmed written win locally. Only what the
 * user changed is stored; a missing value follows the default here.
 */

export const EMPTY_TRADE_PREFS: TradePrefsDoc = {};

/** Server / cached value → document; unrecognizable = never set */
export function resolveTradePrefs(raw: unknown): TradePrefsDoc {
  const parsed = tradePrefsDoc.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_TRADE_PREFS;
}

export function slippagePctOf(doc: TradePrefsDoc): number {
  return doc.slippagePct ?? SLIPPAGE_PCT_DEFAULT;
}

/** null = the user cleared it: no expiry */
export function pendingOrderTtlOf(doc: TradePrefsDoc): PendingOrderTtl | null {
  return doc.pendingOrderTtl === undefined
    ? PENDING_ORDER_TTL_DEFAULT
    : doc.pendingOrderTtl;
}

export function fillSoundOf(doc: TradePrefsDoc): boolean {
  return doc.fillSound ?? FILL_SOUND_DEFAULT;
}

export function alertSoundOf(doc: TradePrefsDoc): boolean {
  return doc.alertSound ?? ALERT_SOUND_DEFAULT;
}

export function tpslSoundOf(doc: TradePrefsDoc): boolean {
  return doc.tpslSound ?? TPSL_SOUND_DEFAULT;
}

export function soundInSilentModeOf(doc: TradePrefsDoc): boolean {
  return doc.soundInSilentMode ?? SOUND_IN_SILENT_MODE_DEFAULT;
}

/**
 * What the settings field typed → a slippage to store, or undefined when it
 * isn't one (empty, not a number, out of range, more than two decimals).
 * Refused rather than clamped: a 60 typed for 6 silently becoming 6 — or a
 * 0.125 becoming 0.13 — would set an order price the user didn't type
 */
export function parseSlippagePct(text: string): number | undefined {
  const s = text.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  const decimals = s.split('.')[1]?.length ?? 0;
  if (decimals > SLIPPAGE_PCT_DECIMALS) return undefined;
  const v = Number(s);
  return v >= SLIPPAGE_PCT_MIN && v <= SLIPPAGE_PCT_MAX ? v : undefined;
}

// —— Chart draft order stop-loss & sizing preset (#1818) ——

/**
 * The preset with every default applied — what the chart's draft order line
 * (#1819) reads. The stored `draftRisk` keeps only what the user changed
 */
export type ResolvedDraftRisk = {
  enabled: boolean;
  mode: DraftRiskMode;
  lossAmount: number;
  costPct: number;
  rewardRisk: number;
  /** Loss amounts pay the open + close taker fees (#2226) */
  includeFees: boolean;
  /**
   * What the stop distance is measured by (#2514). Order paths don't read
   * this or `costPct` directly: `useStopPct` (lib/atr-stop.ts) gives the one
   * in effect
   */
  stopBasis: DraftRiskStopBasis;
  atrMult: number;
  atrLength: number;
  atrInterval: DraftRiskAtrInterval;
};

export function draftRiskOf(doc: TradePrefsDoc): ResolvedDraftRisk {
  const d = doc.draftRisk;
  return {
    enabled: d?.enabled ?? DRAFT_RISK_ENABLED_DEFAULT,
    mode: d?.mode ?? DRAFT_RISK_MODE_DEFAULT,
    lossAmount: d?.lossAmount ?? DRAFT_RISK_LOSS_AMOUNT_DEFAULT,
    costPct: d?.costPct ?? DRAFT_RISK_COST_PCT_DEFAULT,
    rewardRisk: d?.rewardRisk ?? DRAFT_RISK_REWARD_RISK_DEFAULT,
    includeFees: d?.includeFees ?? DRAFT_RISK_INCLUDE_FEES_DEFAULT,
    stopBasis: d?.stopBasis ?? DRAFT_RISK_STOP_BASIS_DEFAULT,
    atrMult: d?.atrMult ?? DRAFT_RISK_ATR_MULT_DEFAULT,
    atrLength: d?.atrLength ?? DRAFT_RISK_ATR_LENGTH_DEFAULT,
    atrInterval: d?.atrInterval ?? DRAFT_RISK_ATR_INTERVAL_DEFAULT,
  };
}

/**
 * A typed field → number, or undefined unless it's plain digits with at
 * most `decimals` decimals. The range check is the schema's own (shared
 * with the server), so web can't accept what the server would refuse
 */
function parseTyped(
  text: string,
  decimals: number,
  schema: { safeParse: (v: unknown) => { success: boolean } },
): number | undefined {
  const s = text.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  if ((s.split('.')[1]?.length ?? 0) > decimals) return undefined;
  const v = Number(s);
  return schema.safeParse(v).success ? v : undefined;
}

/**
 * Refused rather than rounded or clamped, like the slippage: 100.005 quietly
 * becoming 100.01 — or 90% becoming 80% — would size a real order on a
 * number the user didn't type
 */
export function parseDraftRiskLossAmount(text: string): number | undefined {
  return parseTyped(text, DRAFT_RISK_LOSS_AMOUNT_DECIMALS, draftRiskLossAmount);
}

export function parseDraftRiskCostPct(text: string): number | undefined {
  return parseTyped(text, 0, draftRiskCostPct);
}

export function parseDraftRiskRewardRisk(text: string): number | undefined {
  return parseTyped(text, DRAFT_RISK_REWARD_RISK_DECIMALS, draftRiskRewardRisk);
}

export function parseDraftRiskAtrMult(text: string): number | undefined {
  return parseTyped(text, DRAFT_RISK_ATR_MULT_DECIMALS, draftRiskAtrMult);
}

export function parseDraftRiskAtrLength(text: string): number | undefined {
  return parseTyped(text, 0, draftRiskAtrLength);
}

// —— How the loss amount is filled (#2075) ——

/**
 * The loss amount's fill and the manual fill's balance / risk %, defaults
 * applied. Kept apart from ResolvedDraftRisk on purpose: every order path
 * reads that one and only its `lossAmount`; these three only say how the
 * settings row produced that number.
 *
 * Also the default source for a newly drawn Vela position tool (#2076):
 * `accountBalance` / `riskPct` map onto its `accountBalance` /
 * `riskPercent` one to one (same units, ranges and steps, see the schema
 * constants). They hold whatever was last typed under the manual fill — or
 * Vela's own defaults (10000 × 1%) when never typed — even while the fill
 * is `actual`, so a reader that wants "what the user sizes on" should check
 * `fill` first
 */
export type ResolvedLossFill = {
  fill: DraftRiskLossFill;
  accountBalance: number;
  riskPct: number;
};

export function lossFillOf(doc: TradePrefsDoc): ResolvedLossFill {
  const d = doc.draftRisk;
  return {
    fill: d?.lossFill ?? DRAFT_RISK_LOSS_FILL_DEFAULT,
    accountBalance: d?.accountBalance ?? DRAFT_RISK_ACCOUNT_BALANCE_DEFAULT,
    riskPct: d?.riskPct ?? DRAFT_RISK_RISK_PCT_DEFAULT,
  };
}

/**
 * Loss amount = balance × risk %, **cut down** to the cent rather than
 * rounded: 12345 × 0.5% is 61.725, and rounding up would size orders on a
 * loss above the % the user chose. Integer cents (balance is whole, risk %
 * has one decimal, so balance × risk tenths ÷ 10 is exact up to the 1e12
 * cap, < 2^53) — no floating-point tail turning 61.73 into 61.72.
 * undefined when that comes to less than a cent (1 × 0.1% = 0.001): the
 * loss amount must be > 0, and quietly storing 0.01 would be a number the
 * user didn't pick
 */
export function lossAmountFromBalance(
  accountBalance: number,
  riskPct: number,
): number | undefined {
  const tenths = Math.round(riskPct * 10);
  const cents = Math.floor((accountBalance * tenths) / 10);
  return cents >= 1 ? cents / 100 : undefined;
}

/**
 * Risk % a loss amount is of the account's live equity (the actual fill's
 * read-out). undefined when there is no usable equity — not bound, still
 * loading, failed, or 0 — so the row shows "—" instead of a made-up 0% or
 * a division by zero
 */
export function riskPctOfEquity(
  lossAmount: number,
  equity: number | undefined,
): number | undefined {
  if (equity === undefined || !Number.isFinite(equity) || equity <= 0)
    return undefined;
  return (lossAmount / equity) * 100;
}

/** Whole units only, like Vela's balance field (step 1, integer) */
export function parseDraftRiskAccountBalance(text: string): number | undefined {
  return parseTyped(text, 0, draftRiskAccountBalance);
}

export function parseDraftRiskRiskPct(text: string): number | undefined {
  return parseTyped(text, DRAFT_RISK_RISK_PCT_DECIMALS, draftRiskRiskPct);
}

/**
 * Change the manual fill's balance and / or risk %, writing the loss amount
 * they make in the same update — the loss amount is what orders read, so it
 * must never lag the two numbers shown beside it. Returns false (and
 * stores nothing) when the pair comes to less than a cent
 */
export function updateManualLoss(patch: {
  accountBalance?: number;
  riskPct?: number;
}): boolean {
  const cur = lossFillOf(useTradePrefsStore.getState().doc);
  const accountBalance = patch.accountBalance ?? cur.accountBalance;
  const riskPct = patch.riskPct ?? cur.riskPct;
  const lossAmount = lossAmountFromBalance(accountBalance, riskPct);
  if (lossAmount === undefined) return false;
  updateDraftRisk({ accountBalance, riskPct, lossAmount });
  return true;
}

/**
 * Switch the fill. Going to `manual` recomputes the loss amount from the
 * balance and risk % (stored, or Vela's 10000 × 1% defaults) — the row then
 * shows "balance × risk % = loss amount" and that has to hold. Going to
 * `actual` keeps the loss amount as it is: it's the number the user now
 * types directly. Balance and risk % stay stored either way, so switching
 * back and forth never loses them
 */
export function setLossFill(fill: DraftRiskLossFill): void {
  if (fill === 'actual') {
    updateDraftRisk({ lossFill: fill });
    return;
  }
  const cur = lossFillOf(useTradePrefsStore.getState().doc);
  const lossAmount = lossAmountFromBalance(cur.accountBalance, cur.riskPct);
  updateDraftRisk({
    lossFill: fill,
    // Stored as numbers rather than left to the defaults, so a later change
    // of those defaults can't silently move a loss amount already written
    accountBalance: cur.accountBalance,
    riskPct: cur.riskPct,
    // Under a cent only for a pair that never went through
    // updateManualLoss (written by hand / another client): leave the loss
    // amount alone rather than store 0
    ...(lossAmount !== undefined ? { lossAmount } : {}),
  });
}

/**
 * Change some of the preset's fields; the rest stay as stored (still
 * missing = still following the default). Values equal to the default are
 * stored too: what the user picked by hand shouldn't move if the default
 * changes later
 */
export function updateDraftRisk(patch: DraftRiskPrefs): void {
  updateTradePrefs((doc) => ({
    ...doc,
    draftRisk: { ...doc.draftRisk, ...patch },
  }));
}

// —— State and read/write ——

const useTradePrefsStore = create<{ doc: TradePrefsDoc }>(() => ({
  doc: EMPTY_TRADE_PREFS,
}));

/**
 * The current account's read/write channel, attached by useTradePrefsSync;
 * when not attached only memory changes
 */
let channel: {
  cache: KeyValueStore | null;
  remote: RemoteChartStore | null;
  /** User changed something after the pull started: the pull won't overwrite */
  touched: boolean;
} | null = null;

export function useSlippagePct(): number {
  return useTradePrefsStore((s) => slippagePctOf(s.doc));
}

/** Read on the spot outside render (Vela menu getters); same definition */
export function slippagePctNow(): number {
  return slippagePctOf(useTradePrefsStore.getState().doc);
}

/**
 * How long a chart-placed limit / stop order may stay unfilled. A stable
 * reference: the stored object, or the default constant
 */
export function usePendingOrderTtl(): PendingOrderTtl | null {
  return useTradePrefsStore((s) => pendingOrderTtlOf(s.doc));
}

export function useFillSound(): boolean {
  return useTradePrefsStore((s) => fillSoundOf(s.doc));
}

/** Read on the spot from a mutation callback; same definition */
export function fillSoundNow(): boolean {
  return fillSoundOf(useTradePrefsStore.getState().doc);
}

export function useAlertSound(): boolean {
  return useTradePrefsStore((s) => alertSoundOf(s.doc));
}

/** Read on the spot when an alert fires; same definition */
export function alertSoundNow(): boolean {
  return alertSoundOf(useTradePrefsStore.getState().doc);
}

export function useTpslSound(): boolean {
  return useTradePrefsStore((s) => tpslSoundOf(s.doc));
}

/** Read on the spot when a take-profit / stop-loss event arrives */
export function tpslSoundNow(): boolean {
  return tpslSoundOf(useTradePrefsStore.getState().doc);
}

export function useSoundInSilentMode(): boolean {
  return useTradePrefsStore((s) => soundInSilentModeOf(s.doc));
}

/** Read on the spot when the audio context is made; same definition */
export function soundInSilentModeNow(): boolean {
  return soundInSilentModeOf(useTradePrefsStore.getState().doc);
}

/**
 * The draft-order preset with defaults applied. Selects the stored object
 * (a stable reference until it changes) and resolves outside the selector:
 * a selector returning a fresh object every call re-renders forever
 */
export function useDraftRisk(): ResolvedDraftRisk {
  const stored = useTradePrefsStore((s) => s.doc.draftRisk);
  return useMemo(() => draftRiskOf({ draftRisk: stored }), [stored]);
}

/** Read on the spot outside render (chart pointer handlers); same definition */
export function draftRiskNow(): ResolvedDraftRisk {
  return draftRiskOf(useTradePrefsStore.getState().doc);
}

/** The loss amount's fill (#2075); same stable-reference rule as useDraftRisk */
export function useLossFill(): ResolvedLossFill {
  const stored = useTradePrefsStore((s) => s.doc.draftRisk);
  return useMemo(() => lossFillOf({ draftRisk: stored }), [stored]);
}

/** Read on the spot (e.g. when a position tool is drawn, #2076) */
export function lossFillNow(): ResolvedLossFill {
  return lossFillOf(useTradePrefsStore.getState().doc);
}

/**
 * Change a preference: takes effect locally at once, written to the cache
 * and the server at the same time (no debounce: the field commits on blur /
 * Enter, not per keystroke)
 */
export function updateTradePrefs(
  next: (doc: TradePrefsDoc) => TradePrefsDoc,
): void {
  const doc = next(useTradePrefsStore.getState().doc);
  useTradePrefsStore.setState({ doc });
  if (!channel) return;
  channel.touched = true;
  writeCache(channel.cache, doc);
  channel.remote?.write(TRADE_PREFS_KEY, doc);
  channel.remote?.flush();
}

function readCache(cache: KeyValueStore | null): TradePrefsDoc {
  try {
    const raw = cache?.getItem(TRADE_PREFS_KEY);
    return raw == null ? EMPTY_TRADE_PREFS : resolveTradePrefs(JSON.parse(raw));
  } catch {
    return EMPTY_TRADE_PREFS;
  }
}

function writeCache(cache: KeyValueStore | null, doc: TradePrefsDoc): void {
  try {
    cache?.setItem(TRADE_PREFS_KEY, JSON.stringify(doc));
  } catch {
    // Storage disabled: defaults until the server's copy is pulled
  }
}

/**
 * Pull the server's copy (pure logic, tested directly); the same rules as
 * pullConfirmPrefs. Returns the document to apply; `undefined` = leave as is
 */
export async function pullTradePrefs(
  remote: RemoteChartStore,
  local: TradePrefsDoc,
  stillWanted: () => boolean,
): Promise<TradePrefsDoc | undefined> {
  if (remote.pending(TRADE_PREFS_KEY)) {
    remote.write(TRADE_PREFS_KEY, local);
    remote.flush();
    return undefined;
  }
  let got: Map<string, unknown>;
  try {
    got = await remote.read([TRADE_PREFS_KEY]);
  } catch {
    return undefined;
  }
  if (!stillWanted() || remote.pending(TRADE_PREFS_KEY)) return undefined;
  if (got.has(TRADE_PREFS_KEY)) {
    return resolveTradePrefs(got.get(TRADE_PREFS_KEY));
  }
  if (Object.keys(local).length > 0) {
    remote.write(TRADE_PREFS_KEY, local);
    remote.flush();
  }
  return undefined;
}

/**
 * Mounted once at the App root, beside useConfirmPrefsSync: switching
 * accounts switches the document (local cache first, then the server's)
 */
export function useTradePrefsSync(): void {
  const { ready, authenticated, did } = useAuth();
  const scope = did ?? 'local';
  const online = ready && authenticated;
  useEffect(() => {
    const raw = browserStore();
    const cache = raw ? scopedStore(raw, scope) : null;
    const remote = online ? sharedRemoteChartStore(scope, cache) : null;
    const mine = { cache, remote, touched: false };
    channel = mine;
    const local = readCache(cache);
    useTradePrefsStore.setState({ doc: local });
    if (remote) {
      void pullTradePrefs(
        remote,
        local,
        () => channel === mine && !mine.touched,
      ).then((doc) => {
        if (!doc || channel !== mine || mine.touched) return;
        writeCache(cache, doc);
        useTradePrefsStore.setState({ doc });
      });
    }
    return () => {
      if (channel === mine) channel = null;
    };
  }, [scope, online]);
}
