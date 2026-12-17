import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  optionUnderlyingsOf,
  PAPER_ONLY_BUILD,
  TRADE_MODE_QUERY_PARAM,
} from '@hoko/schemas';
import { t } from '../i18n';
import {
  applyTradeModeSwitch,
  CAN_SWITCH_TRADE_MODE,
  canSwitchTradeMode,
  DECLARED_SERVICES,
  effectiveServices,
  IS_PAPER_HOST,
  IS_PAPER_MODE,
  IS_PAPER_ON_LIVE_HOST,
  liveLinkTargetProps,
  MISSING_SERVICE,
  missingServiceFor,
  modeScopedKey,
  PAPER_STORAGE_PREFIX,
  resolvePaperHost,
  resolveTradeMode,
  selfHostedSwitchOpen,
  TRADE_MODE,
  TRADE_MODE_KEY,
  type TradeMode,
} from './paper-mode';
import { productBrand } from './product-brand';
import type { DeclaredServices } from './runtime-config';

/**
 * Trading mode (epic #2346, #2347): the live host can be switched into
 * paper in place; the paper host and the paper-only build can't.
 */
describe('resolveTradeMode', () => {
  test('live host: only an exact `paper` flag switches it', () => {
    expect(resolveTradeMode(false, null)).toBe('live');
    expect(resolveTradeMode(false, 'live')).toBe('live');
    expect(resolveTradeMode(false, 'paper')).toBe('paper');
    // Garbled flags fail toward the mode everyone had before the switch
    for (const junk of ['', 'PAPER', ' paper', 'true', '1', '{}'])
      expect(resolveTradeMode(false, junk)).toBe('live');
  });

  test('paper host (and the paper-only build): paper whatever is stored', () => {
    for (const stored of [null, 'live', 'paper', 'junk'])
      expect(resolveTradeMode(true, stored)).toBe('paper');
  });

  test('only the live host can switch', () => {
    expect(canSwitchTradeMode(false)).toBe(true);
    expect(canSwitchTradeMode(true)).toBe(false);
  });

  test('this process: the paper-only build is fixed paper, else live', () => {
    // IS_PAPER_HOST includes PAPER_ONLY_BUILD (lib/paper-mode.ts)
    expect(IS_PAPER_HOST).toBe(PAPER_ONLY_BUILD);
    expect(IS_PAPER_MODE).toBe(PAPER_ONLY_BUILD);
    expect(TRADE_MODE).toBe(PAPER_ONLY_BUILD ? 'paper' : 'live');
    expect(CAN_SWITCH_TRADE_MODE).toBe(!PAPER_ONLY_BUILD);
    // Neither is a live host switched to paper: nothing gets a prefix
    expect(IS_PAPER_ON_LIVE_HOST).toBe(false);
  });
});

/**
 * Self-hosted `services` (#2375): the declaration replaces the hostname as
 * the input; undeclared keeps the hostname rules; the paper-only build
 * ignores it. services ∈ {undeclared, paper, live, both} × host ∈ {live,
 * paper} × paper-only build, each through the same three pure steps the
 * module constants are built from.
 */
