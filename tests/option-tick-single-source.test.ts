/**
 * "Which tick tier applies at this price": **the four consumers must share
 * one source** (#180).
 *
 * This decides the order price finally sent to the exchange: one tier too
 * fine = a price rejected with 51006 / `-32602 must conform to tick size`;
 * one tier too coarse = the "将自动调整为 X" (will be adjusted to X) the user
 * sees in the dialog is off by one tier from where it actually lands (#178
 * fixed the latter). The four used to be independent twin implementations
 * whose only guard was the line "change one, check the other three" in each
 * comment — comments can't hold back drift; this test does.
 *
 * Two layers of checks:
 * 1. **Behavior**: the same tier table expressed in four native shapes,
 *    swept over prices, equal point by point across all four.
 * 2. **Source**: all four functions still exist and really read the tier
 *    table (not equal merely because all fall back to the base tick).
 *    Without layer 2, deleting the tier logic from any one copy would
 *    quietly turn layer 1 into an always-true check.
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { optionPriceTick } from '../apps/api/src/lib/option-order';
import { optionPriceStep } from '../apps/web/src/lib/option-tick';
import {
  type DeribitInstMeta,
  deribitTickFor,
} from '../packages/exchange-adapters/src/adapters/deribit/map';
import {
  type OkxInstMeta,
  priceTickSz,
} from '../packages/exchange-adapters/src/adapters/okx/rest-private';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

const API = 'apps/api/src/lib/option-order.ts';
const WEB = 'apps/web/src/lib/option-tick.ts';
const OKX = 'packages/exchange-adapters/src/adapters/okx/rest-private.ts';
const DERIBIT = 'packages/exchange-adapters/src/adapters/deribit/map.ts';
const CORE = 'packages/schemas/src/option-tick.ts';

/**
 * The real two tiers of OKX `BTC-USD` coin-margined options (measured
 * 2026-09-16): premium <0.005 uses 0.0001, ≥0.005 uses 0.0005. All four
 * native shapes express the same table.
 */
const BASE = 0.0001;
/**
 * OKX: a `[minPx, maxPx)` range table, on the private client's instrument
 * metadata
 */
