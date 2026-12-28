import { execFileSync } from 'node:child_process';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { type ManifestOptions, VitePWA } from 'vite-plugin-pwa';
import { LANGS } from './src/i18n/lang';
import { buildInfoDefines, readGitHead } from './src/lib/build-info';
import { findChunkCycle } from './src/lib/chunk-cycle';
import { parseExchangeSignupConfig } from './src/lib/exchange-signup';
import {
  DEFAULT_MANIFEST_LANG,
  localizedManifest,
  MANIFEST_FILE,
  manifestIcons,
  PAPER_MANIFEST_FILE,
  paperManifest,
} from './src/lib/pwa-manifest';

const ROOT_ENV_DIR = path.resolve(import.meta.dirname, '../..');

/**
 * Injects the two PostHog keys from the root `.env` into the frontend build
 * **by name**.
 *
 * Why not a separate `VITE_POSTHOG_*`: the servers (api/engine/jobs) read
 * `POSTHOG_PROJECT_TOKEN`, and another synonymous key for the frontend would
 * mean one config with two sources — sooner or later only one side gets
 * changed (`VITE_EGRESS_IP` deliberately shared one key back then precisely
 * to avoid this).
 *
 * Safety is guaranteed by the allowlist here, not by `envPrefix`:
 * `loadEnv(mode, dir, '')` reads the **entire** root `.env` (including
 * exchange keys and the master key), so only these two keys may go out
 * below, named explicitly rather than by prefix matching. The Project Token
 * is PostHog's public write token by design; shipping it in the frontend
 * build is its intended use (same nature as `VITE_PRIVY_APP_ID`).
 */
function posthogDefines(mode: string): Record<string, string> {
  const env = loadEnv(mode, ROOT_ENV_DIR, '');
  return {
    __POSTHOG_TOKEN__: JSON.stringify(env.POSTHOG_PROJECT_TOKEN ?? ''),
    /**
     * The frontend's reporting host is **its own key**, separate from the
     * server's `POSTHOG_API_HOST`.
     *
     * This doesn't violate "one config, not two sources" above — that's about
     * not copying the same value twice; here the two sides' values must
     * differ:
     * - The frontend connecting directly to `us.i.posthog.com` gets blocked
     *   by ad / privacy blockers by domain (`ERR_BLOCKED_BY_CLIENT` in the
     *   Chrome console, the same wall however many retries), and blocked
     *   users lose all pageviews, funnel events and $exception; blocker
     *   adoption is high among crypto users — the funnel denominator is
     *   **systematically** low. The fix is a same-origin reverse proxy path
     *   under our own domain (`https://app.hoko.finance/ingest`): blocklists
     *   match domains, and the same-origin path isn't on any list. nginx
     *   config: see the internal deployment doc.
     * - The servers (api / engine / jobs) face no blockers; routing them
     *   through our own nginx just adds a wasted hop, and turns "nginx is
     *   down" into "reporting goes silent too" — exactly when reporting is
     *   needed most. So the servers keep connecting directly.
     *
     * When unset it falls back to `POSTHOG_API_HOST`, leaving local and
     * proxy-less environments unchanged.
     */
    __POSTHOG_HOST__: JSON.stringify(
      env.POSTHOG_WEB_API_HOST ||
        env.POSTHOG_API_HOST ||
        'https://us.i.posthog.com',
    ),
    // Off switch for when local debugging floods the screen; same name and
    // meaning as the server's
    __TELEMETRY_DISABLED__: JSON.stringify(env.TELEMETRY_DISABLED ?? ''),
  };
}

/**
 * Which native shell this bundle is built for (#2331): `VITE_PLATFORM=ios` /
 * `android` for the Capacitor builds, unset for the web build (which the
 * Electron app loads too — it is told apart at runtime, see
 * src/platform/detect.ts). A `define` constant rather than reading
 * `import.meta.env` in the page, so tests can set it as a plain global, the
 * same way lib/build-info.ts does with its constants.
 */
function platformDefines(mode: string): Record<string, string> {
  const env = loadEnv(mode, ROOT_ENV_DIR, '');
  return { __HOKO_PLATFORM__: JSON.stringify(env.VITE_PLATFORM ?? '') };
}

