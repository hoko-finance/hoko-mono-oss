import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { perpTrailCallback, tpslTemplateUpsert } from '@hoko/schemas';
import { planLegAmend } from '@hoko/tpsl-domain';
import { callbackValid } from '../apps/web/src/lib/position-tpsl-rules';
import { planPerpLegs } from '../packages/schemas/src/planners/legs-testkit';

/**
 * Cross-app source checks: scan non-test source files (tests excluded by file
 * name so the checks don't match themselves)
 */
const root = join(import.meta.dir, '..');
const dirs = ['apps/web/src', 'apps/api/src', 'apps/engine/src', 'packages'];
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(p);
  }
};
for (const d of dirs) walk(join(root, d));

/**
 * Source check: the breakeven eligibility condition has a single definition
 * (`breakevenBlocker`). It scans for the inline checks each entry point used
 * to write — "止盈 < 2 条 / 批" (TP < 2 rules / lots) — appearing in any
 * non-test source file counts as a relapse.
 */
describe('source check: the breakeven condition has a single definition', () => {
  test('no in-place "take-profit ≥ 2 batches" check, and no old rejection code', () => {
    const offenders = files.filter((f) => {
      const src = readFileSync(f, 'utf8');
      return (
        /breakeven_needs_batches/.test(src) ||
        // `perpRuleBatches` (the old per-side counter) was deleted in #1481;
        // `tps` is the TP-leg list `breakevenBlocker` itself builds
        /(tpBatches|batches|tps\.length)\s*<\s*2/.test(src)
      );
    });
    expect(offenders).toEqual([]);
  });

  /**
   * #1480: the option forms re-derived breakeven as "TP lowers to
   * `execution: 'staged'`" — the same verdict, a second definition, and its
   * own wording. They now call `draftsBreakevenBlocker` (→
   * `perpRulesBreakevenBlocker`). Reading `takeProfit…execution` against
   * `'staged'` on the web side is that re-derivation (the only legitimate
   * readers of a single-leg TP's execution live in schemas / api, which
   * lower or plan it), and so is the deleted sentence constant.
   */
  test('web: no "TP lowered to staged" re-derivation, and no old sentence', () => {
    const offenders = files.filter((f) => {
      if (!f.includes('/apps/web/src/')) return false;
      const src = readFileSync(f, 'utf8');
      return (
        /takeProfit\??\.execution\s*[!=]==?\s*'staged'/.test(src) ||
        /BREAKEVEN_NEEDS_STAGED|tpsl-break-even-only-works-staged-take/.test(
          src,
        )
      );
    });
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });

  test('the scan would have caught the two old option-side copies', () => {
    const re = /takeProfit\??\.execution\s*[!=]==?\s*'staged'/;
    expect(
      re.test("if (be && lowered.rules.takeProfit?.execution !== 'staged') {"),
    ).toBe(true);
    expect(
      re.test(
        "if (withBe?.ok && withBe.rules.takeProfit?.execution === 'staged') {",
      ),
    ).toBe(true);
  });

  /**
   * The order-entry form calls `draftsBreakevenBlocker`; the option
   * protection set editor (which replaced the per-order modify dialog in
   * #1492 stage 7) sizes legs in coins against the position and calls
   * `optionBreakevenBlocker`, which itself goes through the shared
   * `protectionBreakevenBlocker` — neither re-derives the rule.
   */
  test.each([
    [
      'apps/web/src/components/tpsl/option-custom-rules-form.tsx',
      'draftsBreakevenBlocker(',
    ],
    [
      'apps/web/src/components/tpsl/option-protection-set-pane.tsx',
      'optionBreakevenBlocker(',
    ],
    [
      'apps/web/src/lib/option-protection-set.ts',
      'protectionBreakevenBlocker(',
    ],
  ])('%s routes breakeven through %s', (path, call) => {
    expect(readFileSync(join(root, path), 'utf8')).toContain(call);
  });
});

/**
 * #977: the TP/SL anchor `tpslAnchorPrice` exists once in the repo (schemas),
 * shared by the web preview and the api order path
 */
