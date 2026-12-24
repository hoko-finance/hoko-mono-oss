import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

/**
 * Vela (`@luxalgo/vela`, Apache-2.0) license boundaries, locked in code
 * (#940, Discussion #938):
 *
 * 1. **`@luxalgo/vela-pinets` must never be added**: AGPL-3.0, incompatible
 *    with ELv2, and the hosted edition would also trigger AGPL's network
 *    clause. Not allowed anywhere, not even in `cloud/`.
 * 2. **Pro packages (paid license) only inside `cloud/`**: the criterion is
 *    "any package under `@luxalgo/` other than `vela` itself" — we've never
 *    installed Pro and can't verify its package names, so it's an allowlist,
 *    not a denylist.
 * 3. **Vela's bundled market data providers** (`@luxalgo/vela/providers/*`)
 *    are part of the Apache-2.0 core with no terms of their own: the
 *    browser reads the exchange's public API directly (#2270, correcting
 *    Discussion #938, whose "may not be redistributed" was LuxAlgo's own
 *    licensed site data). Not a license rule but a product one, kept here
 *    because this is where imports are scanned: only the view-only
 *    「行情」 page's venue list (`lib/markets/venues.ts`) and hosted code
 *    under `cloud/` use them. Every trading chart goes through
 *    lib/vela/provider.ts — its candles must be the venue and environment
 *    (live / demo) the order goes to.
 * 4. **Pinned version** (no `^` / `~`): the project is young and NOTICE terms
 *    may change between versions, so upgrades need a manual re-check — with a
 *    pinned version, an upgrade is always an explicit PR. Every workspace that
 *    depends on it (the web; the private repo's local screener, #2455) pins
 *    the **same** version: one LICENSE / NOTICE check covers them all.
 * 5. **Attribution must not simply be turned off**: NOTICE requires visible
 *    Vela attribution on every page showing a chart. Turning off the built-in
 *    watermark (`renderer.set('attribution', false)` etc.) is allowed only if
 *    the **same file** provides equivalent attribution ("Vela" + the project
 *    link velacharts.dev); likewise for hiding the watermark with CSS.
 * 6. **LICENSE and NOTICE ship with the build**: the two files under
 *    `apps/web/public/licenses/vela/` must be byte-identical to the installed
 *    version — upgrading without re-checking the new NOTICE turns this red.
 *
 * This test is exported with the source-available edition
 * (`oss:export --verify` runs it in the artifact too).
 */

const REPO = join(import.meta.dir, '..');
const SELF = relative(REPO, import.meta.path);
const SCAN_ROOTS = ['apps', 'packages', 'scripts', 'tests'];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dev-dist',
  '.git',
  '.turbo',
  'drizzle',
]);

/**
 * Static assets aren't source (in the private repo the whole TradingView
 * library lives under apps/web/public; scanning it is pure waste) — except a
 * `public/` that is a page's source: an index.html with .ts beside it, which
 * Bun's HTML import bundles (the private repo's screener draws Vela charts
 * from there, #2455). Skipping it would leave that code unchecked.
 */
function isPageSource(dir: string): boolean {
  const names = readdirSync(dir);
  return (
    names.includes('index.html') &&
    names.some((n) => /\.tsx?$/.test(n) && !n.endsWith('.d.ts'))
  );
}
const CODE_EXT = /\.(?:[cm]?[jt]sx?|css|html)$/;

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'public' || isPageSource(p)) walk(p, out);
    } else out.push(p);
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((r) => walk(join(REPO, r)))
  .map((p) => relative(REPO, p))
  .filter((f) => f !== SELF);

/**
 * The path has a `cloud` segment: the home directory for hosted code (removed
 * wholesale on export)
 */
const inCloud = (file: string) => file.split(/[\\/]/).includes('cloud');

/** The view-only 「行情」 page's venue list (rule 3) */
const isMarketsVenues = (file: string) =>
  file.replace(/\\/g, '/').endsWith('apps/web/src/lib/markets/venues.ts');