const okxMeta: OkxInstMeta = {
  multiplier: '0.01',
  lotSz: '1',
  minSz: '1',
  tickSz: '0.0001',
  tickBands: [
    { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
    { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
  ],
};
/** Deribit: `tick_size_steps`, snake_case + number */
const deribitMeta: DeribitInstMeta = {
  tickSize: 0.0001,
  tickSizeSteps: [{ above_price: 0.005, tick_size: 0.0005 }],
  minTradeAmount: 0.1,
};
/** api: trading rules of the unified model, converted to number */
const apiMeta = {
  tickSize: 0.0001,
  tickSizeSteps: [{ abovePrice: 0.005, tickSize: 0.0005 }],
};
/** web: `InstrumentMeta`'s decimal strings as is */
const webMeta = {
  tickSize: '0.0001',
  tickSizeSteps: [{ abovePrice: '0.005', tickSize: '0.0005' }],
};

/**
 * The tick each of the four gives at that price, converted to number for
 * point-by-point comparison
 */
function allFour(price: number): Record<string, number> {
  return {
    api: optionPriceTick(apiMeta, price),
    web: optionPriceStep(webMeta, price, BASE),
    okx: Number(priceTickSz(okxMeta, String(price))),
    deribit: deribitTickFor(deribitMeta, price),
  };
}

describe('the four tick-band resolvers are equal point by point', () => {
  /**
   * One step either side of the tier threshold (0.005), spanning two orders
   * of magnitude, plus several "price can't be read" shapes (a market order
   * on OKX is `px=-1`; NaN comes from a half-typed number by the user).
   */
  const prices = [
    0,
    0.00005,
    0.0001,
    0.001,
    0.0049,
    0.00499,
    0.005,
    0.00501,
    0.0155,
    0.02,
    1,
    12345,
    99999999,
    -1,
    Number.NaN,
  ];

  for (const px of prices) {
    test(`px=${px}`, () => {
      const got = allFour(px);
      const [first, ...rest] = Object.values(got);
      for (const v of rest) expect(v).toBe(first as number);
    });
  }

  /**
   * The check must not be a no-op: the equality above could also come from
   * all four **ignoring** the tier table and falling back to the base tick.
   * This pins the real values — the fine tier below the threshold, the coarse
   * tier above it (threshold included).
   */
  test('bands actually take effect (not equal only because all four fall back to the base tick)', () => {
    expect(allFour(0.0049)).toEqual({
      api: BASE,
      web: BASE,
      okx: BASE,
      deribit: BASE,
    });
    expect(allFour(0.005)).toEqual({
      api: 0.0005,
      web: 0.0005,
      okx: 0.0005,
      deribit: 0.0005,
    });
    expect(allFour(0.02)).toEqual({
      api: 0.0005,
      web: 0.0005,
      okx: 0.0005,
      deribit: 0.0005,
    });
  });

  /**
   * Recurrence check (the one dug up in the PR #189 review): if OKX's range
   * table doesn't start its lowest tier at 0, the two readings "match by
   * range" and "take the coarser by abovePrice" diverge on the
   * `px < lowest minPx` segment — unless normalization fills in the lower
   * bound, that segment falls back to the base tick, **finer** than the
   * exchange allows, and earns a 51006. All four must agree, and the answer
   * must equal what the range reading gives (0.0005, not 0.0001).
   */
  test('when the lowest band does not start at 0, all four still agree (and not on the finer side)', () => {
    const bands = [
      { minPx: '0.1', maxPx: '1', tickSz: '0.0005' },
      { minPx: '1', maxPx: '100', tickSz: '0.001' },
    ];
    const okx: OkxInstMeta = { ...okxMeta, tickSz: '0.0001', tickBands: bands };
    // The unified-model side gets exactly the normalized table
    // (mapOptionInstrument goes through the same function)
    const unified = [
      { abovePrice: '0', tickSize: '0.0005' },
      { abovePrice: '1', tickSize: '0.001' },
    ];
    const api = {
      tickSize: 0.0001,
      tickSizeSteps: unified.map((u) => ({
        abovePrice: Number(u.abovePrice),
        tickSize: Number(u.tickSize),
      })),
    };
    const deribit: DeribitInstMeta = {
      tickSize: 0.0001,
      tickSizeSteps: unified.map((u) => ({
        above_price: Number(u.abovePrice),
        tick_size: Number(u.tickSize),
      })),
      minTradeAmount: 0.1,
    };
    for (const px of [0.05, 0.1, 0.5, 2]) {
      const want = px >= 1 ? 0.001 : 0.0005;
      expect(Number(priceTickSz(okx, String(px)))).toBe(want);
      expect(optionPriceTick(api, px)).toBe(want);
      expect(
        optionPriceStep(
          { tickSize: '0.0001', tickSizeSteps: unified },
          px,
          BASE,
        ),
      ).toBe(want);
      expect(deribitTickFor(deribit, px)).toBe(want);
    }
  });

  test('without a band table all four fall back to the base tick', () => {
    const { tickBands: _none, ...bareOkx } = okxMeta;
    expect(optionPriceTick({ ...apiMeta, tickSizeSteps: [] }, 0.02)).toBe(BASE);
    expect(optionPriceStep({ tickSize: '0.0001' }, 0.02, BASE)).toBe(BASE);
    expect(Number(priceTickSz(bareOkx, '0.02'))).toBe(BASE);
    expect(deribitTickFor({ ...deribitMeta, tickSizeSteps: [] }, 0.02)).toBe(
      BASE,
    );
  });
});

/**
 * Source layer: the comment line "change one, check the other three" has
 * been replaced by a genuinely single implementation; this guards against it
 * being quietly turned back into four copies. Comments are stripped before
 * searching for code — function names referenced in comments are common
 * (this file has some above).
 */
describe('all four still exist and all use the same band resolver', () => {
  const strip = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /**
   * Function body: from the declaration to the next top-level declaration.
   *
   * Both declaration and arrow forms must be recognized — a check that only
   * looks for `function NAME` goes completely blind once it becomes
   * `const NAME = () => {}`, and this test would turn into "not found, so it
   * passes".
   */
  function bodyOf(src: string, name: string): string {
    const code = strip(src);
    const decl = new RegExp(
      `(?:^|\\n)(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*(?::[^=]*)?=)`,
    );
    const m = decl.exec(code);
    expect(m, `${name} 不见了（改名或被删）`).not.toBeNull();
    const from = (m?.index ?? 0) + (m?.[0].length ?? 0);
    const rest = code.slice(from);
    const end = rest.search(
      /\n(?:export|const|let|var|function|interface|type|class|async)\b/,
    );
    return end < 0 ? rest : rest.slice(0, end);
  }

  test('optionPriceTick in api', async () => {
    expect(bodyOf(await read(API), 'optionPriceTick')).toContain(
      'optionTickStepIndex(',
    );
  });

  test('priceTickSz in okx (the range table is normalized first, then goes through the same one)', async () => {
    const body = bodyOf(await read(OKX), 'priceTickSz');
    expect(body).toContain('tickBandsToSteps(');
    expect(body).toContain('optionTickStepIndex(');
  });

  test('deribitTickFor in deribit', async () => {
    expect(bodyOf(await read(DERIBIT), 'deribitTickFor')).toContain(
      'optionTickStepIndex(',
    );
  });

  /**
   * The web copy has one more layer: two exports (this tier / one tier
   * below) share the private stepFor, and the tier table is read only once,
   * in stepFor. All three names must still exist — lose any one and the "one
   * tier below" semantics has no carrier (at the threshold price it goes to
   * the finer tier; see the comment on optionPriceStepBelow).
   */
  test('optionPriceStep / optionPriceStepBelow in web', async () => {
    const src = await read(WEB);
    expect(bodyOf(src, 'stepFor')).toContain('optionTickStepIndex(');
    for (const name of ['optionPriceStep', 'optionPriceStepBelow']) {
      expect(bodyOf(src, name)).toContain('stepFor(');
    }
  });

  test('all four take this implementation from @hoko/schemas (not each copying a same-named one)', async () => {
    for (const rel of [API, WEB, OKX, DERIBIT]) {
      const code = strip(await read(rel));
      const imported =
        /import\s*\{[^}]*\boptionTickStepIndex\b[^}]*\}\s*from\s*'@hoko\/schemas'/s.test(
          code,
        );
      expect(imported, `${rel} 没有从 @hoko/schemas 导入`).toBe(true);
    }
  });

  /**
   * A repo-wide scan, not just the four files above: what this must block is
   * precisely "someone wrote another copy in a fifth place"; watching only
   * the known four assumes there is no fifth, which is circular reasoning.
   */
  test('the core has a single definition (repo-wide scan, nobody started another of the same name)', async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const glob = new Bun.Glob('{apps,packages,tests}/**/*.{ts,tsx}');
    const defs: string[] = [];
    let scanned = 0;
    for await (const rel of glob.scan({ cwd: root })) {
      if (rel.includes('node_modules')) continue;
      scanned++;
      const src = await Bun.file(`${root}${rel}`).text();
      // Cheap substring check first; the vast majority of files contain none
      // of it
      if (!src.includes('optionTickStepIndex')) continue;
      if (
        /(?:function\s+optionTickStepIndex\b|(?:const|let|var)\s+optionTickStepIndex\s*(?::[^=]*)?=)/.test(
          strip(src),
        )
      ) {
        defs.push(rel);
      }
    }
    // Don't let a wrong glob silently shrink the scan scope to zero files
    expect(scanned).toBeGreaterThan(200);
    expect(defs).toEqual([CORE]);
  });
});
