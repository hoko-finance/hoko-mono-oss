import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  dirSource,
  ENGINE_CONDITIONAL_DIR,
  sourceFiles,
} from './helpers/source-scan';

/**
 * #428: whoever writes `orders.filled_quantity` must send the fill
 * notification.
 *
 * notifyOrderFill's criterion is "filled quantity is larger than the local
 * row", and it used to hang only off api's reconcile path, which scans only
 * in-flight rows — once place/close/cancel settlement or engine's
 * chase/probe/cancel read-back writes the terminal state and filled quantity
 * into the DB first, that fill **never** gets a notification (that's how a
 * successful market close came to send no notification).
 *
 * The check slices by function/method: if a slice directly writes filled
 * quantity like "update(orders) … filledQuantity:", the same slice must
 * call a fill-notification entry. The reconcile path (*-activity.ts) itself
 * calls notifyOrderFill and isn't policed here.
 */
const NOTIFIERS =
  /\b(notifyInlineFill|settleOrdersWithFillNotify|notifyEngineOrderFill|notifyOrderFill)\(/;

/**
 * engine's conditional orders are scanned as a **directory** (every non-test
 * source under conditional-orders/), not executor.ts by name (#1475): a write
 * site moved into a sibling file must still be policed, not silently drop out
 * of the scan.
 */
const FILES = [
  '../apps/api/src/lib/perp-order.ts',
  '../apps/api/src/lib/option-order.ts',
  '../apps/api/src/lib/tpsl-amend.ts',
  ...sourceFiles(ENGINE_CONDITIONAL_DIR).map((f) => `../${f.rel}`),
  '../apps/engine/src/order-chasing/chaser.ts',
];

/**
 * Write sites that deliberately don't notify in the writing slice and hand
 * off to the caller. Each must state who it hands off to, with a separate
 * assertion below that the handoff is still there — otherwise the exemption
 * table becomes a "just add a line" back door.
 */
const RELAYED: Record<string, string> = {
  // Close legs: the found fills go into ExecOutcome via reconciledFill and
  // are announced by the "已执行" (executed) notification (sending a separate
  // "已成交" (filled) would say the same fill twice); entry legs via the
  // callers' notifyEngineOrderFill
  reconcile: 'reconciledFill / notifyEngineOrderFill in callers',
};

/**
 * Both top-level functions and class methods indented two spaces count as a
 * slice (engine's write sites are in class methods)
 */
function segments(src: string): Array<{ name: string; body: string }> {
  const re =
    /^(?:(?:export )?async function (\w+)| {2}(?:private |protected |public )?(?:static )?async (\w+)\()/gm;
  const starts = [...src.matchAll(re)].map((m) => ({
    name: m[1] ?? m[2] ?? '?',
    at: m.index ?? 0,
  }));
  return starts.map((s, i) => ({
    name: s.name,
    body: src.slice(s.at, starts[i + 1]?.at ?? src.length),
  }));
}

function writesFilledQty(body: string): boolean {
  // A filledQuantity: key appears after update(orders) and before the next
  // .where(
  const re = /\.update\(orders\)[\s\S]*?\.where\(/g;
  return [...body.matchAll(re)].some((m) => /\bfilledQuantity:/.test(m[0]));
}

describe('wherever filled size is written, a fill notification must be sent (#428)', () => {
  for (const file of FILES) {
    test(file, () => {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      const all = segments(src);
      // If slicing itself breaks (the regex recognizes no functions), the
      // assertions below would be always green.
      // A file with no async code at all (pure sync modules such as
      // close-pricing.ts / market-profile.ts, #1490) has no segment to
      // slice: it then must not write orders anywhere, which is stronger
      // than slicing — and a file that does contain `async` still has to
      // yield segments, so a broken regex stays red
      if (all.length === 0) {
        expect(/\basync\b/.test(src)).toBe(false);
        expect(src).not.toContain('.update(orders)');
        return;
      }
      expect(all.length).toBeGreaterThan(0);
      const offenders = all
        .filter((f) => writesFilledQty(f.body))
        .filter((f) => !NOTIFIERS.test(f.body))
        .filter((f) => !(f.name in RELAYED))
        .map((f) => f.name);
      expect(offenders).toEqual([]);
    });
  }

  test('the reconcile handoff still holds: close callers bring back fills, entry callers send separately', () => {
    // Counted anywhere under conditional-orders/ (#1475)
    const src = dirSource(ENGINE_CONDITIONAL_DIR);
    // All three close call sites settle via closeFromReconciled: idempotent
    // recovery of this generation's child (recoverAttempt, one copy shared by
    // options and perps, #530) + the DUPLICATE_CLIENT_ORDER_ID branch of each
    // of the two placement paths. It spreads the found fills into the result
    // (GTC), or settles by the fully-filled check / sends a partial fill
    // (IOC, #430)
    expect(src.match(/this\.closeFromReconciled\(/g)?.length).toBe(3);
    expect(src).toContain('...reconciledFill(reconciled)');
    // The two entry call sites send the fill notification on recovery; plus
    // in recoverAttempt, a generation carried across triggers doesn't settle
    // success after recovery (#547 item 5) — that fill no longer goes through
    // settle's "已执行" (executed) notification and must broadcast itself
    expect(
      src.match(
        /notifyEngineOrderFill\([^)]*fillProgressOf\(reconciled\.found\)/g,
      )?.length,
    ).toBe(3);
  });

  test('the check itself recognizes functions and methods that write filled size directly (guards against false green)', () => {
    const sample = `async function a() {
  await db.update(orders).set({ filledQuantity: x }).where(y);
}
async function b() {
  await db.update(orders).set({ status: 'canceled' }).where(y);
}
class K {
  private async c() {
    await db.update(orders).set({ filledQuantity: x }).where(y);
  }
}
`;
    const hits = segments(sample)
      .filter((f) => writesFilledQty(f.body))
      .map((f) => f.name);
    expect(hits).toEqual(['a', 'c']);
  });
});
