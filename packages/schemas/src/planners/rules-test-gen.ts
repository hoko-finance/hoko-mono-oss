import type { OptionTriggerPriceSource } from '../option-source';
import type {
  PerpRuleBasis,
  PerpRuleSide,
  PerpTpslRule,
} from '../rules-schema';
import type { OptionTpslRule } from '../rules-shape';

/**
 * Deterministic generator and value domains for the #1491 planner suite
 * (`rules.test.ts`) and the suites that pin what the rule-list readers
 * produce (#1619). Not a test file itself: importing a `*.test.ts` would
 * register its tests twice.
 */

export function rng(seed: number) {
  let s = seed;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T =>
    xs[Math.floor(rnd() * xs.length)] as T;
  const maybe = <T>(p: number, v: () => T): T | undefined =>
    rnd() < p ? v() : undefined;
  return { rnd, pick, maybe };
}
export type Rng = ReturnType<typeof rng>;

export const OPTION_SOURCES: readonly OptionTriggerPriceSource[] = [
  'premium',
  'premium',
  'premium_last',
  'underlying',
  'spot',
  'perp',
  'perp_mark',
];

// Absolute prices on both option axes (premium ~0.05 / 120, underlying ~90k)
export const OPTION_PRICES = [
  '0.01',
  '0.04',
  '0.08',
  '0.12',
  '100',
  '150',
  '85000',
  '95000',
];

// ---------- rule lists ----------

export const PCT = [
  '0.05',
  '0.5',
  '1',
  '2',
  '3',
  '5',
  '10',
  '20',
  '50',
  '99',
  '100',
  '150',
];
export const RATIO = ['10', '25', '30', '50', '60', '100', '100.0'];

export function genRule(
  g: Rng,
  prices: readonly string[],
  sideBias?: PerpRuleSide,
): PerpTpslRule {
  const side = sideBias ?? g.pick(['tp', 'sl'] as const);
  const kind = g.pick(['fixed', 'fixed', 'fixed', 'trailing', 'breakeven']);
  if (kind === 'breakeven') return { kind: 'breakeven', side: 'sl' };
  if (kind === 'trailing') {
    const act = g.maybe(0.85, () => g.pick(['0.5', '2', '5', '30', '150']));
    return {
      kind: 'trailing',
      side,
      actBasis: g.pick(['change', 'change', 'roi', 'pnl'] as const),
      ...(act !== undefined ? { act } : {}),
      cbMode: g.pick(['ratio', 'ratio', 'spread'] as const),
      cb: g.pick(['0.5', '1', '5', '30', '99', '100', '150', '300', '5000']),
      ratio: g.pick(['30', '50', '100', '100', '100']),
    };
  }
  const basis: PerpRuleBasis = g.pick([
    'change',
    'change',
    'change',
    'roi',
    'pnl',
    'price',
  ] as const);
  const exec = g.pick(['market', 'market', 'limit'] as const);
  const offsetPct = g.maybe(0.5, () =>
    g.pick(['0', '0.5', '5', '-3', '150', '5.0']),
  );
  return {
    kind: 'fixed',
    side,
    basis,
    value: basis === 'price' ? g.pick(prices) : g.pick(PCT),
    ratio: g.pick(RATIO),
    exec,
    ...(offsetPct !== undefined ? { offsetPct } : {}),
  };
}

export function genRules(g: Rng, prices: readonly string[]): PerpTpslRule[] {
  // Mostly short lists; sometimes a long one-sided list to reach the
  // stage cap (too_many_stages)
  if (g.rnd() < 0.04) {
    const side = g.pick(['tp', 'sl'] as const);
    return Array.from({ length: 7 + Math.floor(g.rnd() * 2) }, (_, i) => ({
      kind: 'fixed' as const,
      side,
      basis: 'change' as const,
      value: String(i + 1),
      ratio: '10',
      exec: 'market' as const,
    }));
  }
  return Array.from({ length: 1 + Math.floor(g.rnd() * 5) }, () =>
    genRule(g, prices),
  );
}

/**
 * An option rule list as stored: each non-breakeven rule carries a source.
 * Mostly one source per side (what the save gate accepts), sometimes a
 * stray one, so the readers' handling of a dirty list is pinned too.
 */
export function genOptionRules(g: Rng): OptionTpslRule[] {
  const side = { tp: g.pick(OPTION_SOURCES), sl: g.pick(OPTION_SOURCES) };
  const omit = g.rnd() < 0.15;
  return genRules(g, OPTION_PRICES).map((r): OptionTpslRule => {
    if (r.kind === 'breakeven') return r;
    if (omit && side[r.side] === 'premium') return r;
    const source = g.rnd() < 0.06 ? g.pick(OPTION_SOURCES) : side[r.side];
    return { ...r, source };
  });
}

