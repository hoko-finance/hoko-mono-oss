/**
 * Decide where a bind/rebind lands (**pure function, no DB, no network**;
 * exported for unit tests).
 *
 * Why it's extracted: this decision table now has eight branches; any branch
 * being wrong produces no compile error and isn't immediately visible on any
 * page — what's wrong is which row data lands on, and that row is the
 * ownership domain of all local records. With decision separated from
 * execution, each branch can be pinned in tests.
 *
 * The core concept is **cutover (account switch)**: when this key set belongs
 * to a **different** exchange account, never reuse the old row in place. The
 * account row id is the ownership domain of all orders / fills /
 * option_settlements / perp_* data; reusing it mixes two accounts' data into
 * one domain:
 * - when dedupe keys (fills' (account, symbol, fill_id), option_settlements'
 *   (account, record_id)) collide across accounts, onConflictDoNothing
 *   silently drops real records as duplicates — OKX's billId increments per
 *   account, and the two sequences are unrelated;
 * - reconciliation would use the **new account's credentials** to judge the
 *   old account's in-flight rows (order not found → canceled), when that
 *   order may have filled.
 *
 * With "old row retires to unbound, new account gets a new row", the old
 * account's history stays in the DB, still correctly owned by the old row
 * (order/fill/settlement reads filter by userId, not account, so the panel
 * still shows them).
 */

/** The decision needs only these three fields of the existing row */
export interface RebindExisting {
  status: 'active' | 'invalid' | 'unbound';
  /**
   * Exchange-side account identifier; legacy rows may never have recorded it
   * (null)
   */
  exchangeAccountRef: string | null;
  simulated: boolean;
}

export type RebindPlan =
  /** Reject outright; the error code is returned to the frontend as is */
  | { reject: 'live_to_sim_forbidden' | 'clear_confirm_required' }
  /** No existing row: insert a new one */
  | { action: 'bind' }
  /**
   * Reuse the existing row in place; when clearReason is non-null, first clear
   * the local data attached to it
   */
  | { action: 'reuse'; clearReason: 'sim->live' | 'rebind-after-unbind' | null }
  /**
   * Account switch: don't reuse the existing row.
   * - displaces='active': the existing row is still in use — first grab one
   *   last reconciliation (credentials still present, last chance), then set
   *   it unbound, delete mirror snapshots, close out leftover in-flight rows;
   *   and in-flight data must be inventoried first, rejecting the rebind while
   *   the old account still has resting orders/positions.
   * - displaces='parked': the existing row was already unbound — this action
   *   doesn't displace it, no reconciliation needed (no credentials), and its
   *   data shouldn't be touched in passing.
   */
  | { action: 'cutover'; displaces: 'active' | 'parked' };

/**
 * "Is it the same exchange account": same only when both sides' account ids
 * are available **and equal**.
 *
 * Either missing (exchange returns no account id / legacy row never recorded
 * one) is always judged **different**. The direction is deliberate: reusing
 * in place is silent and irreversible contamination, while a new row is just
 * one extra row with history intact, and this binding records the account id
 * so it's recognized normally next time.
 */
export function isSameExchangeAccount(
  existing: RebindExisting | undefined,
  checkAccountId: string | undefined,
): boolean {
  return !!checkAccountId && existing?.exchangeAccountRef === checkAccountId;
}

