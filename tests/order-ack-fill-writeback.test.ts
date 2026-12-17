/**
 * "The filled quantity in the placement ack must be stored" — structural
 * assertions that **read the real source** (no DB connection).
 *
 * ── This rule was paid for with production data ──────────────────────────
 * The option placement write originally only wrote `status: placed.status`,
 * not the filled quantity carried by the ack. Harmless for OKX (the ack is
 * always `open`/0, fills are written back by the 60s reconcile), **an
 * incident for Deribit**: the ack of `private/buy|sell` is itself a complete
 * order state, and a limit order crossing the book returns
 * `order_state=filled` + `filled_amount` on the spot. So the row stayed
 * forever at
 *
 *     status='filled' but filled_quantity=0   ← contradiction: fully filled
 *                                                with zero fills
 *
 * while `reconcileOrders` only picks up rows in **in-flight states**, so
 * nobody ever corrects a terminal row. The consequences cascade (two such
 * Deribit orders were found in the local DB):
 *   · `isProtectable` judges it "nothing to protect" → TP/SL can never be
 *     attached to this order;
 *   · coverage misses it entirely → the contract gets labeled
 *     "非本平台建立的仓位" (position not opened on this platform), and
 *     position-level attach hits 422 `position_lots_ambiguous` (the user
 *     sees an incomprehensible "仓位对不上" (position mismatch));
 *   · orders placed with a template are worse: the legs get created, but
 *     monitor activation requires `filled > 0`, so protection **never
 *     activates**, with logs looking perfectly normal;
 *   · close child orders placed by engine are hit too → `closedSoFarForLegs`
 *     can't count this close, the protection ratio shows as not closed, and
 *     retry logic closes again.
 *
 * ── Why source assertions ────────────────────────────────────────────────
 * All three sites sit mid-way through "exchange IO + long orchestration",
 * and a behavior test would have to stand up the whole placement chain;
 * yet the defect's shape is extremely fixed: **writes `exchangeOrderId:
 * placed.orderId` but not the filled quantity**. Mechanizing that shape
 * blocks the next careless omission better than three heavy integration
 * tests.
 *
 * ── Scope ────────────────────────────────────────────────────────────────
 * Option paths + the perp placement path.
 *
 * Perps were originally excluded, on the grounds that "OKX/Bitget placement
 * acks are always `open`/0, so there's no filled quantity to write" — **the
 * premise holds, the conclusion doesn't** (audit 2026-09-03). Market opens
 * match synchronously: the position already exists at acceptance; no filled
 * quantity in the ack only means **you have to look it up once** (market
 * close has long done so, `confirmPerpIocOutcome`), not that the row can sit
 * at `filled_quantity='0'`. Sitting at 0 has exactly the same consequence as
 * the Deribit case: engine's `checkActivation` reads this number, so
 * staged/trailing protection legs stay stuck in pending until the 60s
 * reconcile or a probe picks it up — protection is **not in effect** for
 * that period after opening.
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_CONDITIONAL_DIR,
  fileContaining,
  sourceFiles,
} from './helpers/source-scan';

/**
 * Each entry is a **group** of files that together must contain at least one
 * ack writeback. engine's conditional orders are one group = every non-test
 * source under conditional-orders/ (#1475), not executor.ts by name: the
 * entry path is being moved into a sibling file, and a per-path read would
 * then find no writeback (red for a layout reason) while the moved code went
 * unchecked.
 */
const FILES: Array<[string, string[]]> = [
  ['apps/api/src/lib/option-order.ts', ['apps/api/src/lib/option-order.ts']],
  ['apps/api/src/lib/perp-order.ts', ['apps/api/src/lib/perp-order.ts']],
  [
    `${ENGINE_CONDITIONAL_DIR}/**`,
    sourceFiles(ENGINE_CONDITIONAL_DIR).map((f) => f.rel),
  ],
];

async function read(rel: string): Promise<string> {
  return Bun.file(fileURLToPath(new URL(`../${rel}`, import.meta.url))).text();
}

/**
 * Slice the whole object literal from `.set({` by balancing braces
 * (including nesting and spreads)
 */
function setBlockAt(source: string, setIdx: number): string {
  const open = source.indexOf('{', setIdx);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error('unbalanced .set({ ... }) block');
}

/**
 * `.set({...})` blocks writing back the placement ack = those containing
 * `exchangeOrderId: placed.orderId`
 */
function ackWritebackBlocks(source: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  for (;;) {
    const idx = source.indexOf('.set(', from);
    if (idx === -1) return blocks;
    from = idx + 5;
    const block = setBlockAt(source, idx);
    if (block.includes('exchangeOrderId: placed.orderId')) blocks.push(block);
  }
}

/**
 * "The ack is immediately followed by a terminal lookup + writeback" — the
 * deliberate **two-write** shape of the two perp paths (market open / market
 * close): first store exchangeOrderId (the only recovery clue after a
 * crash), then spend a round trip looking up the terminal state. So the
 * check isn't "this block has filledQuantity" but "this row's filled
 * quantity is written here or right after" — both shapes comply; **leaving
 * it at 0** is the defect.
 */
