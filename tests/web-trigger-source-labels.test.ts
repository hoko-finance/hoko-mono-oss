/**
 * Option trigger price source names live in **one place only**
 * (`apps/web/src/lib/trigger-source-labels.ts`, Issue #298 / Discussion
 * #294).
 *
 * The same concept used to be mapped separately in seven files: three entry
 * points with three sets of names, two of them misnamed (plan orders called
 * the corresponding perp mark price "标记价" (mark price), and the
 * mark-price-first premium "期权最新价" (option last price)). A comment saying
 * "same copy as X" can't hold back drift; this test does.
 *
 * Three layers of checks:
 * 1. **Behavior**: the items and order of both entry points, retired values no
 *    longer in the dropdown, existing values still displayable, and
 *    `premium_last` shown or hidden solely per the schema.
 * 2. **Source**: the new source names' message slugs appear in web only in
 *    that one file, and the old source names are no longer the Chinese text of
 *    any message; the table and resolver have a single definition, recognizing
 *    both declaration and arrow forms (the #180 lesson: a check that only looks
 *    for `function X` goes completely blind once it becomes
 *    `const X = () =>`).
 * 3. **Wiring**: all seven consumers really import from that module (rather
 *    than each copying a same-named one).
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import {
  entryTriggerSource,
  PAPER_ONLY_BUILD,
  templateTriggerPriceSource,
} from '@hoko/schemas';
import { messages } from '../apps/web/src/i18n/messages';
import type { Messages } from '../apps/web/src/i18n/messages/types';
import {
  defaultPlanTriggerSource,
  entrySourceLabel,
  foldLegacyOptionSource,
  isTpslTriggerSource,
  labelOf,
  OPTION_TRIGGER_SOURCES,
  optionSourceLabel,
  optionSourceOfTrigger,
  optionSourceTip,
  planTriggerSources,
  tipOf,
  tpslTriggerSources,
} from '../apps/web/src/lib/trigger-source-labels';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CORE = 'apps/web/src/lib/trigger-source-labels.ts';
/**
 * Dictionary: source names' zh/en naturally live there; it isn't a second
 * table
 */
const MESSAGES_DIR = 'apps/web/src/i18n/messages/';

async function read(rel: string): Promise<string> {
  return Bun.file(`${ROOT}${rel}`).text();
}
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

async function* webSources(): AsyncGenerator<[string, string]> {
  const glob = new Bun.Glob('apps/web/src/**/*.{ts,tsx}');
  for await (const rel of glob.scan({ cwd: ROOT })) {
    if (rel.includes('node_modules')) continue;
    yield [rel, await read(rel)];
  }
}

const premiumLastInSchema = (
  templateTriggerPriceSource.options as readonly string[]
).includes('premium_last');