describe('declared services: the matrix', () => {
  type Row = {
    paperHost: boolean;
    canSwitch: boolean;
    /** Mode with a stored `paper` flag (the one input that can differ) */
    flagged: TradeMode;
    unflagged: TradeMode;
    missing: 'live' | 'paper' | undefined;
    open: boolean;
  };
  function page(
    declared: DeclaredServices | undefined,
    hostname: string,
    paperOnly: boolean,
  ): Row {
    const services = effectiveServices(declared, paperOnly);
    const paperHost = resolvePaperHost(hostname, services, paperOnly);
    return {
      paperHost,
      canSwitch: canSwitchTradeMode(paperHost, services),
      flagged: resolveTradeMode(paperHost, 'paper', services),
      unflagged: resolveTradeMode(paperHost, null, services),
      missing: missingServiceFor(services),
      open: selfHostedSwitchOpen(services),
    };
  }
  const LIVE_SWITCHABLE: Row = {
    paperHost: false,
    canSwitch: true,
    flagged: 'paper',
    unflagged: 'live',
    missing: undefined,
    open: false,
  };
  const PAPER_FIXED: Row = {
    paperHost: true,
    canSwitch: false,
    flagged: 'paper',
    unflagged: 'paper',
    missing: undefined,
    open: false,
  };

  const LIVE = 'app.hoko.finance';
  const PAPER = 'paper.hoko.finance';
  const cases: [DeclaredServices | undefined, string, boolean, Row][] = [
    // Undeclared: exactly the hostname rules from before #2375
    [undefined, LIVE, false, LIVE_SWITCHABLE],
    [undefined, PAPER, false, PAPER_FIXED],
    // Only paper started: a paper host on any name, "live not started"
    ['paper', LIVE, false, { ...PAPER_FIXED, missing: 'live' }],
    ['paper', PAPER, false, { ...PAPER_FIXED, missing: 'live' }],
    // Only live: live on any name, a leftover paper flag unread
    ...[LIVE, PAPER].map((h): [DeclaredServices, string, boolean, Row] => [
      'live',
      h,
      false,
      {
        paperHost: false,
        canSwitch: false,
        flagged: 'live',
        unflagged: 'live',
        missing: 'paper',
        open: false,
      },
    ]),
    // Both: a live host that can switch, open to everyone signed in
    ['both', LIVE, false, { ...LIVE_SWITCHABLE, open: true }],
    ['both', PAPER, false, { ...LIVE_SWITCHABLE, open: true }],
  ];
  // The paper-only build: paper everywhere, whatever is declared, and no
  // notes (its behaviour must not change)
  for (const declared of [undefined, 'paper', 'live', 'both'] as const)
    for (const h of [LIVE, PAPER]) cases.push([declared, h, true, PAPER_FIXED]);

  test('services × host × paper-only build', () => {
    for (const [declared, host, paperOnly, want] of cases)
      expect({
        declared,
        host,
        paperOnly,
        ...page(declared, host, paperOnly),
      }).toEqual({ declared, host, paperOnly, ...want });
  });

  test('this process declares nothing', () => {
    expect(DECLARED_SERVICES).toBeUndefined();
    expect(MISSING_SERVICE).toBeUndefined();
  });
});

// 2026-12-16: a self-hosted copy with only paper started sends every link
// to the live terminal (Hoko's hosted one) to a new window, so the
// operator's own tab stays put; the hosted paper host keeps them in place
describe('liveLinkTargetProps', () => {
  test('only paper started: new window, no opener / referrer', () => {
    expect(liveLinkTargetProps('live')).toEqual({
      target: '_blank',
      rel: 'noopener noreferrer',
    });
  });

  test('anything else: in place', () => {
    expect(liveLinkTargetProps(undefined)).toEqual({});
    expect(liveLinkTargetProps('paper')).toEqual({});
  });

  test('this process declares nothing: in place', () => {
    expect(MISSING_SERVICE).toBeUndefined();
    expect(liveLinkTargetProps()).toEqual({});
  });
});

describe('modeScopedKey', () => {
  test('prefixed only in a switched paper page', () => {
    expect(PAPER_STORAGE_PREFIX).toBe('paper:');
    expect(modeScopedKey('hoko-trade-account', true)).toBe(
      'paper:hoko-trade-account',
    );
    expect(modeScopedKey('hoko-trade-account', false)).toBe(
      'hoko-trade-account',
    );
  });

  test('default here (live host unswitched, or paper-only): unchanged', () => {
    // The paper host / paper-only build keep their keys as today: their
    // origin's storage is paper-only already
    expect(modeScopedKey('hoko:tpsl-sound:played')).toBe(
      'hoko:tpsl-sound:played',
    );
  });

  // The inventory (PR #2347): account / position / order / wallet keys go
  // through the helper; a refactor that drops the wrapper would quietly
  // share a live account id with paper mode again
  test('the account-scoped keys are named through it', () => {
    const src = path.resolve(import.meta.dir, '..');
    const scoped: Record<string, string> = {
      'lib/trade-account-store.ts': 'hoko-trade-account',
      'lib/perp-orders.ts': 'hoko-perp-exchange',
      'lib/tpsl-sound.ts': 'hoko:tpsl-sound:played',
      'components/exchange-connection-alert.tsx':
        'hoko:exchange-alert-dismissed',
    };
    for (const [file, key] of Object.entries(scoped)) {
      const text = readFileSync(path.join(src, file), 'utf8');
      expect(text).toContain(`modeScopedKey('${key}')`);
      // …and nowhere bare
      expect(text.split(`'${key}'`).length - 1).toBe(1);
    }
  });
});