export function planRebind(input: {
  existing?: RebindExisting;
  /**
   * Exchange account identifier from this detection (undefined if
   * unavailable)
   */
  checkAccountId?: string;
  /** The environment this request binds */
  simulated: boolean;
  /**
   * The user confirmed "清空模拟盘数据" (Clear demo trading data)
   */
  confirmClear: boolean;
  /**
   * One exchange may bind multiple accounts (`MULTI_ACCOUNTS_PER_EXCHANGE`,
   * #831). When on:
   * - **same account** (same uid, same environment) = overwrite that row (key
   *   change), same rules as single-key;
   * - **different account** (different uid, or same uid in a different
   *   environment — OKX demo and live can share a uid, but they're two data
   *   domains) = add a row, **no cutover**: the old account stays in use, no
   *   blocking on in-flight data, and no "environment flip" — flipping is
   *   only a problem when "one exchange allows only one row".
   * The caller (findRebindTarget) already looks up the target by (uid,
   * environment) in multi-account mode; judging again here by the same
   * definition keeps the decision table self-contained, not reliant on the
   * caller's query being right.
   */
  multi?: boolean;
}): RebindPlan {
  const { existing, checkAccountId, simulated, confirmClear } = input;
  if (!existing) return { action: 'bind' };

  const envSwitched = existing.simulated !== simulated;
  const sameAccount = isSameExchangeAccount(existing, checkAccountId);

  if (input.multi) {
    if (!sameAccount || envSwitched) return { action: 'bind' };
    return { action: 'reuse', clearReason: null };
  }

  if (existing.status !== 'unbound') {
    // Audit M9: environment switching must cover both directions — without
    // handling the reverse (live account overwritten by a demo key), historic
    // real orders/fills/positions would end up in place under a
    // simulated=true account
    if (envSwitched) {
      // Live → demo: reject outright (no confirmation dialog). Once real fills
      // and positions sit under a simulated=true account there's no correct
      // way left to display them, and this direction is overwhelmingly a
      // mistakenly ticked demo box rather than a real wish to switch to the
      // practice environment. Unbind first if you really need to switch.
      if (!existing.simulated) return { reject: 'live_to_sim_forbidden' };
      // Demo → live: can be discarded, but the user must confirm.
      // This path **deliberately skips cutover** (even if the account id also
      // changed): the confirmation dialog explicitly promised
      // "模拟盘数据将被清空" (Demo trading data will be cleared), and the user
      // confirmed per that sentence; after clearing, not one old row remains
      // in the ownership domain, so neither id collisions nor misjudgment can
      // occur.
      if (!confirmClear) return { reject: 'clear_confirm_required' };
      return { action: 'reuse', clearReason: 'sim->live' };
    }
    if (sameAccount) return { action: 'reuse', clearReason: null };
    return { action: 'cutover', displaces: 'active' };
  }

  // —— Existing row is unbound (rebind after unbind, findRebindTarget's
  // fallback branch) ——
  // Rebinding in a different **environment** after unbind: row id unchanged →
  // the old environment's orders/fills/positions still hang off this account.
  // Unbinding was already an explicit user action, so no second confirmation,
  // but it must be cleared, or live records would end up under a
  // simulated=true account (same hazard as audit M9).
  if (envSwitched)
    return { action: 'reuse', clearReason: 'rebind-after-unbind' };
  // Rebinding the **same** account after unbind: reuse its own row; history
  // and sync cursors continue
  if (sameAccount) return { action: 'reuse', clearReason: null };
  // Binding a **different account** after unbind (same environment): the
  // unbound row would also be reused in place — the second entry point for
  // ownership-domain contamination
  return { action: 'cutover', displaces: 'parked' };
}

/**
 * Input for the count limit: counts only non-unbound rows, excluding the row
 * this binding overwrites / displaces
 */
export interface AccountCounts {
  /** This user's non-unbound row count on this exchange */
  sameExchange: number;
  /** This user's non-unbound row count across all exchanges */
  total: number;
}

/**
 * Whether this binding pushes non-unbound rows past the limit (#831). Checked
 * only when **a row is added**: overwriting an in-use row (reuse active) and
 * single-key cutover (old row steps aside) keep the row count, and always
 * pass — existing users already over the limit (the limit was added later)
 * must not be blocked from changing keys.
 *
 * The per-exchange tier is checked first: it's more specific, and "OKX
 * already has 5 bound" is clearer than "total is full".
 */
export function accountLimitHit(
  counts: AccountCounts,
  limits: { perExchange: number; perUser: number },
  addsRow: boolean,
): { scope: 'exchange' | 'user'; max: number } | undefined {
  if (!addsRow) return undefined;
  if (counts.sameExchange >= limits.perExchange)
    return { scope: 'exchange', max: limits.perExchange };
  if (counts.total >= limits.perUser)
    return { scope: 'user', max: limits.perUser };
  return undefined;
}

/**
 * Whether the row count goes +1 once the plan lands: inserting a new row, or
 * reactivating an unbound row (rebind after unbind / old row recovered by
 * cutover). Overwriting an in-use row and single-key cutover ("old row steps
 * aside, new row fills in") leave it unchanged.
 */
export function planAddsRow(
  plan: Exclude<RebindPlan, { reject: string }>,
  existing: RebindExisting | undefined,
): boolean {
  if (plan.action === 'bind') return true;
  if (plan.action === 'cutover') return plan.displaces === 'parked';
  return existing?.status === 'unbound';
}
