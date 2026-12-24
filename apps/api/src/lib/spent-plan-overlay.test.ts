import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hideSpentPlans,
  resetSpentPlanOverlay,
  SPENT_PLAN_HIDE_MS,
  spentPlanHidden,
} from './spent-plan-overlay';

afterEach(() => resetSpentPlanOverlay());

describe('spent plan overlay', () => {
  test('hidden per account, until it expires', () => {
    hideSpentPlans('acc-1', ['p1', 'p2'], 1_000);
    expect(spentPlanHidden('acc-1', 'p1', 1_000)).toBe(true);
    expect(spentPlanHidden('acc-1', 'p3', 1_000)).toBe(false);
    expect(spentPlanHidden('acc-2', 'p1', 1_000)).toBe(false);
    expect(spentPlanHidden('acc-1', 'p2', 1_000 + SPENT_PLAN_HIDE_MS - 1)).toBe(
      true,
    );
    expect(spentPlanHidden('acc-1', 'p2', 1_000 + SPENT_PLAN_HIDE_MS)).toBe(
      false,
    );
  });

  test('a later round adds to the set and renews what it sees again', () => {
    hideSpentPlans('acc-1', ['p1'], 0);
    hideSpentPlans('acc-1', ['p1', 'p2'], 50_000);
    expect(
      spentPlanHidden('acc-1', 'p1', 50_000 + SPENT_PLAN_HIDE_MS - 1),
    ).toBe(true);
    expect(spentPlanHidden('acc-1', 'p2', 50_001)).toBe(true);
  });

  test('an empty round hides nothing', () => {
    hideSpentPlans('acc-1', [], 0);
    expect(spentPlanHidden('acc-1', 'p1', 0)).toBe(false);
  });
});

/**
 * Where the sync round feeds it (perp-activity.ts): the spent set is read
 * right after the first position snapshot, before order reconciliation, and
 * only hidden under the same `plan` watermark guard as the rebuild; the
 * mirror itself is still rebuilt only at the end (claiming reads the spent
 * set, see spent-plan-overlay.ts)
 */
test('perp-activity: spent plans hidden early, guarded, mirror untouched until the rebuild', () => {
  const src = readFileSync(join(import.meta.dir, 'perp-activity.ts'), 'utf8');
  const body = src.slice(src.indexOf("clock.lap('snapshot');"));
  const spent = body.indexOf('await spentPlanOrderIdsFor(');
  const guard = body.indexOf(
    "!patchedSince('plan', account.id, snapshotReadAt)",
  );
  const hide = body.indexOf('hideSpentPlans(account.id, spentPlanOrderIds)');
  const reconcile = body.indexOf('await reconcileOrders(');
  const claim = body.indexOf('await claimExchangeOrders(');
  const rebuild = body.indexOf('.delete(perpPlanOrders)');
  expect(spent).toBeGreaterThan(0);
  expect(guard).toBeGreaterThan(spent);
  expect(hide).toBeGreaterThan(guard);
  expect(reconcile).toBeGreaterThan(hide);
  expect(claim).toBeGreaterThan(reconcile);
  expect(rebuild).toBeGreaterThan(claim);
  // No early delete of mirror rows between the spent read and claiming
  expect(body.slice(spent, claim)).not.toContain('perpPlanOrders)');
});