/**
 * Whether an `@luxalgo/…` specifier is allowed in this file; returns
 * undefined if so, otherwise the reason
 */
function luxalgoViolation(spec: string, file: string): string | undefined {
  if (!spec.startsWith('@luxalgo/')) return undefined;
  const [, pkg = '', ...sub] = spec.split('/');
  if (pkg === 'vela-pinets' || pkg.startsWith('vela-pinets')) {
    return 'vela-pinets 是 AGPL-3.0，与 ELv2 不兼容，任何地方都不许引入';
  }
  if (pkg !== 'vela') {
    return inCloud(file)
      ? undefined
      : `${spec} 不是 Vela 开源核心（Pro 等付费包只能放在 cloud/ 里）`;
  }
  if (sub[0] === 'providers') {
    if (inCloud(file) || isMarketsVenues(file)) return undefined;
    return 'Vela 自带的行情源只给「行情」页的交易所列表（lib/markets/venues.ts）用；交易图表的 K 线必须是下单那个所、那个环境的价，走 lib/vela/provider.ts';
  }
  return undefined;
}

const SPEC_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](@luxalgo\/[^'"]+)['"]/g;

function importViolations(src: string, file: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(SPEC_RE)) {
    const why = luxalgoViolation(m[1] ?? '', file);
    if (why) out.push(`${file}: ${m[1]} — ${why}`);
  }
  return out;
}

/**
 * Ways of turning off / hiding the Vela attribution. If the second argument
 * of `renderer.set('attribution', x)` is a string, it's "replace with a custom
 * attribution" — which depends on its content, so equivalent attribution in
 * the same file is required as well.
 */
const ATTRIBUTION_OFF = [
  // `!1` / `void 0`: the minified spellings of false / undefined. The public
  // editions ship lib/vela as minified .js (#1941) and this check runs there
  // on the compiled files.
  /['"]attribution['"]\s*,\s*(?:false|!1|0|null|undefined|void 0|['"`])/,
  /\battribution\s*:\s*(?:false|!1|0|null|void 0|''|"")/,
  // CSS rules: besides display / visibility / opacity, shrinking to 0,
  // clipping and transparent text also hide it
  /vela-attr[\w-]*[^{]*\{[^}]*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d])|font-size\s*:\s*0(?![.\d])|(?:width|height|max-width|max-height)\s*:\s*0(?![.\d])|clip(?:-path)?\s*:|transform\s*:\s*scale\(\s*0(?![.\d])|color\s*:\s*transparent)/,
  // Tailwind arbitrary variants written in className, like
  // `[&_.vela-attribution]:hidden`
  /\[&[^\]]*vela-attr[^\]]*\]:!?(?:hidden|invisible|opacity-0|sr-only|size-0|w-0|h-0|scale-0|text-transparent|text-\[0)/,
  // Removing it from the DOM at runtime:
  // querySelector('.vela-attribution')?.remove() / .style.display = 'none'
  /vela-attr[\w-]*['"`][^;\n]*\)\s*\??\.\s*(?:remove\s*\(|style\s*\.\s*(?:display|visibility|opacity))/,
];
/**
 * Equivalent attribution: the name "Vela" + the project link (the one given
 * in NOTICE)
 */
const EQUIVALENT_ATTRIBUTION =
  /Vela[\s\S]*velacharts\.dev|velacharts\.dev[\s\S]*Vela/;

function attributionViolation(src: string, file: string): string | undefined {
  if (!ATTRIBUTION_OFF.some((re) => re.test(src))) return undefined;
  if (EQUIVALENT_ATTRIBUTION.test(src)) return undefined;
  return `${file}: 关掉了 Vela 署名水印，却没在同一处放等价署名（「Vela」+ https://velacharts.dev）——NOTICE 不允许`;
}

describe('the check itself (validated against constructed source, so a broken scan cannot stay green forever)', () => {
  test('a public/ of static assets is skipped, a page-source public/ (index.html + .ts) is scanned', () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-license-'));
    try {
      const assets = join(root, 'assets');
      mkdirSync(assets);
      writeFileSync(join(assets, 'index.html'), '');
      writeFileSync(join(assets, 'lib.d.ts'), '');
      writeFileSync(join(assets, 'boot.js'), '');
      expect(isPageSource(assets)).toBe(false);
      const page = join(root, 'page');
      mkdirSync(page);
      writeFileSync(join(page, 'index.html'), '');
      writeFileSync(join(page, 'chart.ts'), '');
      expect(isPageSource(page)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('importing vela-pinets fails, in cloud/ too', () => {
    const src = `import { PineTS } from '@luxalgo/vela-pinets';`;
    expect(importViolations(src, 'apps/web/src/lib/x.ts')).toHaveLength(1);
    expect(importViolations(src, 'apps/web/src/cloud/x.ts')).toHaveLength(1);
    expect(
      importViolations(`await import('@luxalgo/vela-pinets/x')`, 'a.ts'),
    ).toHaveLength(1);
  });

  test('Pro / unknown @luxalgo packages are allowed only in cloud/', () => {
    const src = `import { Footprint } from '@luxalgo/vela-pro';`;
    expect(importViolations(src, 'apps/web/src/lib/x.ts')).toHaveLength(1);
    expect(importViolations(src, 'apps/web/src/cloud/x.ts')).toHaveLength(0);
  });

  test('a bundled market data source fails outside the Markets venue list and cloud/; subpaths of the open-source core pass', () => {
    expect(
      importViolations(
        `import { BinanceProvider } from '@luxalgo/vela/providers/binance';`,
        'a.ts',
      ),
    ).toHaveLength(1);
    expect(
      importViolations(
        `import { BinanceProvider } from '@luxalgo/vela/providers/binance';`,
        'apps/web/src/lib/markets/venues.ts',
      ),
    ).toHaveLength(0);
    expect(
      importViolations(
        `import { BinanceProvider } from '@luxalgo/vela/providers/binance';`,
        'apps/web/src/lib/vela/perp-vela-chart.tsx',
      ),
    ).toHaveLength(1);
    expect(
      importViolations(
        `import { BinanceProvider } from '@luxalgo/vela/providers/binance';`,
        'apps/web/src/cloud/components/x.tsx',
      ),
    ).toHaveLength(0);
    expect(
      importViolations(
        `import { Vela } from '@luxalgo/vela';\nimport { VelaWorkspace } from '@luxalgo/vela/workspace';\nimport type { X } from "@luxalgo/vela/plugin";`,
        'a.ts',
      ),
    ).toHaveLength(0);
  });

  test('disabling the watermark in source fails; passes when the same file carries equivalent attribution', () => {
    expect(
      attributionViolation(`chart.renderer.set('attribution', false);`, 'a'),
    ).toBeDefined();
    expect(
      attributionViolation(`new Vela(el, { attribution: false })`, 'a'),
    ).toBeDefined();
    // minified (the public editions' compiled lib/vela)
    expect(
      attributionViolation(`t.renderer.set("attribution",!1)`, 'a.js'),
    ).toBeDefined();
    expect(
      attributionViolation(`new Vela(e,{attribution:!1})`, 'a.js'),
    ).toBeDefined();
    expect(
      attributionViolation(`.vela-attribution { display: none; }`, 'a.css'),
    ).toBeDefined();
    expect(
      attributionViolation(
        `chart.renderer.set('attribution', '<a href="x">Hoko</a>');`,
        'a',
      ),
    ).toBeDefined();
    expect(
      attributionViolation(
        `chart.renderer.set('attribution', false);\n<a href="https://velacharts.dev">Charts by Vela</a>`,
        'a',
      ),
    ).toBeUndefined();
    // Restyling and repositioning are explicitly allowed by NOTICE
    expect(
      attributionViolation(
        `.vela-attribution { opacity: 0.6; left: 8px }`,
        'a',
      ),
    ).toBeUndefined();
  });

  test('other hiding tricks fail too: shrinking to 0, clipping, Tailwind arbitrary variants, removing the DOM at runtime', () => {
    for (const src of [
      `.vela-attribution { font-size: 0 }`,
      `.vela-attribution { width: 0; overflow: hidden }`,
      `.vela-attribution { clip-path: inset(50%) }`,
      `.vela-attribution { transform: scale(0) }`,
      `.vela-attr-wordmark { color: transparent }`,
      `<div className='absolute inset-0 [&_.vela-attribution]:hidden' />`,
      `<div className="[&_.vela-attribution]:!opacity-0" />`,
      `box.querySelector('.vela-attribution')?.remove();`,
      `el.querySelector(".vela-attribution").style.display = 'none';`,
    ]) {
      expect(attributionViolation(src, 'a')).toBeDefined();
    }
    // Restyling and repositioning are allowed (NOTICE only requires
    // visibility)
    for (const src of [
      `.vela-attribution { left: auto; right: 8px; bottom: 4px }`,
      `<div className='[&_.vela-attribution]:bottom-2' />`,
      `.vela-attribution { font-size: 0.75rem }`,
    ]) {
      expect(attributionViolation(src, 'a')).toBeUndefined();
    }
  });
});

describe('actual code in the repo', () => {
  test('no import of banned @luxalgo packages / bundled market data sources', () => {
    const bad = files
      .filter((f) => CODE_EXT.test(f))
      .flatMap((f) => importViolations(readFileSync(join(REPO, f), 'utf8'), f));
    expect(bad).toEqual([]);
  });

  test('no bare disabling of the Vela attribution', () => {
    const bad = files
      .filter((f) => CODE_EXT.test(f))
      .map((f) => attributionViolation(readFileSync(join(REPO, f), 'utf8'), f))
      .filter(Boolean);
    expect(bad).toEqual([]);
  });

  test('package.json: no banned packages as dependencies, @luxalgo/vela pinned to one exact version everywhere', () => {
    const manifests = [
      'package.json',
      ...files.filter((f) => f.endsWith('/package.json')),
    ];
    const bad: string[] = [];
    const velaPins = new Set<string>();
    for (const f of manifests) {
      const pkg = JSON.parse(readFileSync(join(REPO, f), 'utf8')) as Record<
        string,
        unknown
      >;
      for (const field of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]) {
        const deps = (pkg[field] ?? {}) as Record<string, string>;
        for (const [name, range] of Object.entries(deps)) {
          const why = luxalgoViolation(name, f);
          if (why) bad.push(`${f} ${field}.${name} — ${why}`);
          if (name === '@luxalgo/vela') {
            velaPins.add(range);
            if (!/^\d+\.\d+\.\d+$/.test(range)) {
              bad.push(
                `${f} ${field}.@luxalgo/vela = "${range}"：要锁精确版本（升级须重新核对 LICENSE / NOTICE）`,
              );
            }
          }
        }
      }
    }
    expect(bad).toEqual([]);
    // at least the web's; more than one version = two NOTICEs to check
    expect([...velaPins]).toHaveLength(1);
  });

  test('no vela-pinets in the lockfile (guards against it coming in transitively)', () => {
    const lock = readFileSync(join(REPO, 'bun.lock'), 'utf8');
    expect(lock.includes('@luxalgo/vela-pinets')).toBe(false);
  });

  test('the LICENSE / NOTICE shipped with the build are byte-identical to the installed version', () => {
    const installed = join(REPO, 'apps/web/node_modules/@luxalgo/vela');
    const shipped = join(REPO, 'apps/web/public/licenses/vela');
    for (const name of ['LICENSE', 'NOTICE']) {
      const a = readFileSync(join(installed, name), 'utf8');
      const b = readFileSync(join(shipped, name), 'utf8');
      // Mismatch = the version was upgraded and NOTICE changed: read the new
      // terms, then copy the files over
      expect(b).toBe(a);
    }
    expect(readFileSync(join(shipped, 'NOTICE'), 'utf8')).toContain(
      'ATTRIBUTION REQUIREMENT',
    );
  });
});