function settledRightAfter(source: string, block: string): boolean {
  const after = source.slice(
    source.indexOf(block) + block.length,
    source.indexOf(block) + block.length + 3_000,
  );
  return (
    /confirm\w*IocOutcome|this\.confirmFinal/.test(after) &&
    /\.set\(\{[\s\S]{0,400}?filledQuantity/.test(after)
  );
}

describe('persisting the order ack: writing status requires handling filled size along with it', () => {
  test.each(FILES)('%s', async (group, rels) => {
    const sources = await Promise.all(rels.map(read));
    const found = sources.flatMap((source, i) =>
      ackWritebackBlocks(source).map((block) => ({
        rel: rels[i] as string,
        source,
        block,
      })),
    );
    // The assertion itself isn't a no-op: the group really has places that
    // write back the ack
    expect(
      found.length,
      `${group} 里没找到回写下单回执的 .set({...})`,
    ).toBeGreaterThan(0);
    for (const { rel, source, block } of found) {
      expect(
        block.includes('filledQuantity') || settledRightAfter(source, block),
        `${rel} 有一处把交易所回执写进 orders 却不写成交量，之后也没有终态回查：\n${block}\n\n` +
          'Deribit 的下单回执可能已是终态（filled + filled_amount），只写 status ' +
          '会让该行永远停在「filled 但成交量 0」；OKX/Bitget 的市价单回执恒 open/0，' +
          '不回查同样停在 0。两种都让终态行不再被对账回捞——这单从此挂不上止盈' +
          '止损、保护腿也永远激活不了。',
      ).toBe(true);
    }
  });
});

/**
 * The fallback repair for existing rows must still be there: fixing the
 * write side can't rescue rows already stored (`reconcileOrders` only picks
 * up in-flight states). Deleting it causes no compile error.
 */
describe('fallback repair of self-contradictory rows', () => {
  test('the option sync path has the filled-with-zero recovery', async () => {
    const src = await read('apps/api/src/lib/option-activity.ts');
    expect(src).toContain('repairFilledWithZeroQty');
    const start = src.indexOf('async function repairFilledWithZeroQty(');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    // Criterion: status='filled' with zero filled quantity (numeric
    // comparison, never compare against the string '0')
    expect(body).toContain("eq(orders.status, 'filled')");
    expect(body).toMatch(/filledQuantity\}::numeric`?,\s*0\)/);
    // Only correct rows whose lookup really returned fills; never guess from
    // quantity
    expect(body).toContain('Number(final.filledQuantity) > 0');
  });

  test('engine activation lookup includes filled-with-zero (the last line of defense while api is down)', async () => {
    // Whichever file under conditional-orders/ holds the probe (#1475)
    const { src } = fileContaining(
      ENGINE_CONDITIONAL_DIR,
      'const lastProbe = this.activationProbes.get',
    );
    const start = src.indexOf('const lastProbe = this.activationProbes.get');
    expect(start).toBeGreaterThan(-1);
    // The lookup's admission condition is in the if before this section
    const gate = src.slice(Math.max(0, start - 900), start);
    expect(
      gate.includes("src.status === 'filled'"),
      'monitor 的成交量回查只认在途状态，则「filled 但成交量 0」的源单永远不会' +
        '被回查，它的保护腿永远卡在 pending',
    ).toBe(true);
  });
});

/**
 * Terminal lookup for perp market opens (audit 2026-09-03). The structural
 * assertion above only guarantees "filledQuantity appears in the writeback
 * block", not that the value **was looked up** — the ack's own value is
 * always 0, and copying it does nothing. This pins that the lookup itself
 * is still there.
 */
describe('perp open: accepted ≠ filled; orders matched to completion instantly must be looked up', () => {
  test('eligibility covers market and IOC/FOK, and only trusts the filled size looked up', async () => {
    const src = await read('apps/api/src/lib/perp-order.ts');
    /*
     * The check doesn't pin the literal of the `if (...)` line: it used to be
     * `req.type === 'market'`, and when it was widened to "market ∪ ioc/fok"
     * on 2026-09-18 the whole guard went red once — for a reason unrelated to
     * what it guards. It pins **the definition of the admission variable**
     * instead; missing any of the three shapes turns it red.
     */
    const idx = src.indexOf('const settlesImmediately =');
    expect(
      idx,
      '永续开仓不再做终态回查：回执恒 open/0，保护腿只能靠 60s 对账或 engine ' +
        '探针激活，开仓后那段窗口是裸奔的',
    ).toBeGreaterThan(-1);
    const gate = src.slice(idx, idx + 260);
    expect(gate).toContain("req.type === 'market'");
    /*
     * IOC / FOK, like market, "finish matching at the moment of acceptance".
     * Missing them means: an IOC that couldn't take the opposite price is
     * long canceled/0 on the exchange while staying open locally until the
     * next reconcile round (~20–30s) corrects it — whereas the user chose
     * IOC precisely to know immediately.
     */
    expect(gate).toContain("req.timeInForce === 'ioc'");
    expect(gate).toContain("req.timeInForce === 'fok'");

    const block = src.slice(idx, idx + 1600);
    expect(block).toContain('confirmPerpIocOutcome');
    // Filled quantity only from what was actually looked up; never guess from
    // order quantity
    expect(block).toContain('Number(final.filledQuantity) > 0');
    /*
     * Zero fills must settle too — but only when **terminal**. The original
     * check was "write only if filled > 0", which missed exactly the most
     * common IOC/FOK case (canceled after zero fills). And writing a
     * non-terminal state (partiallyFilled after retries ran out) as terminal
     * would shut out later fills.
     */
    expect(block).toContain('isTerminalOrderStatus(final.status)');
  });
});
