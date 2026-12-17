/**
 * Locks down "whether a successful write should kick off a round of
 * reconciliation with the exchange" (syncMarketsFor in
 * apps/web/src/lib/post-mutation-sync.ts).
 *
 * This check breaks **silently**: miss a mutationKey and that action still
 * succeeds and still shows its ack, but the open orders / positions table only
 * converges after the read endpoint's staleness threshold (20s) plus the
 * panel's 10s poll — the user sees "canceled and nothing happened", and the
 * logs show nothing. Conversely, counting actions that never touch the
 * exchange, like template create/update/delete, just burns the sync
 * endpoint's 30/minute quota (which real trading actions still need).
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-margin).
 */
import { describe, expect, test } from 'bun:test';
import { syncMarketsFor } from '../apps/web/src/lib/post-mutation-sync';

describe('dispatch by category', () => {
  test('every perp write → pushes perp only', () => {
    for (const key of [
      'perp_order',
      'perp_order_cancel',
      'perp_order_amend',
      'perp_order_chase',
      'perp_order_chase_stop',
      'perp_order_tpsl_amend',
      'perp_position_close',
      'perp_position_reverse',
      'perp_plan_order',
      'perp_plan_order_cancel',
      'perp_plan_order_cancel_group',
      'perp_plan_order_amend',
      'perp_plan_order_amend_group',
      'perp_plan_order_tpsl_amend',
      'perp_position_tpsl',
      'perp_position_tpsl_amend',
      'perp_position_tpsl_cancel',
      'perp_position_tpsl_cancel_all',
      'perp_trail_order',
      'perp_margin',
      'perp_leverage',
      'perp_account_mode',
    ]) {
      expect([key, syncMarketsFor([key])]).toEqual([key, ['perp']]);
    }
  });

  test('every option write (including the post-order TP/SL loop) → pushes option only', () => {
    for (const key of [
      'option_novice_order',
      'option_pro_order',
      'option_order_cancel',
      'option_order_amend',
      'option_position_close',
      // The option protection set editor (#1492); the per-order attach /
      // cancel / rebind / position-attach keys went with stage 7
      'tpsl_position_protection',
    ]) {
      expect([key, syncMarketsFor([key])]).toEqual([key, ['option']]);
    }
  });

  /**
   * The position management page's cross-product table: the endpoint takes
   * only a conditional order id, and the frontend can't tell whether it's a
   * perp or option leg. Kicking the wrong side (one extra, already deduped
   * reconciliation) is far cheaper than missing a side (the row lingering for
   * half a minute).
   */
  test('platform-side conditional order cancel → pushes both categories', () => {
    expect(syncMarketsFor(['activity_trigger_cancel'])).toEqual([
      'perp',
      'option',
    ]);
    expect(syncMarketsFor(['activity_trigger_cancel_group'])).toEqual([
      'perp',
      'option',
    ]);
  });

  /**
   * `useAmendConditional` is shared by both product lines: option active legs
   * and the platform-monitored leg in perps' "当前仓位 → 已挂保护" (positions →
   * attached protection) both use it. Its name has the `tpsl_` prefix (it's
   * written in the same file as the option loop), but it **must not** follow
   * `tpsl_*` and kick only options — then after amending a perp platform leg,
   * `perp-positions` isn't invalidated, and the position row and list still
   * show the old trigger price.
   */
  test('amending managed legs (perp platform legs use this hook too) → pushes both categories', () => {
    expect(syncMarketsFor(['tpsl_amend'])).toEqual(['perp', 'option']);
  });
});

describe('writes that do not touch the exchange push nothing', () => {
  test('TP/SL template create/update/delete and set default: they change our own strategy library', () => {
    for (const key of [
      'tpsl_template_create',
      'tpsl_template_update',
      'tpsl_template_delete',
      'tpsl_template_default',
    ]) {
      expect([key, syncMarketsFor([key])]).toEqual([key, []]);
    }
  });

  test('template propagation: nothing has happened on the exchange side yet at acceptance (execution is an async run)', () => {
    expect(syncMarketsFor(['tpsl_propagate'])).toEqual([]);
    expect(syncMarketsFor(['tpsl_propagate_retry'])).toEqual([]);
    expect(syncMarketsFor(['tpsl_propagate_abandon'])).toEqual([]);
  });

  test('unbinding an account: the account is gone, so there is nothing to reconcile', () => {
    expect(syncMarketsFor(['exchange_unbind'])).toEqual([]);
  });
});

describe('no push without a mutationKey', () => {
  /**
   * The panel's two "同步" (Sync) buttons are a sync themselves, and
   * **deliberately declare no mutationKey** (they're not in the funnel either).
   * Assigning a product line to a key-less mutation would sync again right
   * after syncing.
   */
  test('undefined / empty array / non-string first segment are all empty', () => {
    expect(syncMarketsFor(undefined)).toEqual([]);
    expect(syncMarketsFor([])).toEqual([]);
    expect(syncMarketsFor([{ scope: 'perp' }])).toEqual([]);
    expect(syncMarketsFor('perp_order')).toEqual([]);
  });

  test('unrecognized prefixes push nothing (a new category must be registered explicitly in the check)', () => {
    expect(syncMarketsFor(['copy_trading_follow'])).toEqual([]);
  });
});
