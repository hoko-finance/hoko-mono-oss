/**
 * **Mechanized review checks** for race guards (static source reads, no
 * database).
 *
 * These are all conditions where "removing them breaks nothing visibly, and
 * they only surface as monetary consequences in real races" — human review is
 * bound to miss them. Concurrent behavior on a real database is covered by
 * pre-deploy smoke tests; this guards "whether the code can still be written
 * in that shape" — each item maps to a real rework, with the consequences
 * spelled out in the comments; don't treat them as boilerplate.
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import {
  PRE_WRITE_READ_TIMEOUT_MS,
  PUBLIC_REST_TIMEOUT_MS,
} from '@hoko/exchange-adapters';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import {
  API_LIB_DIR,
  dirSource,
  ENGINE_CONDITIONAL_DIR,
  functionBody,
} from './helpers/source-scan';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

const AMEND = 'apps/api/src/lib/tpsl-amend.ts';
const WORKER = 'apps/engine/src/conditional-orders/propagation-worker.ts';
const PROPAGATION = 'packages/tpsl-domain/src/propagation.ts';
const OPTION_ORDER = 'apps/api/src/lib/option-order.ts';

/**
 * The monitor first CASes the leg to `triggered`, then grabs `lock:close`. The
 * orchestration layer holding the lock at that moment sees "no active legs, no
 * in-flight child orders" — acting on that, attach places a whole new set
 * next to the sell order that still goes out. The **in-lock** checks must
 * treat triggered as a conflict state. (The per-order cancel and rebind had
 * the same check; both went with #1492 stage 7. The attach stays, internal,
 * for the ack_unknown rebuild.)
 */
describe('a triggered leg is a conflict state under the lock (attach / propagation)', () => {
  test('the in-lock recheck of the attach recognizes triggered', async () => {
    const src = await read(AMEND);
    const core = src.slice(
      src.indexOf('async function attachCore'),
      src.indexOf('function errMsg'),
    );
    // The child order isn't stored yet, so only the leg status can be
    // checked; one error code so the frontend has one matching message
    expect(core).toMatch(
      /hasTriggeringLegs\(db, localOrderId\)\)\s*\{\s*return fail\(409, 'tpsl_leg_triggering'\)/,
    );
  });

  test('propagation items probe triggered inside the transaction and record failed (retryable) rather than skipped', async () => {
    const src = await read(PROPAGATION);
    expect(src).toContain("status = 'triggered'");
    expect(src).toContain('tpsl_legs_triggering');
  });
});

/**
 * Resending with a new clientOrderId when the order result is unknown
 * (timeout/disconnect) = **opening twice**: the first one may really have
 * filled. engine's entry trigger must follow the same definition as the api's
 * immediate order — stay pending + `ack_unknown`, and have the retry reuse the
 * same generation number to take the reconciliation branch.
 */
describe('entry placement: an uncertain ACK must not resend with a new generation', () => {
  /*
   * Scanned across **every** non-test source under
   * apps/engine/src/conditional-orders/, not executor.ts (#1475): the entry
   * and close paths are being split out of executor.ts, and a per-file read
   * would let the `not.toContain` checks below go vacuously green on code
   * that moved, and the "≥2 occurrences" count drop for no behavioral reason.
   * Negative checks read the comment-stripped text: a directory scan also
   * covers comments elsewhere that legitimately mention the old shapes.
   */
  test('the catch branch of the executor persists rejected only on an explicit rejection', () => {
    const src = dirSource(ENGINE_CONDITIONAL_DIR);
    expect(src).toContain("'ack_unknown'");
    expect(src).toContain('keepGeneration');
    // The old "unconditionally write rejected" shape must not reappear — **same
    // on the close side**: the sell order may already be on the exchange;
    // writing rejected stops it counting as reserved, and a retry with a new
    // generation sells the same position twice (overselling a bought option =
    // a naked short)
    expect(
      dirSource(ENGINE_CONDITIONAL_DIR, { stripComments: true }),
    ).not.toContain("set({ status: 'rejected', rejectReason");
    expect(src.split("'ack_unknown'").length - 1).toBeGreaterThanOrEqual(2);
  });

  test('cleanup failure (building protection legs / linking timed_close) is a recoverable failure, not a success', () => {
    const src = dirSource(ENGINE_CONDITIONAL_DIR);
    expect(src).toContain('entry_link_failed');
    expect(src).toContain('placedLocalOrderId');
    // The old implementation swallowed linkEntryGroup failures on the spot
    // (only logging ALERT), and the entry still went done
    expect(
      dirSource(ENGINE_CONDITIONAL_DIR, { stripComments: true }),
    ).not.toContain('afterEntryPlaced');
  });
});