/**
 * Exchange signup link config (#894): the root `.env`'s
 * `EXCHANGE_SIGNUP_LINKS`, injected **by name**, the same approach as the
 * PostHog keys above — no `VITE_` prefix, so "this kind of key" isn't
 * auto-shipped by prefix matching; only this one goes out.
 *
 * Validated here before injection: a bad config (broken JSON, misspelled
 * field, rate out of range) fails the build, rather than shipping half a
 * config and having some offer copy silently disappear. Format: see
 * lib/exchange-signup.ts and the root `.env.example`; unconfigured = Hoko's
 * default invite links and rates.
 */
function exchangeSignupDefines(mode: string): Record<string, string> {
  const env = loadEnv(mode, ROOT_ENV_DIR, '');
  const config = parseExchangeSignupConfig(env.EXCHANGE_SIGNUP_LINKS ?? '');
  return { __EXCHANGE_SIGNUP_LINKS__: JSON.stringify(JSON.stringify(config)) };
}

/**
 * The language-independent part of the PWA manifest. The items that vary by
 * language (description, `lang`, shortcuts) are in src/lib/pwa-manifest.ts,
 * which builds a complete manifest per language (reasoning in the comments
 * there).
 */
const BASE_MANIFEST = {
  id: '/',
  name: 'Hoko Terminal',
  // Same value as name, aligned with apple-mobile-web-app-title in
  // index.html: both platforms show the same name under the home screen icon.
  // 13 characters get truncated on some Android launchers, accepted on
  // purpose (the product requires the full brand name). When changing this,
  // sync APP_NAME in components/install-guide.tsx
  short_name: 'Hoko Terminal',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  // Same value as the dark theme's --background in index.css: a splash
  // background differing from the app background flashes white on cold
  // start (the old value #07060d was the background of an earlier design
  // version, no longer used)
  background_color: '#0C1014',
  theme_color: '#0C1014',
  categories: ['finance'],
  // Sizes, purposes and why maskable is its own entry: lib/pwa-manifest.ts
  // (one builder for the live and the paper icon sets)
  icons: manifestIcons(),
} satisfies Partial<ManifestOptions>;

/**
 * Emits manifests for languages other than the default (the default one is
 * generated by vite-plugin-pwa and injected as a `<link>`).
 *
 * Emitted as build output in the generateBundle phase, so injectManifest sees
 * them when scanning dist for the precache manifest (globPatterns includes
 * webmanifest) — the English one is still available offline after switching.
 */
function localizedManifests(): Plugin {
  return {
    name: 'hoko:localized-manifests',
    apply: 'build',
    generateBundle() {
      for (const lang of LANGS) {
        if (lang === DEFAULT_MANIFEST_LANG) continue;
        this.emitFile({
          type: 'asset',
          fileName: MANIFEST_FILE[lang],
          source: JSON.stringify({
            ...BASE_MANIFEST,
            ...localizedManifest(lang),
          }),
        });
      }
      // The paper host's manifests (#1926): the same base with the paper
      // name / short name / icons (lib/pwa-manifest.ts paperManifest), every
      // language including the default — the injected <link> points at the
      // live default, and the paper host repoints it at startup
      // (lib/host-document.ts)
      for (const lang of LANGS) {
        this.emitFile({
          type: 'asset',
          fileName: PAPER_MANIFEST_FILE[lang],
          source: JSON.stringify({
            ...BASE_MANIFEST,
            ...paperManifest(lang),
          }),
        });
      }
    },
  };
}

/**
 * Default size budget per chunk (kB, same basis as Vite's report: 1 kB =
 * 1000 bytes).
 */
const CHUNK_BUDGET_KB = 850;

/**
 * Third-party prebuilt packages that "can't be split or replaced" each get
 * their own budget.
 *
 * Vela 0.8.4's dist is a single tsup-built blob (the `workspace` entry pulls
 * in every internal chunk, the main file alone 1.29 MB), which tree shaking
 * can't trim and which has no finer entry points; it's loaded on demand only
 * when the basic chart opens, not on the first screen. When a Vela upgrade
 * hits this line, first check whether it pulled in something it shouldn't,
 * then decide whether to raise it; it must stay well below workbox's 2 MiB
 * per-file precache limit (crossing that fails the build).
 *
 * History: 1500 set at 0.8.4 (~1.2 MB). Raised to 1700 at 0.10.20, which
 * builds to 1553 kB (the package grew ~850 kB unpacked over 0.10.19).
 * Checked before raising: the chunk holds only `@luxalgo/vela` itself (the
 * group below doesn't take its dependencies), nothing foreign. 1700 leaves
 * ~150 kB of warning room and ~400 kB below the 2 MiB line. The budget is a
 * build-time warning only — it changes nothing in the output.
 */
