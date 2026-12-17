/**
 * **Mechanized review checks** for the conditional_orders write surface
 * (static source reads, no DB).
 *
 * Human review is bound to miss these two conventions, and missing them has
 * **silent** consequences:
 * 1. Updating a row without revision → the spec the user just amended is
 *    overwritten by engine from its stale in-memory snapshot, with no error;
 *    the user thinks it changed;
 * 2. Checks reading `triggered_order_id` → it's a **single-value column**
 *    overwritten by reactivate, and one leg can place children across
 *    several generations, so checking it is bound to miss the previous
 *    generation's GTC sell still resting on the exchange (cancel misses it,
 *    attach stacks duplicates, protection ratio computed as none — three
 *    places wrong at once).
 *
 * Concurrency behavior on a real DB is covered by pre-deploy smoke tests;
 * this guards "whether code can still be written in that shape".
 */
import { describe, expect, test } from 'bun:test';
import {
  ENGINE_CONDITIONAL_DIR,
  maskNonCode,
  sourceFiles,
} from './helpers/source-scan';

/**
 * engine is scanned as a **directory** (every non-test source under
 * conditional-orders/), not monitor.ts / executor.ts by name: code is being
 * moved out of those two files, and a guard pinned to a path would go
 * vacuously green on whatever moved out (#1475). New sibling files are picked
 * up automatically.
 */
const FILES = [
  ...sourceFiles(ENGINE_CONDITIONAL_DIR).map((f) => f.rel),
  'apps/api/src/lib/conditional-orders.ts',
];

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

/**
 * One write: from `.update(conditionalOrders)` to the `)` closing **its own**
 * `.where(` (balanced parens, comments blanked). The slice used to run up to
 * the next `.update(` — so a bare write's slice could spill into a
 * neighbouring CAS write and be counted as CAS by accident. That is exactly
 * what hid `reapOcoSiblings` on main: its slice reached `applyBreakeven`'s
 * `t.row.revision`, and moving the ratchet out (#1482) exposed it. Each write
 * is now judged on its own text only.
 */
function updateBlocks(rawSrc: string, rel: string): string[] {
  const src = maskNonCode(rawSrc, { keepStrings: true });
  const out: string[] = [];
  const marker = '.update(conditionalOrders)';
  let i = src.indexOf(marker);
  while (i >= 0) {
    const where = src.indexOf('.where(', i);
    const next = src.indexOf(marker, i + marker.length);
    if (where < 0 || (next >= 0 && where > next)) {
      throw new Error(`${rel}: update at ${i} has no .where( of its own`);
    }
    let depth = 0;
    let j = where + '.where'.length;
    for (; j < src.length; j++) {
      if (src[j] === '(') depth++;
      else if (src[j] === ')' && --depth === 0) break;
    }
    if (depth !== 0) throw new Error(`${rel}: unbalanced .where( at ${where}`);
    out.push(src.slice(i, j + 1));
    i = next;
  }
  return out;
}

/** The write is conditioned on the revision it read: a true CAS */
const isCas = (b: string) => /eq\(\s*conditionalOrders\.revision\s*,/.test(b);
/** A write without a read revision must still push revision forward */
const BUMP = /revision:\s*sql`\$\{conditionalOrders\.revision\}\s*\+\s*1`/;

describe('every write to conditional_orders must advance revision', () => {
  for (const f of FILES) {
    test(f, async () => {
      const blocks = updateBlocks(await read(f), f);
      // A file with no writes passes vacuously; the casUpdate assertion below
      // proves the scan itself works
      for (const b of blocks) {
        // CAS writes set `<read revision> + 1`; bare writes must use the SQL
        // increment so a concurrent CAS holder misses instead of overwriting
        if (isCas(b))
          expect(b).toMatch(/revision:\s*[\w.]+\.revision\s*\+\s*1/);
        else expect(b).toMatch(BUMP);
      }
    });
  }

  test('engine state transitions all go through casUpdate (new writes must not bypass it)', () => {
    // Counted across **every** non-test source under conditional-orders/:
    // per file, a write moved into a sibling file would leave this count and
    // the new file would be unpoliced.
    const blocks = sourceFiles(ENGINE_CONDITIONAL_DIR).flatMap((f) =>
      updateBlocks(f.src, f.rel),
    );
    // The scan itself must find the casUpdate primitive, or a broken marker
    // would make the assertions below vacuous
    expect(blocks.some((b) => isCas(b) && b.includes('t.row.revision'))).toBe(
      true,
    );
    // Bare writes (by id / groupId, no in-memory revision to compare) — the
    // real count, each listed so a new one has to be argued for here:
    // - finalize (monitor): by id, status-guarded;
    // - timed_close cancelling the group's untriggered entry (monitor);
    // - reapOcoSiblings (monitor): the group's other live tp/sl legs;
    // - linkEntryGroup (executor): the group's timed_close after an entry
    //   is accepted.
    // Everything else (casUpdate, the breakeven ratchet, the TTL sweeper's
    // leg rearm) is a true CAS on the revision it read.
    const raw = blocks.filter((b) => !isCas(b));
    expect(raw.length).toBeLessThanOrEqual(4);
    for (const b of raw) expect(b).toMatch(BUMP);
  });
});

describe('triggered_order_id must not enter any criterion', () => {
  for (const f of [
    ...FILES,
    'apps/api/src/lib/option-order.ts',
    'packages/tpsl-domain/src/child-orders.ts',
  ]) {
    test(f, async () => {
      const src = await read(f);
      expect(src.length).toBeGreaterThan(0);
      // Allowed in SET values and comments; forbidden in eq()/where
      // conditions and SQL joins
      expect(src).not.toMatch(/eq\(\s*conditionalOrders\.triggeredOrderId/);
      expect(src).not.toMatch(/where[^\n]*triggered_order_id/i);
      expect(src).not.toMatch(/join[^\n]*triggered_order_id/i);
    });
  }
});