/**
 * The two fencing checks for lease takeover. Missing either one, the old owner
 * keeps amending legs after it is "already out", using a version of the rules
 * the user never saw.
 */
describe('lease fencing of propagation runs', () => {
  test('the UPDATE of the claim checks lease expiry again itself (cannot trust only the candidate row snapshot)', async () => {
    const src = await read(WORKER);
    // One expiry check each in the candidate SELECT and the UPDATE
    expect(src.split('leaseExpiresAt,').length - 1).toBeGreaterThanOrEqual(2);
    expect(src).toContain('sql`now()`');
  });

  test('the liveness check at the start of an item transaction must hold a row lock (for share)', async () => {
    const src = await read(PROPAGATION);
    expect(src).toContain('for share');
  });

  test('takeovers are capped (otherwise a crashed run would be taken over automatically forever)', async () => {
    const src = await read(WORKER);
    expect(src).toContain('MAX_TAKEOVERS');
  });
});

/**
 * Lock-holding loops renew **by elapsed time**, not by items processed: one
 * exchange call takes up to 8–10s, while the close lock's TTL is 30s —
 * "renew every N items" lets the lock silently expire under slow requests, a
 * close slips in, and the loop keeps creating/canceling legs.
 */
describe('lock renewal in batch and child order cancel loops', () => {
  test('tpsl orchestration does not renew per item count', async () => {
    const src = await read(AMEND);
    expect(src).toContain('lockRenewer');
    expect(src).not.toContain('% 5 === 0');
  });

  /**
   * #546 / #555: after renewal the lock has at least TTL − TTL/3 left. The
   * slow calls between two renewal points must fit in that margin in total,
   * or the lock expires before sending (or writing legs), engine's close slips
   * in, and this side still places reduceOnly protection. The **real** set of
   * slow calls is listed segment by segment; changing a number on either side
   * must pass here:
   *
   * - native per-leg renewal → pre-submit gate: placePerpPlanOrder's contract
   *   table + ticker, two public reads (PUBLIC_REST_TIMEOUT_MS), plus a few
   *   untimed DB steps (idempotency query, ledger transaction) — the latter
   *   can only rely on the margin, which is why the pre-submit gate exists;
   * - pre-submit gate → POST leaves → api returns: the adapter's pre-write
   *   read (PRE_WRITE_READ_TIMEOUT_MS) and the order race (PLACE_TIMEOUT_MS)
   *   are each < the margin; and the pre-read deadline < the order race, so
   *   the POST always leaves before the caller gives up (otherwise it's #555's
   *   "late reduceOnly order");
   * - platform batch renewal → writing active legs: one ticker fetch for the
   *   whole batch (one public read timeout).
   */
  test('slow calls between renewal points sum to < the minimum remaining lock lifetime after renewal', async () => {
    // The lock that places position protection: the protection set's since
    // the per-lot attach was removed (#1489)
    const src = await read('apps/api/src/lib/perp-protection-set.ts');
    const m = src.match(/const LOCK_TTL_MS = ([\d_]+);/);
    expect(m).not.toBeNull();
    const ttl = Number((m?.[1] ?? '').replaceAll('_', ''));
    expect(ttl).toBeGreaterThan(0);
    const plan = await read('apps/api/src/lib/perp-plan.ts');
    const pm = plan.match(/const PLACE_TIMEOUT_MS = ([\d_]+);/);
    expect(pm).not.toBeNull();
    const place = Number((pm?.[1] ?? '').replaceAll('_', ''));
    const floor = ttl - ttl / 3;

    expect(PUBLIC_REST_TIMEOUT_MS).toBeGreaterThan(0);
    expect(PRE_WRITE_READ_TIMEOUT_MS).toBeGreaterThan(0);
    // Per-leg renewal → pre-submit gate (the margin for the DB steps = this
    // difference)
    expect(2 * PUBLIC_REST_TIMEOUT_MS).toBeLessThan(floor);
    // Pre-submit gate → POST leaves / api returns
    expect(PRE_WRITE_READ_TIMEOUT_MS).toBeLessThan(floor);
    expect(place).toBeLessThan(floor);
    expect(PRE_WRITE_READ_TIMEOUT_MS).toBeLessThan(place);
    // platform: batch renewal → writing legs
    expect(PUBLIC_REST_TIMEOUT_MS).toBeLessThan(floor);
  });

  /**
   * #560 L2: "pre-write read deadline < the caller's write race" must hold for
   * **every** write call site, not just placing orders. The deadline
   * guarantees "the POST always leaves before the caller gives up"; if a write
   * call's race isn't longer, the caller times out and returns, and only then
   * does the pre-read come back and the POST go out late — a cancel taking
   * effect after the user saw "failed", leverage changed after the ack said
   * "not set".
   *
   * Previously only PLACE_TIMEOUT_MS was asserted, while the api's cancel /
   * amend / set leverage / adjust margin / cancel plan order races were 8s in
   * several places, expiring at the same instant as the deadline with zero
   * margin. This scans every call to a private write method in api and engine
   * source, resolves the timeout of the enclosing withTimeout (a literal or a
   * named constant in the same file), and requires it to exceed the deadline
   * by at least WRITE_RACE_MARGIN_MS; a write call without a race is red
   * outright (an untimed write, a different class of problem).
   */
  test('the race of every private write call is longer than the pre-write read deadline with margin', async () => {
    const WRITE_RACE_MARGIN_MS = 2_000;
    const WRITE_METHODS =
      'placeOrder|amendOrder|cancelOrder|setLeverage|adjustPositionMargin|' +
      'placeConditionalOrder|amendConditionalOrder|cancelConditionalOrder|' +
      'amendAttachedTpsl|amendConditionalAttachedTpsl|amendPositionTpsl|' +
      'cancelPositionTpsl';
    const callRe = new RegExp(`\\.(${WRITE_METHODS})\\??\\.?\\(`, 'g');
    const files = [
      ...(await Array.fromAsync(
        new Bun.Glob('apps/{api,engine}/src/**/*.ts').scan({
          cwd: fileURLToPath(new URL('..', import.meta.url)),
        }),
      )),
    ].filter((f) => !f.endsWith('.test.ts'));

    /** Matches parentheses starting at `(` and returns the text inside */
    const argsOf = (src: string, open: number): string => {
      let depth = 0;
      for (let i = open; i < src.length; i++) {
        if (src[i] === '(') depth += 1;
        else if (src[i] === ')' && --depth === 0) {
          return src.slice(open + 1, i);
        }
      }
      return '';
    };
    /**
     * The last argument after splitting on top-level commas (withTimeout's
     * second argument is the timeout)
     */
    const lastArg = (args: string): string => {
      let depth = 0;
      let cut = 0;
      for (let i = 0; i < args.length; i++) {
        const c = args[i];
        if (c === '(' || c === '{' || c === '[') depth += 1;
        else if (c === ')' || c === '}' || c === ']') depth -= 1;
        else if (c === ',' && depth === 0 && args.slice(i + 1).trim()) {
          cut = i + 1;
        }
      }
      return args.slice(cut).replace(/,\s*$/, '').trim();
    };

    const sites: { at: string; race: number | undefined }[] = [];
    for (const f of files) {
      const src = await read(f);
      for (const m of src.matchAll(callRe)) {
        const at = m.index ?? 0;
        const lineStart = src.lastIndexOf('\n', at) + 1;
        const line = src.slice(lineStart, src.indexOf('\n', at));
        // Comments and method definitions aren't call sites
        if (/^\s*(\*|\/\/)/.test(line) || /async \w+\(/.test(line)) continue;
        const where = `${f}:${src.slice(0, at).split('\n').length}`;
        // Search backwards for the nearest withTimeout( wrapping it in its
        // first argument
        const wt = src.lastIndexOf('withTimeout(', at);
        const open = wt + 'withTimeout'.length;
        const args = wt >= 0 && at - wt < 400 ? argsOf(src, open) : '';
        if (!args || open + args.length < at) {
          sites.push({ at: where, race: undefined });
          continue;
        }
        const raw = lastArg(args);
        const literal = raw.match(/^[\d_]+$/)?.[0];
        const named = literal
          ? undefined
          : src.match(new RegExp(`const ${raw} = ([\\d_]+);`))?.[1];
        const value = literal ?? named;
        sites.push({
          at: `${where} (${raw})`,
          race: value ? Number(value.replaceAll('_', '')) : undefined,
        });
      }
    }
    // Don't go silently green if the scan itself breaks (renames, new
    // styles): api and engine are known to have 30-plus sites combined
    expect(sites.length).toBeGreaterThan(25);
    const unresolved = sites
      .filter((s) => s.race === undefined)
      .map((s) => s.at);
    expect(unresolved, '这些写调用没有可解析的 race').toEqual([]);
    const tooShort = sites
      .filter(
        (s) =>
          s.race !== undefined &&
          s.race - PRE_WRITE_READ_TIMEOUT_MS < WRITE_RACE_MARGIN_MS,
      )
      .map((s) => `${s.at}=${s.race}`);
    expect(
      tooShort,
      `这些写调用的 race 不比写前预读截止点（${PRE_WRITE_READ_TIMEOUT_MS}ms）长 ${WRITE_RACE_MARGIN_MS}ms`,
    ).toEqual([]);
  });

  /** The inequality above only holds if these renewal points really exist */
  test('native pre-submit gate sits right next to the order; platform renews before persisting legs; price fetched once per batch', async () => {
    // Located by definition anywhere under apps/api/src/lib (#1475), sliced
    // by balanced braces rather than "up to the next function's name"
    const fn = functionBody(API_LIB_DIR, 'placePerpPlanOrder');
    const gate = fn.indexOf('opts.beforeSubmit()');
    const submit = fn.indexOf('client.placeConditionalOrder(');
    expect(gate).toBeGreaterThan(-1);
    expect(submit).toBeGreaterThan(gate);
    // No other await may sit between the gate and the order (otherwise it
    // isn't "right before")
    const between = fn.slice(gate, submit);
    expect(between.split('await ').length - 1).toBeLessThanOrEqual(3);

    // The protection set (the per-lot attach held these until #1489): new
    // native legs go through the gate; the platform write renews after the
    // crossing check and once more right before storing the legs
    const set = await read('apps/api/src/lib/perp-protection-set.ts');
    expect(set).toContain('beforeSubmit: renew');
    const crossedAt = set.indexOf('await firstCrossedLeg(');
    expect(crossedAt).toBeGreaterThan(-1);
    expect(set.slice(crossedAt, crossedAt + 600)).toContain('await renew()');
    const write = functionBody(API_LIB_DIR, 'writePlatformLegs');
    const renewAt = write.indexOf('await args.renew()');
    // Legs are stored through the shared insertTpslLegs since #1486
    const insertAt = write.indexOf('await insertTpslLegs(');
    expect(renewAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(renewAt);
    // The firstCrossedLeg loop no longer fetches prices per leg
    const fcl = functionBody(API_LIB_DIR, 'firstCrossedLeg');
    expect(fcl).not.toContain('await currentRefPrice(');
    expect(fcl).toContain('ticker ??=');
  });
});

/**
 * #555 red line: the pre-write read deadline **covers only the pre-read**.
 * Once the POST has left, the result can only be checked afterwards
 * (accepted ≠ filled, order timeout ≠ not placed), and the adapter must not
 * cut off a write underneath on the caller's behalf — that would add a class
 * of "the request actually reached the exchange" interruptions to the
 * ack_unknown path. The behavioral guard is in
 * packages/exchange-adapters/src/core/pre-write.test.ts (still hangs when the
 * POST is black-holed); this guards the source shape: the fetch sending the
 * POST carries only the caller's signal.
 */
describe.skipIf(PAPER_ONLY_BUILD)(
  'the pre-write read deadline does not cover the write (#555 red line)',
  () => {
    for (const [file, fn] of [
      [
        'packages/exchange-adapters/src/adapters/okx/rest-private.ts',
        'postRaw',
      ],
      [
        'packages/exchange-adapters/src/adapters/bitget/rest-private.ts',
        'post',
      ],
    ] as const) {
      test(`${fn} of ${file.split('/').at(-2)}: the fetch signal is only the caller's`, async () => {
        const src = await read(file);
        const start = src.indexOf(`  private async ${fn}<T>(`);
        expect(start).toBeGreaterThan(-1);
        const body = src.slice(start, src.indexOf('\n  }\n', start));
        expect(body).toContain("method: 'POST'");
        expect(body).toMatch(/signal: this\.signal,/);
        expect(body).not.toContain('preWriteReadSignal');
        expect(body).not.toContain('pre.signal');
        expect(body).not.toContain('AbortSignal');
        // The gate comes before sending
        const gate = body.indexOf('assertPreWriteOpen(');
        expect(gate).toBeGreaterThan(-1);
        expect(gate).toBeLessThan(body.indexOf('await fetch('));
      });
    }
  },
);

/**
 * The two STP clearing rules: the book **re-read directly** after canceling
 * must not have remnants subtracted again (that would subtract other people's
 * real resting size), and no order may be placed unless clearing is complete.
 */
describe('opening STP', () => {
  test('fresh order book no longer runs subtractRemnants', async () => {
    const src = await read(OPTION_ORDER);
    expect(src).not.toContain('subtractRemnants(freshAsks');
  });

  test('the limit branch fails closed on clearing completeness', async () => {
    const src = await read(OPTION_ORDER);
    expect(src).toContain('complete: boolean');
    expect(src).toContain('!outcome.complete');
  });
});