describe('source check: tpslAnchorPrice has a single definition', () => {
  test('defined only in packages/schemas/src/perp.ts', () => {
    const defs = files.filter((f) =>
      /function tpslAnchorPrice\b|const tpslAnchorPrice\s*=/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(defs.map((f) => f.slice(root.length + 1))).toEqual([
      'packages/schemas/src/perp.ts',
    ]);
  });
});

/**
 * #981: the percentage callback bounds live in one place in the repo (schemas
 * `isValidCallbackPct`, open interval (0, 100)). Previously the rule list
 * used 0.1–30, protection sets / standalone trailing / web cards (0, 100), and
 * the template form copied 0.1–30 once more.
 */
describe('ratio callback boundaries: the three entries agree, with a single definition', () => {
  const viaRules = (cb: string) =>
    tpslTemplateUpsert.safeParse({
      name: 'cb',
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      isDefault: false,
      triggerPriceType: 'last',
      rules: [
        {
          kind: 'trailing',
          side: 'tp',
          actBasis: 'change',
          act: '5',
          cbMode: 'ratio',
          cb,
          ratio: '100',
        },
      ],
    }).success;
  const viaProtection = (cb: string) =>
    perpTrailCallback.safeParse({ type: 'pct', value: cb }).success;
  const viaCard = (cb: string) => callbackValid({ cb });

  test.each([
    ['0.05', true],
    ['30', true],
    ['50', true],
    ['99.9', true],
    ['100', false],
    ['150', false],
  ] as const)('callback %s%%', (cb, ok) => {
    expect(viaProtection(cb)).toBe(ok);
    expect(viaCard(cb)).toBe(ok);
    expect(viaRules(cb)).toBe(ok);
  });

  test('no other callback bound constants or in-place `cb < 100` in source', () => {
    const offenders = files.filter((f) => {
      const src = readFileSync(f, 'utf8');
      return (
        /PERP_RULES_CALLBACK_M(IN|AX)/.test(src) ||
        // A backtick-quoted `cb < 100` in a comment doesn't count (it explains
        // why not to write it that way)
        /(?<!`)\b(cb|callbackPct\))\s*<\s*100\b/.test(src)
      );
    });
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });
});

/**
 * #1476: "an absolute distance (trailing callback / limit concession in price
 * units) must be smaller than the reference price" had five copies (create
 * schemas + protection set, standalone trailing order, amend, web) that
 * disagreed on direction — create bounded longs only, amend and the
 * standalone order bounded both sides, so a short trailing leg with a large
 * `callbackAbs` was created and then could never be amended. One definition
 * now: `absDistanceWithinBound` in packages/schemas/src/abs-distance-bound.ts.
 */
describe('absolute-distance bound: create and amend agree by side, single definition', () => {
  const created = (side: 'buy' | 'sell', abs: string) =>
    planPerpLegs({
      side,
      anchorPrice: '1000',
      tickSize: 0.1,
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          value: '5',
          trailingCallbackAbs: abs,
        },
        breakevenAfterTp: false,
      },
    }).skipped.length === 0;
  const amended = (side: 'buy' | 'sell', abs: string) => {
    const spec = planPerpLegs({
      side,
      anchorPrice: '1000',
      tickSize: 0.1,
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          value: '5',
          trailingCallbackAbs: '1',
        },
        breakevenAfterTp: false,
      },
    }).specs[0];
    if (!spec) throw new Error('fixture leg was not planned');
    return planLegAmend({
      spec,
      state: {},
      patch: { expectedRevision: 0, trailing: { callbackAbs: abs } },
      laddered: false,
      actor: 'user',
    }).ok;
  };

  // Long activation = 1050, short = 950
  test.each([
    ['buy', '1049', true],
    ['buy', '1050', false],
    ['buy', '5000', false],
    ['sell', '949', true],
    ['sell', '950', true],
    ['sell', '5000', true],
  ] as const)('%s callbackAbs %s → %p on both entries', (side, abs, ok) => {
    expect(created(side, abs)).toBe(ok);
    expect(amended(side, abs)).toBe(ok);
  });

  test('no in-place `distance < reference` comparison outside abs-distance-bound.ts', () => {
    const copy = [
      // Number(abs) < activation, Number(cb.value) < activation,
      // Number(leg.exec.offsetAbs) < activation, Number(req.callback.value) <
      // absCeiling — the shapes of the old copies
      /Number\([^()]*(?:\babs\b|Abs\b|cb\.value|callback\.value)[^()]*\)\s*(?:<|>=)\s*[A-Za-z_]/,
      // Number(value) < ceiling (amend), n < ceiling (web)
      /(?:\b(?:n|value|abs|distance|cb)|\))\s*<\s*(?:ceiling|absCeiling|activation)\b/,
      /function (?:absWithinCeiling|limitAbsCeiling)\b/,
    ];
    const offenders = files.filter(
      (f) =>
        !f.endsWith('packages/schemas/src/abs-distance-bound.ts') &&
        copy.some((re) => re.test(readFileSync(f, 'utf8'))),
    );
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });
});

/**
 * #1477: "does this perp TP/SL set need the platform carrier" was answered in
 * four places (api `perpTemplateNeedsPlatform`, schemas `perpPlanTpslCarrier`
 * and `perpProtectionTargetCarrier`, plus a web hand copy) that drifted — the
 * api one ignored breakeven, so a legacy "breakeven + single-stage TP"
 * template was rejected on a normal order and placed on platform legs on a
 * plan order. One decision now: `perpTpslCarrier` in packages/schemas/src/
 * perp.ts; `perpProtectionTargetCarrier` is a thin wrapper over it.
 */
describe('source check: the perp TP/SL carrier decision has a single definition', () => {
  const rel = (f: string) => f.slice(root.length + 1);

  test('perpTpslCarrier is defined only in packages/schemas/src/perp.ts, and the old deciders are gone', () => {
    const defs = files.filter((f) =>
      /function perpTpslCarrier\b|const perpTpslCarrier\s*=/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(defs.map(rel)).toEqual(['packages/schemas/src/perp.ts']);
    const old = files.filter((f) =>
      /(?:function|const)\s+(?:perpTemplateNeedsPlatform|perpPlanTpslCarrier)\b/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(old.map(rel)).toEqual([]);
  });

  test('no in-place "staged || trailing → platform" shape check outside perp.ts', () => {
    // `x?.execution === 'staged' || y?.execution === 'trailing'` (either
    // order, across line breaks) — the shape every old copy was written in
    const fork =
      /execution === '(?:staged|trailing)'\s*\|\|\s*[\w?.]*execution === '(?:staged|trailing)'/;
    const offenders = files.filter(
      (f) =>
        !f.endsWith('packages/schemas/src/perp.ts') &&
        fork.test(readFileSync(f, 'utf8')),
    );
    expect(offenders.map(rel)).toEqual([]);
  });

  test('the protection set wrapper delegates instead of deciding', () => {
    const src = readFileSync(
      join(root, 'packages/schemas/src/perp-protection-set.ts'),
      'utf8',
    );
    const fn = src.slice(
      src.indexOf('export function perpProtectionTargetCarrier'),
    );
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('perpTpslCarrier(');
    expect(body).not.toMatch(/l\.kind === 'trailing'|carrier === 'platform'/);
  });

  // perp-tpsl.ts hosts planPerpTemplateTpsl, the template step regular and
  // plan orders share since #1486 (it used to be copied into each);
  // perp-position-tpsl.ts left this list with the per-lot attach (#1489)
  test.each([
    'apps/api/src/lib/perp-tpsl.ts',
    'apps/web/src/lib/perp-orders.ts',
  ])('%s routes through perpTpslCarrier with breakeven passed in', (path) => {
    const src = readFileSync(join(root, path), 'utf8');
    expect(src).toContain('perpTpslCarrier({');
    expect(src).toMatch(/breakeven: [\w.]*\.breakeven\b/);
  });

  test.each([
    'apps/api/src/lib/perp-order.ts',
    'apps/api/src/lib/perp-plan.ts',
  ])('%s gets its carrier from the shared planPerpTemplateTpsl', (path) => {
    const src = readFileSync(join(root, path), 'utf8');
    expect(src).toContain('planPerpTemplateTpsl({');
    expect(src).toContain('nativeAvailable:');
    // No second carrier decision or spec conversion of its own
    expect(src).not.toContain('perpTpslCarrier(');
    expect(src).not.toContain('planRulesToSpecs(');
    expect(src).not.toContain('planStoredPerpStrategy(');
  });
});

/**
 * #1486: the perp paths that store TP/SL legs used to each build their own
 * conditional_orders INSERT, so the common columns (status, group, fresh
 * clientOrderId) could drift between copies. They all go through
 * insertTpslLegs now.
 */
describe('source check: perp TP/SL leg rows are inserted by insertTpslLegs only', () => {
  test.each([
    'apps/api/src/lib/perp-order.ts',
    'apps/api/src/lib/perp-plan.ts',
    'apps/api/src/lib/perp-protection-set.ts',
    'apps/api/src/lib/perp-trail-order.ts',
  ])('%s', (path) => {
    const src = readFileSync(join(root, path), 'utf8');
    expect(src).toContain('insertTpslLegs(');
    expect(src).not.toMatch(/\.insert\(\s*(?:schema\.)?conditionalOrders\s*\)/);
  });

  // The option protection set (#1492) and the shared write module store
  // their legs (and the backstop) the same way
  test.each([
    'apps/api/src/lib/option-protection-set.ts',
    'apps/api/src/lib/protection-set-write.ts',
  ])('%s', (path) => {
    const src = readFileSync(join(root, path), 'utf8');
    expect(src).toContain('insertTpslLegs(');
    expect(src).not.toMatch(/\.insert\(\s*(?:schema\.)?conditionalOrders\s*\)/);
  });

  // It stored the per-lot attach's legs until #1489; it stores none now and
  // must not grow its own INSERT back
  test('apps/api/src/lib/perp-position-tpsl.ts stores no legs of its own', () => {
    const src = readFileSync(
      join(root, 'apps/api/src/lib/perp-position-tpsl.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/\.insert\(\s*(?:schema\.)?conditionalOrders\s*\)/);
  });
});

/**
 * #1488: the breakeven backstop leg is built in one place,
 * `breakevenBackstopSpec` (schemas breakeven-backstop.ts). Every planner and
 * the protection-set writer call it, so "when is a backstop needed" and
 * "what does it look like" (ratio 100, no trigger price, the group's base)
 * can't drift between the perp, option and editor paths. Writing the role
 * into a spec literal anywhere else is a second builder.
 */
describe('source check: breakeven backstop specs have a single builder', () => {
  const ROLE_WRITE = /role:\s*(?:BREAKEVEN_BACKSTOP_ROLE|'breakevenBackstop')/;

  test('the role is written into a spec only in breakeven-backstop.ts', () => {
    const offenders = files
      .filter((f) => !f.endsWith('packages/schemas/src/breakeven-backstop.ts'))
      .filter((f) => ROLE_WRITE.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });

  test('the scan would catch a hand-built backstop (and not the zod field)', () => {
    expect(ROLE_WRITE.test("{ kind: 'sl', role: 'breakevenBackstop' }")).toBe(
      true,
    );
    expect(ROLE_WRITE.test('role: BREAKEVEN_BACKSTOP_ROLE,')).toBe(true);
    expect(ROLE_WRITE.test("role: z.literal('breakevenBackstop')")).toBe(false);
  });

  // One planner since #1491 phase ④: both of its product branches
  test('the planner reconciles each group through withBreakevenBackstop', () => {
    const src = readFileSync(
      join(root, 'packages/schemas/src/planners/rules.ts'),
      'utf8',
    );
    expect(src.match(/withBreakevenBackstop\(/g)?.length).toBe(2);
  });

  /**
   * The reconcile moved out of the perp editor into the shared write module
   * when the option editor arrived (#1492): both editors must call that one
   * reconcile, and it must ask the single builder — a second reconcile in
   * either editor would be a second answer to "which backstop does this
   * group get".
   */
  test('the protection-set writers reconcile through the one shared function, which asks breakevenBackstopSpec', () => {
    const shared = readFileSync(
      join(root, 'apps/api/src/lib/protection-set-write.ts'),
      'utf8',
    );
    expect(shared).toContain('breakevenBackstopSpec(');
    expect(shared).toContain(
      'export async function reconcileProtectionBackstop(',
    );
    for (const path of [
      'apps/api/src/lib/perp-protection-set.ts',
      'apps/api/src/lib/option-protection-set.ts',
    ]) {
      const src = readFileSync(join(root, path), 'utf8');
      expect(src).toContain('reconcileProtectionBackstop(tx,');
      expect(src).not.toMatch(/function reconcileProtectionBackstop\b/);
    }
  });
});

/**
 * #1488 web: "will these rules get a backstop" is answered by
 * `breakevenBackstopNeeded` only (planner count and web previews alike), and
 * the #255 "stop covers only X%" warning is printed only through
 * `stopUncoveredText`, which takes that answer — a site printing the old
 * sentence directly would keep telling breakeven users their remainder is
 * naked for good.
 */
describe('source check: the backstop condition and the #255 warning have one web entry', () => {
  // The planner's own count (`perpPlannedLegCount`) went with the
  // single-leg planner in #1491 phase ④; the web helper is the one asker left
  test('the web helper asks breakevenBackstopNeeded', () => {
    expect(
      readFileSync(
        join(root, 'apps/web/src/lib/breakeven-backstop.ts'),
        'utf8',
      ),
    ).toContain('breakevenBackstopNeeded(');
  });

  test("web prints 'stop covers only X%' only via stopUncoveredText", () => {
    const offenders = files
      .filter((f) => f.includes('/apps/web/src/'))
      .filter(
        (f) =>
          !f.endsWith('apps/web/src/lib/breakeven-backstop.ts') &&
          !f.endsWith('apps/web/src/i18n/messages/tpsl.ts'),
      )
      .filter((f) =>
        readFileSync(f, 'utf8').includes(
          "'tpsl-stop-loss-covers-only-cover-remaining'",
        ),
      );
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
  });
});

/**
 * #1491 (review item C4): one `rules → specs` planner, `planRulesToSpecs`.
 * Phase ④ deleted the two single-leg planners and the structural leg count
 * that mirrored one of them; this keeps them deleted ("defined nowhere"), and
 * keeps every site that plans a stored strategy on the per-market read —
 * perps `planStoredPerpStrategy`, options `planStoredOptionStrategy`.
 */
describe('source check: the single-leg planners stay deleted; stored strategies plan through one read (#1491)', () => {
  const callers = (name: string) =>
    files
      .filter((f) => new RegExp(`\\b${name}\\(`).test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(root.length + 1))
      .sort();

  test.each([
    'planDeferredLegSpecs',
    'planPerpDeferredLegSpecs',
    'perpPlannedLegCount',
  ])('%s: defined and called nowhere', (name) => {
    expect(callers(name)).toEqual([]);
  });

  test('the platform-carrier entries plan through the stored read', () => {
    for (const path of [
      'apps/api/src/lib/perp-tpsl.ts',
      'apps/web/src/lib/tpsl-templates.ts',
    ]) {
      expect(readFileSync(join(root, path), 'utf8')).toContain(
        'planStoredPerpStrategy(',
      );
    }
    // Every option site planning a stored strategy (phase ②)
    expect(callers('planStoredOptionStrategy')).toEqual([
      'apps/api/src/lib/conditional-orders.ts',
      'apps/engine/src/conditional-orders/entry-executor.ts',
      'apps/engine/src/conditional-orders/propagation-worker.ts',
      'apps/web/src/lib/tpsl-templates.ts',
      'packages/schemas/src/stored-strategy.ts',
    ]);
  });
});