describe('applyTradeModeSwitch', () => {
  function env(over: { canSwitch?: boolean; current?: TradeMode } = {}) {
    const store = new Map<string, string>();
    let reloads = 0;
    return {
      store,
      reloads: () => reloads,
      env: {
        canSwitch: over.canSwitch ?? true,
        current: over.current ?? 'live',
        storage: {
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
        reload: () => {
          reloads += 1;
        },
      },
    };
  }

  test('live → paper: writes the flag, then reloads', () => {
    const e = env();
    expect(applyTradeModeSwitch('paper', e.env)).toBe(true);
    expect(e.store.get(TRADE_MODE_KEY)).toBe('paper');
    expect(e.reloads()).toBe(1);
  });

  test('paper → live: removes the flag (stored like never switched)', () => {
    const e = env({ current: 'paper' });
    e.store.set(TRADE_MODE_KEY, 'paper');
    expect(applyTradeModeSwitch('live', e.env)).toBe(true);
    expect(e.store.has(TRADE_MODE_KEY)).toBe(false);
    expect(e.reloads()).toBe(1);
  });

  test('already in that mode: nothing', () => {
    const e = env({ current: 'paper' });
    expect(applyTradeModeSwitch('paper', e.env)).toBe(false);
    expect(e.store.size).toBe(0);
    expect(e.reloads()).toBe(0);
  });

  test('paper host / paper-only build: nothing, either way', () => {
    for (const mode of ['live', 'paper'] as const) {
      const e = env({ canSwitch: false, current: 'paper' });
      expect(applyTradeModeSwitch(mode, e.env)).toBe(false);
      expect(e.store.size).toBe(0);
      expect(e.reloads()).toBe(0);
    }
  });

  test('flag not writable: no reload (it would come back the same)', () => {
    const e = env();
    let reloads = 0;
    const blocked = {
      ...e.env,
      storage: {
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {},
      },
      reload: () => {
        reloads += 1;
      },
    };
    expect(applyTradeModeSwitch('paper', blocked)).toBe(false);
    expect(reloads).toBe(0);
    expect(applyTradeModeSwitch('paper', { ...e.env, storage: null })).toBe(
      false,
    );
    expect(e.reloads()).toBe(0);
  });
});

/**
 * The mode is decided once at module evaluation, so the readers' module
 * constants (`HOST`, `BRAND`, defaults, storage names) can only be checked
 * in a fresh process per page load: each scenario runs a probe with a fake
 * `location` and `localStorage` installed before anything is imported.
 */
describe('module evaluation per page load', () => {
  const SRC = path.resolve(import.meta.dir, '..');
  const PROBE = `
const [src, hostname, seedJson, configJson] = process.argv.slice(2);
const store = new Map(Object.entries(JSON.parse(seedJson)));
Object.assign(globalThis, {
  window: globalThis,
  // What /config.js leaves behind (#2375); undefined = the placeholder
  __HOKO_CONFIG__: JSON.parse(configJson) ?? undefined,
  location: { hostname, reload() {} },
  localStorage: {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
    key: () => null,
    length: 0,
    clear: () => store.clear(),
  },
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const pm = await import(src + '/lib/paper-mode.ts');
const { BRAND } = await import(src + '/lib/product-brand.ts');
const env = await import(src + '/lib/trade-env-label.ts');
const ho = await import(src + '/lib/host-options.ts');
const tsl = await import(src + '/lib/trigger-source-labels.ts');
const tas = await import(src + '/lib/trade-account-store.ts');
const { HOST } = await import(src + '/host-edition.tsx');
// No extension: the source export compiles lib/vela/ to .js
// (scripts/oss-export/compile-vela.ts), so a .ts path is gone there (#2383)
const cp = await import(src + '/lib/vela/chart-persistence');
const ar = await import(src + '/lib/api-routing.ts');
const touched = [];
cp.scopedStore(
  {
    getItem: (k) => (touched.push(k), null),
    setItem: () => {},
    removeItem: () => {},
  },
  'did:x',
).getItem('hoko-vela-drawings:v2:live:BTC-USDT-PERP');
console.log(JSON.stringify({
  mode: pm.TRADE_MODE,
  paperHost: pm.IS_PAPER_HOST,
  canSwitch: pm.CAN_SWITCH_TRADE_MODE,
  scopedKey: pm.modeScopedKey('k'),
  hostPaper: HOST.paper,
  brandPaper: BRAND.paper,
  brandName: BRAND.name,
  brandAppIcon: BRAND.appIcon,
  brandInstallTitle: BRAND.installTitle,
  envLabel: env.tradeEnvLabel(false),
  envSuffix: env.tradeEnvSuffix(false),
  deribitUnderlyings: ho.hostOptionUnderlyings('deribit'),
  planSources: tsl.planTriggerSources().map((s) => s.id),
  defaultPlanSource: tsl.defaultPlanTriggerSource(),
  tradeAccountKey: tas.useTradeAccountStore.persist.getOptions().name,
  chartCacheKey: touched[0],
  missing: pm.MISSING_SERVICE ?? null,
  // Status bar mark (status-bar-brand.tsx) and 「（paper模式）」 (PaperModeTag)
  // both read BRAND: logo here, brandPaper above
  brandLogo: BRAND.logo,
  paperOnLiveHost: ar.PAGE_API_ROUTING.paperOnLiveHost,
  wsPath: ar.marketWsPath(ar.PAGE_API_ROUTING),
}));
`;

  async function probe(
    hostname: string,
    seed: Record<string, string>,
    config?: object,
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), 'paper-mode-probe-'));
    try {
      const file = path.join(dir, 'probe.mjs');
      writeFileSync(file, PROBE);
      const proc = Bun.spawn(
        [
          'bun',
          file,
          SRC,
          hostname,
          JSON.stringify(seed),
          JSON.stringify(config ?? null),
        ],
        { cwd: path.resolve(SRC, '..'), stdout: 'pipe', stderr: 'pipe' },
      );
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`probe failed (${code}):\n${err}`);
      return JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as Record<
        string,
        unknown
      >;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Every chart-states cache key is named by `scopedStore` (#2368) */
  const CHART_CACHE_KEY = 'hoko-vela:u:did:x:drawings:v2:live:BTC-USDT-PERP';

  const liveBrand = productBrand(false, t);
  const paperBrand = productBrand(true, t);

  const LIVE = {
    mode: 'live',
    paperHost: false,
    canSwitch: true,
    scopedKey: 'k',
    hostPaper: false,
    brandPaper: false,
    brandName: liveBrand.name,
    brandAppIcon: liveBrand.appIcon,
    brandInstallTitle: liveBrand.installTitle,
    envLabel: t('perp-quick-live'),
    envSuffix: '',
    deribitUnderlyings: optionUnderlyingsOf('deribit'),
    planSources: ['index', 'last', 'premium', 'premium_last'],
    defaultPlanSource: 'index',
    tradeAccountKey: 'hoko-trade-account',
    chartCacheKey: CHART_CACHE_KEY,
    missing: null,
    brandLogo: liveBrand.logo,
    paperOnLiveHost: false,
    wsPath: `/api/ws?${TRADE_MODE_QUERY_PARAM}=live`,
  };
  const PAPER_COMMON = {
    mode: 'paper',
    hostPaper: true,
    brandPaper: true,
    brandName: paperBrand.name,
    brandLogo: paperBrand.logo,
    missing: null,
    envLabel: t('paper-entry'),
    envSuffix: t('paper-confirm-suffix'),
    deribitUnderlyings: ['BTC', 'ETH'],
    planSources: ['premium', 'premium_last'],
    defaultPlanSource: 'premium',
  };
  /** Paper host, and any host of the paper-only build: exactly as today */
  const PAPER_HOST = {
    ...PAPER_COMMON,
    paperHost: true,
    canSwitch: false,
    scopedKey: 'k',
    brandAppIcon: paperBrand.appIcon,
    brandInstallTitle: paperBrand.installTitle,
    tradeAccountKey: 'hoko-trade-account',
    chartCacheKey: CHART_CACHE_KEY,
    // `/api` there is the paper api: nothing rewritten
    paperOnLiveHost: false,
    wsPath: `/api/ws?${TRADE_MODE_QUERY_PARAM}=paper`,
  };
  /** Live host switched to paper: paper surface, live install, `paper:` keys */
  const SWITCHED = {
    ...PAPER_COMMON,
    paperHost: false,
    canSwitch: true,
    scopedKey: 'paper:k',
    brandAppIcon: liveBrand.appIcon,
    brandInstallTitle: liveBrand.installTitle,
    tradeAccountKey: 'paper:hoko-trade-account',
    // #2368: chart-states follows the mode, so does its cache
    chartCacheKey: `paper:${CHART_CACHE_KEY}`,
    paperOnLiveHost: true,
    wsPath: `/api-paper/ws?${TRADE_MODE_QUERY_PARAM}=paper`,
  };

  // In the paper-only export every host is the paper host
  const onLiveHost = (e: object) => (PAPER_ONLY_BUILD ? PAPER_HOST : e);

  const cases: [string, string, Record<string, string>, object, object?][] = [
    ['live host, no flag', 'app.hoko.finance', {}, onLiveHost(LIVE)],
    [
      'live host, flag live',
      'app.hoko.finance',
      { [TRADE_MODE_KEY]: 'live' },
      onLiveHost(LIVE),
    ],
    [
      'live host, flag paper',
      'app.hoko.finance',
      { [TRADE_MODE_KEY]: 'paper' },
      onLiveHost(SWITCHED),
    ],
    [
      'live host, garbled flag',
      'localhost',
      { [TRADE_MODE_KEY]: 'Paper!' },
      onLiveHost(LIVE),
    ],
    ['paper host, no flag', 'paper.hoko.finance', {}, PAPER_HOST],
    [
      'paper host, flag live (ignored)',
      'paper.localhost',
      { [TRADE_MODE_KEY]: 'live' },
      PAPER_HOST,
    ],
    // —— self-hosted `services` (#2375). The paper-only build ignores the
    // declaration: PAPER_HOST as above, no notes ——
    [
      'services paper, any name: the paper host, live not started',
      'trade.example.com',
      { [TRADE_MODE_KEY]: 'live' },
      PAPER_ONLY_BUILD ? PAPER_HOST : { ...PAPER_HOST, missing: 'live' },
      { services: 'paper' },
    ],
    [
      'services live, even on a paper. name: live, fixed, flag unread',
      'paper.example.com',
      { [TRADE_MODE_KEY]: 'paper' },
      PAPER_ONLY_BUILD
        ? PAPER_HOST
        : { ...LIVE, canSwitch: false, missing: 'paper' },
      { services: 'live' },
    ],
    [
      'services both, no flag: the live host',
      'paper.example.com',
      {},
      onLiveHost(LIVE),
      { services: 'both' },
    ],
    [
      'services both, flag paper: switched, /api-paper and paper: keys',
      'trade.example.com',
      { [TRADE_MODE_KEY]: 'paper' },
      onLiveHost(SWITCHED),
      { services: 'both' },
    ],
    [
      'services unrecognised: the hostname rules',
      'paper.localhost',
      {},
      PAPER_HOST,
      { services: 'everything' },
    ],
  ];

  test('host × flag × services', async () => {
    const got = await Promise.all(
      cases.map(([, host, seed, , config]) => probe(host, seed, config)),
    );
    cases.forEach(([name, , , want], i) => {
      expect({ name, ...got[i] }).toEqual({ name, ...want });
    });
  }, 60_000);
});