const VENDOR_CHUNK_BUDGET_KB: Record<string, number> = {
  'vendor-vela': 1700,
};

/**
 * Enforces size per chunk name, replacing Vite's global one-size-fits-all
 * `chunkSizeWarningLimit`.
 *
 * A global threshold is a single number: raising it to 1500 for Vela would
 * silently let our own page bundles grow to 1.5 MB too (exactly what the
 * comment on the warning line below is about). So Vite's threshold is set to
 * the largest budget as a fallback, our own code still warns at 850 kB, and
 * named third-party packages each follow their own budget.
 */
function chunkSizeBudget(): Plugin {
  return {
    name: 'hoko:chunk-size-budget',
    apply: 'build',
    writeBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk') continue;
        const kb = Buffer.byteLength(file.code) / 1000;
        const budget = VENDOR_CHUNK_BUDGET_KB[file.name] ?? CHUNK_BUDGET_KB;
        if (kb > budget) {
          this.warn(
            `${file.fileName} 为 ${kb.toFixed(2)} kB，超出预算 ${budget} kB` +
              '（预算与理由见 vite.config.ts 的 chunkSizeBudget）',
          );
        }
      }
    },
  };
}

/**
 * Fails the build when output chunks statically import each other in a loop.
 *
 * In a loop one chunk runs before the other's top-level values exist. The
 * source has no such loop, so typecheck, tests and the dev server (no
 * chunks) all pass and only the production build breaks (2026-12-28, see
 * the vendor-vela-ui group below). Dynamic imports are fine: they run later.
 */
function chunkCycleGuard(): Plugin {
  return {
    name: 'hoko:chunk-cycle-guard',
    apply: 'build',
    generateBundle(_options, bundle) {
      const cycle = findChunkCycle(
        new Map(
          Object.values(bundle).flatMap((f) =>
            f.type === 'chunk' ? [[f.fileName, f.imports] as const] : [],
          ),
        ),
      );
      if (cycle) {
        this.error(
          `打包出的文件互相引用，运行时会用到还没初始化的值：${cycle.join(' → ')}` +
            '（原因与处理见 vite.config.ts 的 chunkCycleGuard）',
        );
      }
    },
  };
}

