import { describe, expect, test } from 'bun:test';
import { amendErrorBody } from './amend-route-error';

/**
 * Every amend endpoint reports "the amend call timed out, it may already
 * have taken effect" as 502 + `ackUnknown: true`, not as a bare 502.
 *
 * 2026-11-13, Bitget paper trading: `/perps/plan-orders/amend` timed out
 * (withTimeout 10s), answered a bare 502, and the dialog told the user
 * "1 条没改上 … 请稍后重试" — the exchange had already moved the trigger to
 * 96000. The classification itself is pinned in perp-tpsl-amendments.test.ts
 * (amendAckUnknown); the timeout behavior of the position / order TP/SL
 * paths runs against a real DB in tests/perp-tpsl-amendments.test.ts. The
 * plan-order, plain order and option amends have no fake-client harness (a
 * real run needs a real DB, credentials and a live plan order), so — like
 * the other local invariants in perp-plan.test.ts — the wiring is pinned
 * statically here: lose it and nothing errors, the frontend just goes back
 * to saying "not updated".
 */

async function source(file: string): Promise<string> {
  return Bun.file(new URL(file, import.meta.url)).text();
}

function fnBody(src: string, name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  expect(start).toBeGreaterThan(0);
  const next = src.indexOf('\nexport ', start + 10);
  return src.slice(start, next === -1 ? undefined : next);
}

describe('amend functions: the amend call failing → 502 carries ackUnknown', () => {
  test.each([
    ['./perp-plan.ts', 'amendPerpPlanOrder'],
    ['./perp-order.ts', 'amendPerpOrder'],
    ['./perp-order-tpsl.ts', 'amendPerpOrderTpsl'],
    ['./option-order.ts', 'amendOptionOrder'],
  ])(
    '%s %s spreads amendAckUnknown into its upstream 502',
    async (file, name) => {
      const fn = fnBody(await source(file), name);
      expect(fn).toMatch(
        /fail\(502, upstreamMsg\((e|err)\)\), \.\.\.amendAckUnknown\(\1\)/,
      );
    },
  );

  /**
   * These two have reads inside the same outer try as the amend call; a
   * timeout there sent nothing. So the flag is set in the inner catch that
   * wraps only the amend call, not in the outer one.
   */
  test.each([
    ['./perp-plan.ts', 'amendPerpPlanOrderTpsl'],
    ['./perp-position-tpsl.ts', 'amendPerpPositionTpsl'],
  ])(
    '%s %s answers ackUnknown from the inner catch around the amend call only',
    async (file, name) => {
      const fn = fnBody(await source(file), name);
      expect(fn).toMatch(
        /const outcome = amendFailureOutcome\(e\);\s*if \(outcome\) \{[\s\S]{0,400}?ackUnknown: true/,
      );
      // The outer catch must stay a bare 502 (pre-send read timeouts)
      expect(fn).not.toMatch(/amendAckUnknown\(/);
    },
  );
});

describe('amend routes pass ackUnknown through and declare it', () => {
  test.each([
    ['../routes/perps.ts', 'amendRoute'],
    ['../routes/perps.ts', 'orderTpslRoute'],
    ['../routes/perps.ts', 'planAmendRoute'],
    ['../routes/perps.ts', 'planTpslAmendRoute'],
    ['../routes/perps.ts', 'positionTpslAmendRoute'],
    ['../routes/options.ts', 'amendOrderRoute'],
  ])('%s %s', async (file, route) => {
    const src = await source(file);
    const defStart = src.indexOf(`const ${route} = createRoute(`);
    expect(defStart).toBeGreaterThan(0);
    const def = src.slice(defStart, src.indexOf('\n});', defStart));
    expect(def).toContain('502: amendUpstreamErrorResponse');

    const head = `.openapi(${route}, async`;
    const hStart = src.indexOf(head);
    expect(hStart).toBeGreaterThan(0);
    const handler = src.slice(hStart, src.indexOf('.openapi(', hStart + 10));
    // One shared body builder (amend-route-error.ts), not a hand-written
    // spread per endpoint: the endpoint that forgets the spread silently
    // goes back to a bare 502
    expect(handler).toMatch(/c\.json\(amendErrorBody\(\w+\), \w+\.status\)/);
  });

  test('amendErrorBody carries the flag only when set, never as false', () => {
    expect(amendErrorBody({ error: 'x', ackUnknown: true })).toEqual({
      error: 'x',
      ackUnknown: true,
    });
    const bare = amendErrorBody({ error: 'x' });
    expect(bare).toEqual({ error: 'x' });
    expect('ackUnknown' in bare).toBe(false);
  });
});

/**
 * amendOptionOrder's outer catch flags whatever escapes its try as outcome
 * unknown, on the premise that the reads before the amend call swallow their
 * own errors. amendRefValues' fallback read of the local row (after the live
 * read failed) didn't: a database error there — before anything was sent —
 * came back as "the amend may have taken effect, check it".
 */
test('amendRefValues: the fallback local-row read cannot throw into the amend catch', async () => {
  const src = await source('./option-order.ts');
  const start = src.indexOf('async function amendRefValues(');
  expect(start).toBeGreaterThan(0);
  const fn = src.slice(start, src.indexOf('\nexport ', start));
  const catchBlock = fn.slice(fn.indexOf('} catch (e) {'));
  expect(catchBlock).toMatch(/await localRow\(\)\.catch\(/);
  expect(catchBlock).not.toMatch(/await localRow\(\);/);
});