describe.skipIf(PAPER_ONLY_BUILD)(
  'two entries: the same table, each with its own order',
  () => {
    test('plan orders: underlying index price, underlying last price, option mark price, (after #297) option last price; no mark', () => {
      const ids: string[] = planTriggerSources().map((s) => s.id);
      const want = ['index', 'last', 'premium'];
      if (
        (entryTriggerSource.options as readonly string[]).includes(
          'premium_last',
        )
      )
        want.push('premium_last');
      expect(ids).toEqual(want);
      // The retired corresponding-perp mark price: since #308 the request layer
      // no longer accepts it either; absent from both dropdown and enum
      expect(entryTriggerSource.options).not.toContain('mark');
      expect(ids).not.toContain('mark');
    });

    test('TP/SL: option last price (after #297), option mark price, underlying index price, underlying last price; no spot / perp_mark', () => {
      const ids: string[] = tpslTriggerSources();
      const want = premiumLastInSchema
        ? ['premium_last', 'premium', 'underlying', 'perp']
        : ['premium', 'underlying', 'perp'];
      expect(ids).toEqual(want);
      // The schema still accepts the two retired values (existing templates
      // keep working), but the dropdown no longer shows them
      expect(templateTriggerPriceSource.options).toContain('spot');
      expect(templateTriggerPriceSource.options).toContain('perp_mark');
    });

    test('premium_last is shown only per the schema: the server accepts every dropdown option', () => {
      for (const s of planTriggerSources())
        expect(entryTriggerSource.options).toContain(s.id);
      for (const s of tpslTriggerSources())
        expect(templateTriggerPriceSource.options).toContain(s);
      // The table already has this row (copy settled); whether it shows is
      // decided by the two checks above
      expect(OPTION_TRIGGER_SOURCES.premium_last.label.trim()).not.toBe('');
    });

    test("paper host (epic #1997): the option's own mark / last only, both entries", () => {
      const plan: string[] = planTriggerSources(true).map((s) => s.id);
      const tpsl: string[] = tpslTriggerSources(true);
      expect(plan).toEqual(
        premiumLastInSchema ? ['premium', 'premium_last'] : ['premium'],
      );
      expect(tpsl).toEqual(
        premiumLastInSchema ? ['premium_last', 'premium'] : ['premium'],
      );
      // The live host keeps every source
      expect(planTriggerSources(false).length).toBeGreaterThan(plan.length);
      expect(tpslTriggerSources(false).length).toBeGreaterThan(tpsl.length);
    });

    test('the four options each have their own name, the same for plan orders and TP/SL', () => {
      const labels = Object.values(OPTION_TRIGGER_SOURCES).map((s) => s.label);
      expect(new Set(labels).size).toBe(4);
      const keyOf = (id: string): keyof typeof OPTION_TRIGGER_SOURCES => {
        if (id === 'index') return 'underlying';
        if (id === 'last') return 'perp';
        if (id === 'premium' || id === 'premium_last') return id;
        throw new Error(`计划委托下拉出现了表外的值：${id}`);
      };
      for (const s of planTriggerSources()) {
        const key = keyOf(s.id);
        expect(s.label).toBe(OPTION_TRIGGER_SOURCES[key].label);
        expect(s.tip).toBe(OPTION_TRIGGER_SOURCES[key].tip);
      }
    });
  },
);

describe('retired values must still display (legacy legs / templates do not report unknown sources)', () => {
  test('spot and the underlying index price are the same number, and share a name too', () => {
    expect(optionSourceLabel('spot')).toBe(optionSourceLabel('underlying'));
  });

  test('form prefill: spot folds into underlying (same number), perp_mark does not (a different price track)', () => {
    expect(foldLegacyOptionSource('spot')).toBe('underlying');
    expect(foldLegacyOptionSource('perp_mark')).toBe('perp_mark');
    expect(foldLegacyOptionSource('premium')).toBe('premium');
    expect(foldLegacyOptionSource('underlying')).toBe('underlying');
  });

  /**
   * #308 removed `mark` from the request layer, and **the display of existing
   * plan orders must not change by a single character**: what they stored was
   * always `(source:'perp', basis:'mark')`, and the list / amend prefill /
   * historical terminated rows all go through `labelOf`. This test is the
   * regression gate for that removal — `entrySourceLabel` only serves the
   * pre-order estimate row (the item the user picks right now), which, after
   * the retirement, will never receive `mark` again.
   */
  test('perp_mark / perp+basis:mark are both "underlying mark price", distinct from all four options', () => {
    const legacy = optionSourceLabel('perp_mark');
    expect(legacy.trim()).not.toBe('');
    expect(labelOf({ source: 'perp', basis: 'mark' })).toBe(legacy);
    expect(tipOf({ source: 'perp', basis: 'mark' })).toBe(
      optionSourceTip('perp_mark'),
    );
    for (const s of Object.values(OPTION_TRIGGER_SOURCES))
      expect(s.label).not.toBe(legacy);
  });

  test('labelOf: option sources print per the table, last/mark/index of perp legs untouched, basis overrides source', () => {
    expect(labelOf({ source: 'premium' })).toBe(
      OPTION_TRIGGER_SOURCES.premium.label,
    );
    expect(labelOf({ source: 'underlying' })).toBe(
      OPTION_TRIGGER_SOURCES.underlying.label,
    );
    expect(labelOf({ source: 'spot' })).toBe(
      OPTION_TRIGGER_SOURCES.underlying.label,
    );
    expect(labelOf({ source: 'perp' })).toBe(OPTION_TRIGGER_SOURCES.perp.label);
    // A perp leg's own mark price (source=mark) is not "标的标记价" (underlying
    // mark price)
    expect(labelOf({ source: 'mark', basis: 'mark' })).not.toBe(
      labelOf({ source: 'perp', basis: 'mark' }),
    );
    const perp = ['last', 'mark', 'index'].map((s) => labelOf({ source: s }));
    expect(new Set(perp).size).toBe(3);
    for (const p of perp)
      for (const s of Object.values(OPTION_TRIGGER_SOURCES))
        expect(p).not.toBe(s.label);
  });

  test('unknown source codes pass through as is, no name invented', () => {
    expect(labelOf({ source: 'brand_new' })).toBe('brand_new');
    expect(optionSourceLabel('brand_new')).toBe('brand_new');
    expect(entrySourceLabel('brand_new')).toBe('brand_new');
  });

  test('plan order request values → table: index = underlying index price, last = underlying last price, premium = option mark price', () => {
    expect(entrySourceLabel('index')).toBe(
      OPTION_TRIGGER_SOURCES.underlying.label,
    );
    expect(entrySourceLabel('last')).toBe(OPTION_TRIGGER_SOURCES.perp.label);
    expect(entrySourceLabel('premium')).toBe(
      OPTION_TRIGGER_SOURCES.premium.label,
    );
  });
});