// Product form: responsive Web + PWA (PRD UI/UX Highlights)
export default defineConfig(({ mode, command }) => ({
  define: {
    ...posthogDefines(mode),
    ...exchangeSignupDefines(mode),
    ...platformDefines(mode),
    // Commit + build time for the status bar (#1853); why dev says `dev` and
    // how a tree without git falls back: see lib/build-info.ts
    ...buildInfoDefines({
      command,
      readHead: () => readGitHead(execFileSync, import.meta.dirname),
      now: () => new Date(),
    }),
  },
  // The whole repo reads the repo-root .env (same source as api/engine's
  // loadRootDotenv); no separate copy per app.
  // Vite by default only looks for env files in the project root (apps/web);
  // without this, none of the VITE_* keys in the root .env reach the frontend
  // — showing up as "Privy configured but still on the dev fallback" with no
  // error at all.
  // Safety is guaranteed by envPrefix: only VITE_-prefixed keys enter the
  // build output, so server secrets in the same file don't leak
  envDir: path.resolve(import.meta.dirname, '../..'),
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // injectManifest rather than the default generateSW: Web Push needs our
      // own push / notificationclick / pushsubscriptionchange handlers in the
      // Service Worker, and the sw.js generateSW produces is pure workbox
      // output with no room for app code.
      // Source in src/sw.ts (bundled by vite, so it can use TS and
      // import.meta.env).
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',

      // prompt rather than autoUpdate: on detecting a new version autoUpdate
      // calls skipWaiting and **reloads the page outright**, and this is a
      // trading terminal — the reload could land on a half-filled order form,
      // or the very second a confirm dialog pops up. Now a new version only
      // prompts, and the user picks the moment to click "立即更新" (Update
      // now) (see components/pwa-prompts.tsx). A side benefit is fixing the
      // other half of the old autoUpdate problem: updates happened silently
      // "on the next load", invisible to users and debuggers, and production
      // once showed UI behavior not matching the released code (the browser
      // still running the old cached bundle) with no way to tell.
      registerType: 'prompt',

      injectManifest: {
        // By default only js/css/html are precached. Without icons and the
        // logo in the precache, opening the installed app offline shows a
        // screen of broken images; webmanifest is added too, otherwise the
        // manifest is unavailable offline.
        // woff2: self-hosted fonts are in the output directory, and without
        // precaching the offline first screen flashes system fonts (digits
        // especially — all digits site-wide hang on IBM Plex Mono).
        // mp3: the fill / price alert sounds (public/sounds, #2021, ~20 KB
        // total). An alert fires when the user may be offline or on a flaky
        // link, and the first play must not wait on a fetch.
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,woff2,mp3}'],
        // The TradingView library (public/charting_library, #598) is excluded
        // from the precache entirely: `**/*.js` above would cram its nearly
        // 500 on-demand chunks under bundles/ (~10MB) into the install phase —
        // every PWA user would download it all on first open, even if they
        // never switch to the TradingView chart; and its 2.1MB main library
        // file would hit the 2 MiB limit below and fail the build outright.
        // The library loads on demand with content-hashed file names, so the
        // browser HTTP cache is enough.
        // config.js (src/lib/runtime-config.ts) is rewritten per deployment
        // at container start; a precached copy would keep an installed PWA on
        // the old values.
        globIgnores: ['charting_library/**', 'config.js'],
        // Built as iife rather than the default es: Firefox still doesn't
        // support ES module Service Workers (`{type:'module'}` at
        // registration), and registration fails outright — meaning the whole
        // PWA and notifications are gone on Firefox. Nothing in sw.ts needs
        // ESM.
        rollupFormat: 'iife',
        // Workbox's default 2 MiB per-file limit is deliberately **not**
        // touched here.
        //
        // When crossed, vite-plugin-pwa turns workbox's warning into a
        // PLUGIN_ERROR and the build fails outright — the error message points
        // to "raise maximumFileSizeToCacheInBytes", but that treats the
        // symptom: a single 2 MiB file means code splitting collapsed (this
        // repo once statically imported all 17 pages into the entry, a 2.16 MB
        // output), and raising the threshold just hides it while it keeps
        // growing. The largest single file now is Privy's 781 KiB, far from
        // the line, and build.chunkSizeWarningLimit speaks up at 850 kB —
        // there's plenty of warning before ever reaching 2 MiB.
      },

      // The generated manifest **overwrites** the same-named file under
      // public/, so the manifest has this single source.
      // (Historically public/manifest.webmanifest had a hand-written full
      //   manifest, overwritten after build by the four-field version
      //   generated here, leaving icons empty in the output — Chrome/Android
      //   judged it not installable outright.)
      // This generates the default-language (English) one; other languages
      // in localizedManifests().
      manifest: {
        ...BASE_MANIFEST,
        ...localizedManifest(DEFAULT_MANIFEST_LANG),
      },
      manifestFilename: MANIFEST_FILE[DEFAULT_MANIFEST_LANG],

      // No SW registration in dev by default: it would take over requests
      // beyond HMR, and with multiple parallel dev sessions it easily causes
      // the misdiagnosis "changed the code but the page didn't change". To
      // verify push / offline locally, start with PWA_DEV=1.
      devOptions: {
        enabled: process.env.PWA_DEV === '1',
        type: 'module',
        navigateFallback: 'index.html',
      },
    }),
    localizedManifests(),
    chunkSizeBudget(),
    chunkCycleGuard(),
  ],
  build: {
    /**
     * Raises the "chunk larger than 500 kB" warning line to 850 kB.
     *
     * There's only one reason: `@privy-io/react-auth`'s entry is an 800 kB
     * prebuilt file in its own dist (the pile of login modal screens is
     * already its internal dynamic imports), which we can neither split nor
     * replace, and it triggers a warning on every build — a warning that
     * always fires and never needs action turns the whole warning into noise,
     * and nobody looks when something really goes wrong.
     *
     * 850 is the spot that "just covers Privy while staying under double":
     * this repo's own largest chunks are the options / perps page bundles
     * (~400 kB). So from now on, seeing this warning means **our own code**
     * crossed the line, and the right move is to find out why, not to keep
     * raising it.
     *
     * The 850 line is now enforced by chunkSizeBudget above (after Vela
     * arrived, budgets had to be per package); this is set to the largest
     * budget as a mere fallback, so the same overflow isn't reported twice.
     */
    chunkSizeWarningLimit: Math.max(
      CHUNK_BUDGET_KB,
      ...Object.values(VENDOR_CHUNK_BUDGET_KB),
    ),
    rolldownOptions: {
      output: {
        /**
         * Pulls a few "large, rarely updated" dependencies out of the entry
         * chunk into their own bundles.
         *
         * Not to make the first screen download less — it needs these anyway —
         * but to **download less on each release**: the entry chunk mixes in
         * app code, so changing one line of copy changes its hash, and the
         * 200+ KB of react-dom and posthog-js get re-downloaded along with it
         * (and the PWA writes it into the precache again). Split out, these
         * two bundles' hashes only change when dependencies are upgraded.
         *
         * Only these are named, no blanket `node_modules` rule: Privy ships a
         * pile of dynamically imported screen components (the login modal
         * ones), and a blanket rule would drag them all into one bundle that
         * stays on the first screen — measured, that instead produced a
         * 2.1 MB chunk.
         */
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: 'vendor-posthog',
              test: /node_modules[\\/]posthog-js[\\/]/,
            },
            /**
             * Vela (#939) likewise, but it's not on the first screen: only the
             * lazy chunk of perp-chart-panel references it, so split out it's
             * still loaded on demand (after build, neither index.html nor the
             * entry chunk should reference vendor-vela — the precondition for
             * putting it here). Unsplit, it'd share a 1.3 MB bundle with the
             * app code in lib/vela/*, and changing one line of an overlay
             * would make users re-download the whole chart library.
             *
             * `includeDependenciesRecursively: false` is required: rolldown by
             * default pulls group members' dependencies **recursively** into
             * the same bundle, so vela → @zag-js → @floating-ui all got pulled
             * in, and floating-ui is also a dependency of Radix and Privy — so
             * first-screen code importing it dragged all of vendor-vela into
             * modulepreload (measured: 1.3 MB extra in index.html). Turned
             * off, the group holds only vela itself, and shared dependencies
             * land in bundles by reference as usual.
             */
            {
              name: 'vendor-vela',
              test: /node_modules[\\/]@luxalgo[\\/]vela[\\/]/,
              includeDependenciesRecursively: false,
            },
            /**
             * Vela's own UI kit, named so that no app code shares its chunk.
             * Unnamed, rolldown merges it with whatever app modules have the
             * same importers; the day one of those imports Vela itself, that
             * chunk and vendor-vela import each other and Vela runs before
             * its themes exist: every chart died with "Cannot read
             * properties of undefined (reading 'background')" (2026-12-28,
             * chart-body-menu.ts). `chunkCycleGuard` fails the build if any
             * pair does this again.
             */
            {
              name: 'vendor-vela-ui',
              test: /node_modules[\\/](?:@luxalgo[\\/]vela-ui|@zag-js|@internationalized)[\\/]/,
              includeDependenciesRecursively: false,
            },
          ],
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    // Allows an externally specified port (e.g. PORT injected by a preview
    // tool); defaults to vite's 5173 when unset
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
    proxy: {
      // Proxy only /api and /api/*, to avoid swallowing frontend routes (like
      // /api-binding)
      '^/api(/|$)': {
        // With multiple parallel dev sessions 3001 may be taken by another
        // session; API_PORT points to this session's api
        target: `http://localhost:${process.env.API_PORT ?? 3001}`,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
        ws: true, // /api/ws → the api's Bun WebSocket
      },
      // The paper api for a live-host page switched to paper (#2349): the
      // web sends trading routes to `/api-paper/*` there (lib/api-routing.ts),
      // as nginx does in production. Its own port so a live api and a paper
      // api run side by side (`bun run dev:api-paper`, default 3002;
      // PAPER_API_PORT moves both). Nothing listening = those requests fail
      // with a proxy error, which only a switched page ever sends
      '^/api-paper(/|$)': {
        target: `http://localhost:${process.env.PAPER_API_PORT ?? 3002}`,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api-paper/, ''),
        ws: true, // /api-paper/ws → the paper api's WebSocket
      },
      // OAuth discovery documents (#2200, #2201) live at the host root and
      // reach the api unstripped — what nginx does in production (#2203), so
      // an MCP client pointed at http://localhost:5173/api/mcp discovers the
      // same way it will against the public origin. Only these: the rest of
      // /.well-known stays the web's. openid-configuration is the same AS
      // metadata under the OIDC name some clients try (nginx forwards it
      // too); without it here it fell to the SPA and answered 200 HTML
      '^/\\.well-known/(oauth-|openid-configuration$)': {
        target: `http://localhost:${process.env.API_PORT ?? 3001}`,
        changeOrigin: true,
      },
    },
  },
}));