/** Perp absolute prices: perp templates refuse them, the readers still see them */
export const PERP_PRICES = ['84000', '90000', '100'];

/**
 * One digest per `chunk` cases of `one`'s JSON output: a change anywhere in
 * the output flips its chunk, and the chunk index narrows the hunt
 */
export function digestCases<T>(
  seed: number,
  n: number,
  chunk: number,
  one: (g: Rng, i: number) => T,
): string[] {
  const g = rng(seed);
  const out: string[] = [];
  let h = new Bun.CryptoHasher('sha256');
  for (let i = 0; i < n; i++) {
    h.update(JSON.stringify(one(g, i)) ?? 'undefined');
    h.update('\n');
    if ((i + 1) % chunk === 0) {
      out.push(h.digest('hex').slice(0, 16));
      h = new Bun.CryptoHasher('sha256');
    }
  }
  return out;
}

/** Async twin of `digestCases` (cases run one at a time, in order) */
export async function digestCasesAsync<T>(
  seed: number,
  n: number,
  chunk: number,
  one: (g: Rng, i: number) => Promise<T>,
): Promise<string[]> {
  const g = rng(seed);
  const out: string[] = [];
  let h = new Bun.CryptoHasher('sha256');
  for (let i = 0; i < n; i++) {
    h.update(JSON.stringify(await one(g, i)) ?? 'undefined');
    h.update('\n');
    if ((i + 1) % chunk === 0) {
      out.push(h.digest('hex').slice(0, 16));
      h = new Bun.CryptoHasher('sha256');
    }
  }
  return out;
}

/**
 * Half the time, tidies a generated list into what the per-rule checks
 * accept (offsets only on limit rules and in range, ratio callbacks in
 * range), so the readers' pins mostly see lists that reach the shape
 * verdict instead of stopping at a per-rule issue
 */
export function tidyRules<T extends PerpTpslRule>(g: Rng, rules: T[]): T[] {
  if (g.rnd() < 0.5) return rules;
  return rules.map((r): T => {
    if (r.kind === 'fixed') {
      const { offsetPct: _drop, ...rest } = r;
      return (
        r.exec === 'limit' && g.rnd() < 0.6
          ? { ...rest, offsetPct: g.pick(['0', '0.5', '5']) }
          : rest
      ) as T;
    }
    if (r.kind === 'trailing' && r.cbMode === 'ratio')
      return { ...r, cb: g.pick(['0.5', '1', '5', '30']) };
    return r;
  });
}

/**
 * The readers' pin domain: half the planner suite's lists, half short tidy
 * ones (1–3 rules, at most one breakeven) that mostly pass the save gate —
 * the planner suite's lists are mostly refused, and a reader pinned only on
 * refusals pins little
 */
export function genReaderRules(
  g: Rng,
  prices: readonly string[],
): PerpTpslRule[] {
  if (g.rnd() < 0.5) return tidyRules(g, genRules(g, prices));
  const out: PerpTpslRule[] = [];
  const n = 1 + Math.floor(g.rnd() * 3);
  while (out.length < n) {
    const r = genRule(g, prices);
    if (r.kind === 'breakeven' && out.some((x) => x.kind === 'breakeven'))
      continue;
    out.push(r);
  }
  return tidyRules(g, out).map((r) =>
    r.kind === 'fixed' && r.exec !== 'limit'
      ? (({ offsetPct: _o, ...rest }) => rest)(r)
      : r,
  );
}

/** `genReaderRules` with a source per side (see `genOptionRules`) */
export function genReaderOptionRules(g: Rng): OptionTpslRule[] {
  const side = { tp: g.pick(OPTION_SOURCES), sl: g.pick(OPTION_SOURCES) };
  return genReaderRules(g, OPTION_PRICES).map((r): OptionTpslRule => {
    if (r.kind === 'breakeven') return r;
    const source = g.rnd() < 0.04 ? g.pick(OPTION_SOURCES) : side[r.side];
    // ROE / PnL bases are perp-only: mostly folded to change so the option
    // readers see plannable lists
    const fold = g.rnd() < 0.85;
    if (r.kind === 'fixed' && fold && (r.basis === 'roi' || r.basis === 'pnl'))
      return { ...r, basis: 'change', source };
    if (r.kind === 'trailing' && fold)
      return { ...r, actBasis: 'change', source };
    return { ...r, source };
  });
}