describe('source: source names live only here', () => {
  /**
   * The message slugs of the new names ("期权标记价" / "期权最新价" (option mark
   * price / option last price)) may appear as **quoted literals** only in that
   * one file — appearing elsewhere means someone started another table. Only
   * quoted literals count: mentioning them in comments for history is allowed.
   *
   * While keys were still the Chinese text, this searched for the Chinese
   * source names directly; after the move to slugs (#213) Chinese lives only in
   * the dictionary and searching for it would always pass, so it searches
   * slugs instead.
   */
  test('entries for the two new source names are referenced only in trigger-source-labels.ts', async () => {
    const slugs = ['tpsl-option-mark-price', 'tpsl-option-last-price'];
    // Make sure the check isn't vacuously searching for a nonexistent slug
    for (const s of slugs) expect(s in messages).toBe(true);
    const hits: string[] = [];
    let scanned = 0;
    for await (const [rel, src] of webSources()) {
      scanned++;
      if (rel === CORE || rel.startsWith(MESSAGES_DIR)) continue;
      const code = strip(src);
      for (const n of slugs) {
        if (code.includes(`'${n}'`) || code.includes(`"${n}"`))
          hits.push(`${rel}: '${n}'`);
      }
    }
    expect(scanned).toBeGreaterThan(100);
    expect(hits).toEqual([]);
  });

  /**
   * The old names ("权利金价格" / "标的市场价" / "现货价格" (premium price /
   * underlying market price / spot price)) can only return to the UI if someone
   * adds a dictionary entry again — so check the dictionary's Chinese column
   * directly.
   */
  test('the three old source names are no longer the Chinese text of any entry', () => {
    const retired = new Set(['权利金价格', '标的市场价', '现货价格']);
    const back = Object.entries(messages as Messages)
      .filter(([, e]) => retired.has(e.zh))
      .map(([k, e]) => `${k}: ${e.zh}`);
    expect(back).toEqual([]);
  });

  /**
   * The table and resolvers have exactly one **top-level** definition. Both
   * declaration and arrow forms count — a check that only looks for
   * `function NAME` goes blind once it becomes `const NAME = () =>` (#180).
   * Top level (module scope) only: names like `labelOf` are common as local
   * closures in components (the card has one), and those aren't a second
   * table.
   */
  test('the table and resolver are defined only once in web', async () => {
    const names = [
      'OPTION_TRIGGER_SOURCES',
      'labelOf',
      'optionSourceLabel',
      'entrySourceLabel',
      'foldLegacyOptionSource',
      'planTriggerSources',
      'tpslTriggerSources',
      'optionSourceOfTrigger',
      'isTpslTriggerSource',
      // The explanation (ⓘ copy) shares the table and dispatch with the name
      // (#295)
      'optionSourceTip',
      'tipOf',
    ];
    const defs: Record<string, string[]> = {};
    for await (const [rel, src] of webSources()) {
      const code = strip(src);
      for (const n of names) {
        if (!code.includes(n)) continue;
        const re = new RegExp(
          `(?:^|\\n)(?:export\\s+)?(?:async\\s+)?(?:function\\s+${n}\\b|(?:const|let|var)\\s+${n}\\s*(?::[^=]*)?=)`,
        );
        if (!re.test(code)) continue;
        const list = defs[n] ?? [];
        list.push(rel);
        defs[n] = list;
      }
    }
    for (const n of names) expect(defs[n], n).toEqual([CORE]);
  });

  test('every consumer imports from that module (not each copying a same-named one)', async () => {
    const consumers = [
      'apps/web/src/components/pro-order/plan-trigger-fields.tsx',
      'apps/web/src/components/tpsl/option-custom-rules-form.tsx',
      'apps/web/src/lib/option-custom-rules.ts',
      // The option protection set editor (replaced the per-order modify
      // dialog, #1492 stage 7)
      'apps/web/src/components/tpsl/option-protection-set-pane.tsx',
      'apps/web/src/components/tpsl/template-form-v3-sheet.tsx',
      'apps/web/src/lib/tpsl-templates.ts',
      'apps/web/src/components/tpsl/position-tpsl-rule-card.tsx',
      'apps/web/src/lib/conditional-rows.ts',
      'apps/web/src/pages/options-pro.tsx',
      // The two places wired up in Issue #299: the plan order acceptance
      // dialog (#296's source names) and the strategy card summary (the
      // summary pure function was split into lib/tpsl-summary.ts by #307;
      // tpsl-templates.ts still keeps the ⓘ preview's skipReason)
      'apps/web/src/lib/option-orders.tsx',
      'apps/web/src/lib/tpsl-summary.ts',
    ];
    for (const rel of consumers) {
      const code = strip(await read(rel));
      expect(
        /import\s*\{[^}]*\}\s*from\s*'(?:@\/lib|\.\.?\/(?:lib)?)\/?trigger-source-labels'/.test(
          code,
        ) || /from\s*'\.\/trigger-source-labels'/.test(code),
        `${rel} 没有从 lib/trigger-source-labels 导入`,
      ).toBe(true);
    }
  });

  /**
   * Defaults unchanged: TP/SL defaults to option mark price (premium), plan
   * orders to underlying index price (index)
   */
  test('defaults: TP/SL premium, plan orders index (premium on paper)', async () => {
    // The protection set editor's new rule inherits a listed rule's source
    // and falls back to the option default (#1492 stage 7 retired the
    // per-order dialog that hard-coded 'premium')
    const pane = strip(
      await read('apps/web/src/components/tpsl/option-protection-set-pane.tsx'),
    );
    // Since #1631 through `optionNewRuleInit`, which takes the source from
    // `inheritedSource` (and the execution from OPTION_NEW_RULE_DEFAULTS)
    expect(pane).toMatch(/newRuleInit:\s*optionNewRuleInit\(/);
    const draft = strip(await read('apps/web/src/lib/option-custom-rules.ts'));
    expect(
      draft.slice(draft.indexOf('export function optionNewRuleInit')),
    ).toMatch(/src:\s*inheritedSource\(/);
    expect(draft).toMatch(/DEFAULT_OPTION_SOURCE[^=]*=\s*'premium'/);
    expect(
      draft.slice(draft.indexOf('export function inheritedSource')),
    ).toMatch(/:\s*DEFAULT_OPTION_SOURCE;/);
    const proForm = strip(
      await read('apps/web/src/components/pro-order/use-pro-order-form.ts'),
    );
    // index in live mode; paper (the paper host, or a live host switched to
    // paper, epic #2346) offers the option's own mark / last only (epic
    // #1997), so its default is premium — one helper next to the dropdown
    expect(proForm).toMatch(
      /DEFAULT_TRIGGER_SOURCE(?::\s*EntryTriggerSource)?\s*=\s*defaultPlanTriggerSource\(\)/,
    );
    expect(defaultPlanTriggerSource(false)).toBe('index');
    expect(defaultPlanTriggerSource(true)).toBe('premium');
    for (const paper of [false, true])
      expect(planTriggerSources(paper).map((s) => s.id)).toContain(
        defaultPlanTriggerSource(paper),
      );
  });
});

/**
 * Issue #299: source names in the list, prefill and summary go through the
 * same table.
 *
 * #298 consolidated the **dropdown** into one place, but each consumer still
 * kept its own `Record<source, name>` (`conditional-rows`'
 * TRIGGER_SOURCE_TEXT, the card's SOURCE_LABEL, `tpsl-templates`'
 * SOURCE_LABEL, the amend dialog's sourceLabelOf override). A table missing a
 * row doesn't show as an error but as **the same leg having two names on two
 * screens** — and the step after prefill shows the wrong name is saving it
 * back with the wrong source.
 */
describe('the same leg has the same name in three places', () => {
  /**
   * Trigger shapes an option leg may be stored with (api's ENTRY_SOURCE_MAP +
   * template planner output)
   */
  const OPTION_TRIGGERS: { source: string; basis?: 'index' | 'mark' }[] = [
    { source: 'premium' },
    { source: 'premium_last' },
    { source: 'underlying' },
    { source: 'spot' },
    { source: 'perp' },
    { source: 'perp', basis: 'mark' },
    // Early versions attached `basis:'index'` to the underlying index source
    // (commit 5da9778) — redundant, not another track; perp with basis means
    // only 'mark', and 'index' doesn't invent a third
    { source: 'spot', basis: 'index' },
    { source: 'underlying', basis: 'index' },
    { source: 'perp', basis: 'index' },
  ];

  /**
   * Active rows / terminated row summaries go through `labelOf(trigger)`, while
   * the amend dialog prefill goes through `optionSourceOfTrigger(trigger)` and
   * the card prints it via `optionSourceLabel`. Both paths must land on the
   * same name.
   *
   * Since the re-review, `labelOf` delegates directly to
   * `optionSourceOfTrigger`, so this holds **by construction**; the test stays
   * to guard against "someone forking the two paths again" — they used to each
   * have their own switch, and the `basis:'index'` shapes diverged on the
   * spot (the list printed "指数价" (index price), the prefill "标的指数价"
   * (underlying index price)).
   */
  test('the name printed in the list === the name of the source prefilled by the amend dialog', () => {
    for (const tr of OPTION_TRIGGERS) {
      const where = `${tr.source}${tr.basis ? `+${tr.basis}` : ''}`;
      const id = optionSourceOfTrigger(tr);
      // All these shapes must be recognized: otherwise there's no source to
      // prefill and the card can only fall back to the default
      expect(id, where).toBeDefined();
      expect(optionSourceLabel(id as string), where).toBe(labelOf(tr));
    }
  });

  test('prefill does not change the source: premium_last does not collapse to premium, perp+mark does not collapse to perp', () => {
    expect(optionSourceOfTrigger({ source: 'premium_last' })).toBe(
      'premium_last',
    );
    expect(optionSourceOfTrigger({ source: 'premium' })).toBe('premium');
    expect(optionSourceOfTrigger({ source: 'perp', basis: 'mark' })).toBe(
      'perp_mark',
    );
    expect(optionSourceOfTrigger({ source: 'perp' })).toBe('perp');
    // Folding spot into underlying is the same number (settled in #298), not
    // a source change
    expect(optionSourceOfTrigger({ source: 'spot' })).toBe('underlying');
    expect(optionSourceOfTrigger({ source: 'underlying' })).toBe('underlying');
    // `basis:'index'` is a redundant bit on existing rows; it doesn't change
    // the source
    expect(optionSourceOfTrigger({ source: 'spot', basis: 'index' })).toBe(
      'underlying',
    );
    expect(optionSourceOfTrigger({ source: 'perp', basis: 'index' })).toBe(
      'perp',
    );
    // An unknown source code doesn't get an invented source; the caller
    // supplies the default (the amend dialog's pending legs use premium)
    expect(optionSourceOfTrigger({ source: 'brand_new' })).toBeUndefined();
    expect(optionSourceOfTrigger(undefined)).toBeUndefined();
  });

  test('legacy perp_mark / spot legs still print "underlying mark price" / "underlying index price" after prefill', () => {
    expect(labelOf({ source: 'perp', basis: 'mark' })).toBe(
      optionSourceLabel('perp_mark'),
    );
    expect(labelOf({ source: 'spot' })).toBe(
      OPTION_TRIGGER_SOURCES.underlying.label,
    );
    expect(labelOf({ source: 'spot', basis: 'index' })).toBe(
      OPTION_TRIGGER_SOURCES.underlying.label,
    );
  });

  /**
   * Folding the card's source back to a request value: decided by what the
   * schema actually accepts, not a hardcoded table
   */
  test('isTpslTriggerSource follows the schema; premium_last allowed by #297', () => {
    for (const v of templateTriggerPriceSource.options)
      expect(isTpslTriggerSource(v), v).toBe(true);
    expect(isTpslTriggerSource('premium_last')).toBe(premiumLastInSchema);
    // The three perp-leg values never reach option rebinding and must not be
    // treated as template sources
    for (const v of ['last', 'mark', 'index'])
      expect(isTpslTriggerSource(v), v).toBe(false);
  });

  /**
   * The "display name override" escape hatch is itself a second table: the
   * amend dialog once used it to fold the draft's source back to a request
   * value and then look up the name (`SOURCE_LABEL[optionSourceOf(s)]`), so
   * premium_last got swallowed into premium on the way back. The card now
   * always prints via `labelOf`, and the prop no longer exists.
   */
  test('the component no longer takes a "source display name override" prop', async () => {
    const hits: string[] = [];
    for await (const [rel, src] of webSources()) {
      if (strip(src).includes('sourceLabelOf')) hits.push(rel);
    }
    expect(hits).toEqual([]);
  });
});

/**
 * Issue #295: the explanation moved from "a permanent line" to "an ⓘ after the
 * selected item".
 *
 * Two things to guard:
 * 1. **Explanation and name share a source** — the same leg must never show
 *    "name says A, ⓘ says B". The ⓘ carries more authority than the name (it's
 *    the only complete sentence), so if it's wrong users will believe it about
 *    which track the line sits on.
 * 2. **All four entry points have it** — the three TP/SL ones originally had
 *    no explanation at all, and two of the four sources are on the
 *    "corresponding perp" basis, indistinguishable by name alone.
 */
describe('description of the selected source (the ⓘ copy)', () => {
  test('every dropdown option has a description: an option without one = no ⓘ = that option exposed with no explanation', () => {
    // Plan order request values are named differently from table ids
    // (index→underlying, last→perp); both lookups must land on the same
    // sentence: the tip carried by the dropdown item and the tip looked up by
    // source id
    const KEY_OF: Record<string, string> = {
      index: 'underlying',
      last: 'perp',
      premium: 'premium',
      premium_last: 'premium_last',
    };
    for (const s of planTriggerSources()) {
      expect(s.tip.trim(), s.id).not.toBe('');
      expect(optionSourceTip(KEY_OF[s.id] as string), s.id).toBe(s.tip);
    }
    for (const id of tpslTriggerSources())
      expect(optionSourceTip(id)?.trim(), id).not.toBe('');
  });

  test('retired legacy values have descriptions too: "underlying mark price" is exactly the one most easily misread', () => {
    const legacy = optionSourceTip('perp_mark');
    expect(legacy?.trim()).not.toBe('');
    // It and the option's own mark price are two tracks, so the explanations
    // must be two sentences too
    expect(legacy).not.toBe(OPTION_TRIGGER_SOURCES.premium.tip);
    // spot and the underlying index price are the same number, so name and
    // explanation are shared
    expect(optionSourceTip('spot')).toBe(OPTION_TRIGGER_SOURCES.underlying.tip);
    // An unknown value gets no invented sentence: the caller then shows no ⓘ
    expect(optionSourceTip('brand_new')).toBeUndefined();
  });

  test('tipOf and labelOf share one dispatch: any form whose name is recognized also gets its description', () => {
    for (const tr of [
      { source: 'premium' },
      { source: 'premium_last' },
      { source: 'underlying' },
      { source: 'spot' },
      { source: 'perp' },
      { source: 'perp', basis: 'mark' as const },
      { source: 'spot', basis: 'index' as const },
    ]) {
      const where = `${tr.source}${tr.basis ? `+${tr.basis}` : ''}`;
      expect(tipOf(tr), where).toBeTypeOf('string');
      // Same leg: name and explanation come from the same source id
      const id = optionSourceOfTrigger(tr) as string;
      expect(tipOf(tr), where).toBe(optionSourceTip(id));
      expect(labelOf(tr), where).toBe(optionSourceLabel(id));
    }
  });

  test('the three own sources of perp legs show no ⓘ (the option basis does not apply to the price of this contract)', () => {
    for (const source of ['last', 'mark', 'index'])
      expect(tipOf({ source }), source).toBeUndefined();
    // The same component serves both product lines: on a perp leg `mark` is
    // this contract's mark price, sharing a name but not a meaning with the
    // option side's retired "标的标记价" (underlying mark price); don't give it
    // the option sentence
    expect(labelOf({ source: 'mark' })).not.toBe(
      optionSourceLabel('perp_mark'),
    );
  });

  test('all four source dropdowns use TriggerSourceSelect (one component, which provides the descriptions)', async () => {
    const entries = [
      'apps/web/src/components/pro-order/plan-trigger-fields.tsx',
      'apps/web/src/components/tpsl/position-tpsl-rule-card.tsx',
      'apps/web/src/components/tpsl/template-form-v3-sheet.tsx',
    ];
    for (const rel of entries) {
      const code = strip(await read(rel));
      expect(
        /import\s*\{[^}]*TriggerSourceSelect[^}]*\}\s*from\s*'@\/components\/trigger-source-select'/.test(
          code,
        ),
        `${rel} 没有接 TriggerSourceSelect`,
      ).toBe(true);
      expect(code.includes('<TriggerSourceSelect'), rel).toBe(true);
    }
    // The component itself has a single definition (arrow form counts too,
    // #180)
    const defs: string[] = [];
    for await (const [rel, src] of webSources()) {
      const re =
        /(?:^|\n)(?:export\s+)?(?:function\s+TriggerSourceSelect\b|(?:const|let|var)\s+TriggerSourceSelect\s*(?::[^=]*)?=)/;
      if (re.test(strip(src))) defs.push(rel);
    }
    expect(defs).toEqual(['apps/web/src/components/trigger-source-select.tsx']);
  });

  /**
   * The permanent explanation line under the plan order dropdown must go — not
   * because of "one extra line": keeping it means the same sentence is
   * permanent in one entry point and hidden behind ⓘ in the other three, and
   * the next copy edit will inevitably change only one.
   */
  test('plan orders no longer print the tip permanently', async () => {
    const code = strip(
      await read('apps/web/src/components/pro-order/plan-trigger-fields.tsx'),
    );
    expect(code).not.toMatch(/\{\s*active\.tip\s*\}/);
    expect(code).not.toMatch(/\.find\(\(s\) => s\.id === source\)/);
  });
});
