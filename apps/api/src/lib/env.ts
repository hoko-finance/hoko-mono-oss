import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  keyringConfigIssues,
  retiredKeySecretForms,
} from '@hoko/credential-crypto';
import { API_POOL_MAX } from '@hoko/db';
import {
  brokerCodeEnv,
  setClientOrderIdEdition,
} from '@hoko/exchange-adapters';
import {
  DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE,
  DEFAULT_MAX_ACCOUNTS_PER_USER,
  hokoEditionEnv,
  PAPER_ONLY_BUILD,
} from '@hoko/schemas';
import { registerSecret } from '@hoko/telemetry';
import { z } from 'zod';
import { parseDotenv } from './dotenv';
import { scrubPaperNotificationEnv } from './paper-env';

// Re-exported for root tests/env-example.test.ts (see dotenv.ts)
export { parseDotenv };

/**
 * Read config uniformly from the repo-root .env: the path resolves from this
 * file's location, independent of cwd and launch command — every entry point
 * (dev server, one-off scripts (scripts/*.ts), bun test) behaves the same,
 * ruling out "start it a different way and get a different set of keys"
 * (this once made credential ciphertext undecryptable, misreported as an
 * invalid Key).
 * Existing process env vars take precedence (config injected by
 * containers/CI isn't overridden by the file); a missing file is skipped.
 */
function loadRootDotenv(): void {
  let text: string;
  try {
    text = readFileSync(
      fileURLToPath(new URL('../../../../.env', import.meta.url)),
      'utf8',
    );
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseDotenv(text))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadRootDotenv();

/**
 * Paper deployment only (#1899): Telegram / Web Push credentials are blanked
 * in process.env before anything reads them, whatever .env says — a paper
 * process must never poll the real bot or message real people about fake
 * positions (paper-env.ts). With HOKO_PAPER unset this touches nothing.
 * Which keys held a value is kept for boot.ts's startup line
 */
export const paperScrubbedNotificationKeys = scrubPaperNotificationEnv(
  process.env,
);

export const envSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    PORT: z.coerce.number().default(3001),
    // By default listen only on loopback (avoids exposure to the LAN under the
    // dev auth bypass); container/production deployments set 0.0.0.0
    // explicitly.
    // An empty string (`HOST=` in .env.example) also normalizes to loopback,
    // otherwise Bun.serve would listen on 0.0.0.0
    HOST: z
      .string()
      .default('127.0.0.1')
      .transform((v) => v || '127.0.0.1'),
    // Master switch for dev safety fallbacks (shared by the auth bypass /
    // platform credential auto-hosting / derived master key).
    // Missing config no longer implicitly falls back: it takes effect only
    // when explicitly set to 1 with HOST on loopback; set in production, it
    // refuses to start
    ALLOW_DEV_FALLBACKS: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    /**
     * Which identity (Privy DID) the dev auth bypass uses. Defaults to
     * did:privy:dev-local.
     *
     * Why it exists: verifying a path locally often needs "an account that
     * **already has that Key bound**" — e.g. OKX's acctLv=2 demo-trading Key
     * capable of perps is bound under did:privy:smoke-okx-master. Without this
     * switch you'd have to rebind, and rebinding gets blocked by the rebind
     * guard on the old account's in-flight data (which may not be closable),
     * costing far more than switching identity.
     *
     * Only read when ALLOW_DEV_FALLBACKS is in effect (see middleware/auth),
     * so it's bound by the same two constraints: non-production + loopback
     * listener.
     */
    DEV_AUTH_DID: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    /**
     * Auth mode (#895): `privy` (default, existing behavior unchanged) |
     * `local`.
     *
     * `local` is for self-hosters: run in production mode without Privy, with
     * all authenticated requests (HTTP and /ws) landing on one fixed local
     * owner identity (LOCAL_OWNER_DID in middleware/auth). It is **not** an
     * alias for ALLOW_DEV_FALLBACKS — that flag also drives the platform
     * credential hosting and derived master key fallbacks, while local only
     * relaxes auth and keeps the other two off (enabling it together with
     * ALLOW_DEV_FALLBACKS refuses to start; see superRefine below).
     *
     * A wrong value (`locl`) refuses to start rather than silently falling
     * back to privy: the fallback would also be fail-closed, but it shows up
     * as "site-wide 401", several layers away from "misspelled a variable".
     */
    AUTH_MODE: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().toLowerCase() || undefined : v),
      z.enum(['privy', 'local']).default('privy'),
    ),
    DATABASE_URL: z
      .string()
      .default('postgres://hoko:hoko@localhost:5432/hoko'),
    /**
     * This process's DB connection quota cap. Defaults to `API_POOL_MAX`; why
     * it must be set explicitly, and how it splits with engine's, is in
     * `packages/db/src/client.ts`.
     *
     * Both long-running processes read **the same repo-root .env**
     * (loadRootDotenv), so the variable names carry their own prefixes — a
     * shared `DB_POOL_MAX` would give both sides the same number, while the
     * budget requires them to differ.
     */
    API_DB_POOL_MAX: z.coerce.number().int().positive().default(API_POOL_MAX),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    PRIVY_APP_ID: z.string().default(''),
    PRIVY_APP_SECRET: z.string().default(''),
    // Privy's ES256 verification public key (Dashboard → Settings → Basics,
    // PEM). When set, tokens are verified locally and no longer reach out to
    // auth.privy.io for the public key on each check — when that hop is slow
    // or down, every authenticated request immediately becomes 401 invalid
    // token and logged-in users get kicked back to the login page site-wide
    // (it really happened on a local dev server: /health 2ms, any route
    // needing the network 9~10s+, token verification timing out outright).
    // Empty falls back to the SDK default of fetching the key remotely.
    // Format tolerance (escaped newlines/no newlines) is in
    // middleware/auth.ts.
    PRIVY_VERIFICATION_KEY: z.string().default(''),
    // The frontend's Privy switch (read at build time by vite from the same
    // repo-root .env; see apps/web/src/lib/auth.ts).
    // This process never uses it; it's in the schema only for the
    // AUTH_MODE=local combination check: if it's set, the frontend built from
    // the same .env shows the Privy login and sends tokens, while the server
    // under local doesn't verify any — it looks like Privy is in use, but
    // actually everyone is the owner
    VITE_PRIVY_APP_ID: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    // Internal account emails allowed to bind demo-trading API Keys
    // (comma-separated). The real reader is lib/simulated-access.ts (lazily
    // reads process.env so tests can rewrite the list); it's in the schema
    // only so "which config this service uses" is visible in one place,
    // without changing the read path.
    // Empty = nobody can bind demo trading (fail-closed): demo trading is an
    // internal integration channel, not a product feature
    SIMULATED_ALLOWED_EMAILS: z.string().default(''),
    // Paper api only (HOKO_PAPER): login emails (comma-separated) that may
    // use it at all (#2350). Read lazily by paper/access.ts like the list
    // above; listed here for visibility. Unlike the other lists, empty =
    // everyone: the open-source paper edition and the standalone paper host
    // stay open without new config. Ignored by the live api
    PAPER_ALLOWED_EMAILS: z.string().default(''),
    // Id of the current master key (written to each row's kms_key_id; empty =
    // 'local-dev', which all rows before #675 use)
    KMS_KEY_ID: z.string().default(''),
    // Envelope encryption master key (base64, 32 bytes). Empty uses the local
    // dev derived key; see lib/crypto.ts
    CREDENTIALS_MASTER_KEY: z.string().default(''),
    // Old decrypt-only master keys during rotation: `id:base64,id:base64`
    // (empty = none). Same set of values as engine; rules in
    // @hoko/credential-crypto's MasterKeyring (#675)
    CREDENTIALS_RETIRED_KEYS: z.string().default(''),
    /**
     * Bun's request-level debug switch (#682): when set, Bun prints the
     * headers and full URL of **every** fetch to stderr — OKX / Bitget's
     * `OK-ACCESS-PASSPHRASE` / `ACCESS-PASSPHRASE` signature headers and
     * Deribit's token-exchange params are all in there, and that path doesn't
     * go through console, so the scrub layer can't catch it.
     * It's recognized in the schema only to **refuse to start when set** (see
     * superRefine below).
     */
    BUN_CONFIG_VERBOSE_FETCH: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    // The app's public origin, no trailing slash (https://app.hoko.finance;
    // paper: https://paper.hoko.finance). Already read by
    // @hoko/notifications for Telegram links; the remote MCP / OAuth work
    // (#2187) builds every URL it hands to clients from it — the MCP
    // resource, the OAuth issuer and the well-known metadata URLs must be
    // the exact strings clients compare against, so they are never derived
    // from request.url (behind nginx that is http://localhost:3001/…, with
    // /api already stripped). Empty stays empty here (lib/public-urls.ts
    // falls back to the dev web http://localhost:5173, where the Vite proxy
    // serves /api on the same origin) so the refine below can tell "unset"
    // from "set"
    PUBLIC_WEB_ORIGIN: z
      .string()
      .default('')
      .transform((v) => v.trim().replace(/\/+$/, ''))
      .pipe(z.union([z.literal(''), z.url()])),
    // Optional dedicated host for the remote MCP server and its OAuth
    // authorization server (https://mcp.hoko.finance in production): the
    // MCP endpoint becomes <this>/mcp, the issuer <this>, the protocol
    // endpoints <this>/oauth/…, the discovery documents <this>/.well-known/….
    // Why a subdomain: a short URL users paste into claude.ai / ChatGPT, and
    // its own Cloudflare rules — hosted clients call from their servers and
    // can't pass bot challenges, which the trading app keeps on. The consent
    // page stays on PUBLIC_WEB_ORIGIN either way: that is where the Privy
    // session lives. Empty = everything on PUBLIC_WEB_ORIGIN under /api (the
    // self-hosted and paper set-up, no extra hostname needed)
    PUBLIC_MCP_ORIGIN: z
      .string()
      .default('')
      .transform((v) => v.trim().replace(/\/+$/, ''))
      .pipe(z.union([z.literal(''), z.url()])),
    // Comma-separated allowed CORS origins (applies when the browser calls the
    // API directly; same-origin requests via the Vite proxy are unaffected)
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:5173,http://127.0.0.1:5173'),
    // Whether the OpenAPI spec (GET /doc) is mounted publicly. Off by default:
    // the spec lays out every endpoint, param schema and error code to
    // unauthenticated visitors, while the frontend's hc<AppType> uses
    // compile-time types and never requests it at runtime, so turning it off
    // breaks nothing.
    // The check deliberately ignores NODE_ENV — if the production .env forgets
    // NODE_ENV=production that kind of check silently fails (this repo's
    // .env.prod doesn't set it); fail-closed trusts only the explicit switch
    // and the dev fallback flag.
    EXPOSE_OPENAPI_DOC: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    // Our fixed egress IPs (comma-separated; list both machines when api and
    // engine run on separate hosts).
    // Deliberately reuses the frontend's VITE_-prefixed key instead of a new
    // one: the IPs the binding page shows users to whitelist and the IPs the
    // binding gateway uses to judge "who's missing from the whitelist" must
    // be one copy; split into two variables they'll drift sooner or later.
    // Empty = no whitelist completeness check (local dev has no fixed egress)
    VITE_EGRESS_IP: z.string().default(''),
    // Set to 1 when deployed behind a trusted reverse proxy (Nginx/LB): only
    // then does public endpoint rate limiting parse the rightmost hop of
    // x-forwarded-for (appended by the trusted proxy) for the client IP;
    // direct deployments keep the default and always take the socket peer
    // address — the first XFF value is freely forgeable by the client and is
    // never trusted directly (audit M-2)
    TRUST_PROXY: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    // The paper-trading deployment (epic #1904, Discussion #1895): the same
    // api with the OKX / Bitget adapters swapped for Hoko's own matching,
    // against its **own** database and Redis. Unset = the live api, routing
    // and behaving exactly as before (src/paper/route-table.test.ts pins
    // that). What it switches is listed in src/paper/boot.ts
    // The paper-only edition is always the paper deployment (PAPER_ONLY_BUILD)
    HOKO_PAPER: z
      .string()
      .default('')
      .transform(
        (v) => PAPER_ONLY_BUILD || v === '1' || v.toLowerCase() === 'true',
      ),
    // /ws connection governance (audit M-1): global connection cap and
    // per-connection subscription cap
    WS_MAX_CONNECTIONS: z.coerce.number().int().positive().default(512),
    WS_MAX_SUBSCRIPTIONS: z.coerce.number().int().positive().default(32),
    // Per-IP cap on **unauthenticated** concurrent connections (audit L-6):
    // with only a global cap, a single bare WS client filling
    // WS_MAX_CONNECTIONS could 503 every user. The count only includes
    // connections not yet past auth (living at most 10s); on successful auth
    // they're handed over to the per-user quota — so logged-in users behind
    // the same NAT/office network/CGNAT egress don't push each other out, and
    // this only needs to cover the momentary burst of "simultaneous
    // handshakes from the same egress".
    // IP is taken the same way as the rate limiter; with TRUST_PROXY=0 the
    // unforgeable socket IP is used
    WS_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(32),
    // Per-user concurrent connection cap: the real quota once identity is
    // known (≈ how many tabs are allowed).
    // The frontend uses one connection per page; 8 is generous for normal use
    // and still stops one account from spamming connections
    WS_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().positive().default(8),
    // Per-user cap on md:* market channels **deduped across connections**
    // (#631). Without it one user could register
    // WS_MAX_SUBSCRIPTIONS × WS_MAX_CONNECTIONS_PER_USER = 256 valid channels,
    // exceeding engine's per-exchange live budget of 200 dynamic feeds
    // (publisher.ts DYNAMIC_FEED_BUDGET; global 200 before #642), crowding out
    // other people's new-contract pushes.
    // 64 = two fully subscribed tabs (one connection per page, 32 per
    // connection), unreachable in normal use; one account takes at most 30%
    // of one exchange's live budget. Shouldn't go below WS_MAX_SUBSCRIPTIONS,
    // or a single page can't subscribe fully
    WS_MAX_MD_CHANNELS_PER_USER: z.coerce.number().int().positive().default(64),
    // Row cap when multiple accounts can be bound on one exchange
    // (#831 / #832): total per exchange, per user. Only counts non-unbound
    // rows; lowering it doesn't affect existing users already over it
    // swapping Keys (only checked when a row would be added).
    // Defaults and rationale in @hoko/schemas' DEFAULT_MAX_ACCOUNTS_*
    // Empty string (key written with no value in `.env`) is treated as unset:
    // z.coerce would turn '' into 0 and fail startup
    MAX_ACCOUNTS_PER_EXCHANGE: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce
        .number()
        .int()
        .positive()
        .default(DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE),
    ),
    MAX_ACCOUNTS_PER_USER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().positive().default(DEFAULT_MAX_ACCOUNTS_PER_USER),
    ),
    // Native app version policy (#2332), served by GET
    // /platform/client-version. Plain strings on purpose: an unparsable value
    // is treated as unset there (routes/client-version.ts) instead of
    // refusing to start — a typo here must neither take the api down nor
    // lock users out of the app
    CLIENT_MIN_VERSION_IOS: z.string().default(''),
    CLIENT_MIN_VERSION_ANDROID: z.string().default(''),
    CLIENT_MIN_VERSION_DESKTOP: z.string().default(''),
    CLIENT_LATEST_VERSION_IOS: z.string().default(''),
    CLIENT_LATEST_VERSION_ANDROID: z.string().default(''),
    CLIENT_LATEST_VERSION_DESKTOP: z.string().default(''),
    CLIENT_DOWNLOAD_URL_IOS: z.string().default(''),
    CLIENT_DOWNLOAD_URL_ANDROID: z.string().default(''),
    CLIENT_DOWNLOAD_URL_DESKTOP: z.string().default(''),
    // Broker Code: order attribution (OKX = clOrdId prefix + tag, Bitget =
    // X-CHANNEL-API-CODE header).
    // Unset or empty = Hoko default code, only overridden when filled in;
    // defaults shared with engine in one place (#892)
    BROKER_CODE_OKX: brokerCodeEnv('okx'),
    BROKER_CODE_BITGET: brokerCodeEnv('bitget'),
    // Deribit attribution is an account-level mechanism (registration channel
    // binding), with nowhere to inject on requests, so no default code;
    // declared the same way as engine, leaving the same semantics for
    // exchanges that inject per request in the future
    BROKER_CODE_DERIBIT: brokerCodeEnv('deribit'),
    // Build edition (oss | cloud, #893): decides the clientOrderId prefix.
    // Unset = the default from the seam file
    // packages/schemas/src/edition(.oss).ts; normal deployments don't need
    // this line
    HOKO_EDITION: hokoEditionEnv(),
    // Platform-side OKX trading credentials (dev integration): when the user
    // hasn't bound an OKX account, an account row is auto-hosted with these
    // for the order path; production always uses user-bound credentials, see
    // lib/option-order.ts
    OKX_API_KEY: z.string().default(''),
    OKX_API_SECRET: z.string().default(''),
    OKX_API_PASSPHRASE: z.string().default(''),
    OKX_SIMULATED: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    // Platform-side Deribit trading credentials (dev integration,
    // client_id/client_secret): same role as OKX_API_*, auto-hosting an
    // account row when the user hasn't bound a Deribit account; production
    // always uses user-bound credentials
    DERIBIT_API_KEY: z.string().default(''),
    DERIBIT_API_SECRET: z.string().default(''),
    // Deribit Test (test.deribit.com) demo-trading Key flag
    DERIBIT_SIMULATED: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    /**
     * Error reporting (PostHog Error Tracking). The real reader is
     * @hoko/telemetry's `telemetryConfig()` (lazily reads process.env; see
     * the file header there for why); it's in the schema only so "which
     * config this service uses" is visible in one place, without changing
     * the read path.
     *
     * Empty token = the whole reporting path is a no-op (runs fine locally
     * without config).
     * `TELEMETRY_DISABLED=1` is the explicit off switch; it's automatically
     * off under `bun test` (NODE_ENV=test).
     */
    POSTHOG_PROJECT_TOKEN: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    POSTHOG_API_HOST: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    TELEMETRY_DISABLED: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    /**
     * Telegram notification bot. The real reader of the three keys is
     * @hoko/notifications' `notificationConfig()` (lazily reads process.env;
     * see the file header there); they're in the schema **only for startup
     * combination checks**, without changing the read path.
     *
     * In webhook form `POST /notifications/telegram/webhook` is a
     * deliberately unauthenticated open endpoint (Telegram can't carry a
     * Privy token), and its authenticity is guaranteed **solely** by
     * `x-telegram-bot-api-secret-token`. With an empty secret the adapter does
     * no validation at all, and the path becomes an unauthenticated entry:
     * anyone can craft an update body to impersonate a chat, sending `/stop`
     * to unbind someone else or redeeming a one-time binding code first.
     * Hence fail-closed: a URL configured without a secret always refuses to
     * start (see superRefine below).
     */
    TELEGRAM_BOT_TOKEN: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    TELEGRAM_WEBHOOK_URL: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    TELEGRAM_WEBHOOK_SECRET_TOKEN: z
      .string()
      .default('')
      .transform((v) => v.trim()),
  })
  .superRefine((e, ctx) => {
    if (e.PUBLIC_MCP_ORIGIN && !e.PUBLIC_WEB_ORIGIN) {
      // A dedicated MCP host is a production set-up; without the web origin
      // the authorize endpoint would 302 every user to the dev default
      // http://localhost:5173/oauth/consent — a dead link that looks like
      // the client's fault. Refuse to start instead (#2212 review)
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_WEB_ORIGIN'],
        message:
          '设了 PUBLIC_MCP_ORIGIN 就必须显式设 PUBLIC_WEB_ORIGIN（授权确认页在 web 上，缺省值 http://localhost:5173 在线上是死链）',
      });
    }
    if (e.ALLOW_DEV_FALLBACKS) {
      // Dev fallbacks only take effect with "explicit switch + loopback
      // listener"; every other combination refuses to start, so a misspelled
      // NODE_ENV or HOST=0.0.0.0 in staging/containers doesn't expose them
      if (e.NODE_ENV === 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOW_DEV_FALLBACKS'],
          message: '生产环境禁止开启 ALLOW_DEV_FALLBACKS',
        });
      }
      if (!isLoopbackHost(e.HOST)) {
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOW_DEV_FALLBACKS'],
          message: `ALLOW_DEV_FALLBACKS 仅允许环回监听（当前 HOST=${e.HOST}）`,
        });
      }
      if (e.TRUST_PROXY) {
        // Audit L-12: under the dev bypass all requests share one test
        // identity, so rate limiting buckets by clientIp instead; but with
        // TRUST_PROXY=1 clientIp comes from x-forwarded-for — a
        // client-controlled header, so changing XFF per request bypasses all
        // rate limits (public market data limits and the credential
        // validation oracle limit).
        // Rate-limit bucketing for the shared dev identity depends on the
        // unforgeable socket IP, so the two may not be enabled together.
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOW_DEV_FALLBACKS'],
          message:
            'ALLOW_DEV_FALLBACKS 与 TRUST_PROXY 不可同时开启：dev 共享身份的限速分桶依赖不可伪造的 socket IP，' +
            '信任 x-forwarded-for 后每请求换一个 XFF 即可绕过全部限速',
        });
      }
    }
    if (e.AUTH_MODE === 'local') {
      // local mode has no notion of credentials; "can reach the port" equals
      // "is the owner" — can place orders and trade with decrypted exchange
      // Keys. The only boundary is the listen address: the check ignores
      // NODE_ENV, production allows local too, but in any environment only on
      // loopback
      if (!isLoopbackHost(e.HOST)) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_MODE'],
          message: `AUTH_MODE=local 仅允许环回监听（当前 HOST=${e.HOST}）：local 模式不验身份，监听到网卡上就是把账户交给局域网`,
        });
      }
      // Privy configured with local on: refuse to start rather than warn. A
      // warning scrolls away, and this combination means "the login page
      // still pops up, tokens are still sent, and the server verifies none",
      // so the deployer would think Privy is in use. Pick one of the two
      // modes; to go back to Privy just delete AUTH_MODE
      for (const key of [
        'PRIVY_APP_ID',
        'PRIVY_APP_SECRET',
        'PRIVY_VERIFICATION_KEY',
        'VITE_PRIVY_APP_ID',
      ] as const) {
        if (e[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `AUTH_MODE=local 不校验 Privy，${key} 却配着：要用 Privy 就去掉 AUTH_MODE，要用 local 就清空 Privy 的键`,
          });
        }
      }
      // Together with dev fallbacks: that flag also turns on platform
      // credential hosting and the publicly derivable derived master key;
      // self-hosting handles real Keys, and neither may come along. With two
      // identities (LOCAL_OWNER_DID and the dev bypass's devAuthDid) present
      // at once, it's also unclear whom a request belongs to
      if (e.ALLOW_DEV_FALLBACKS) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_MODE'],
          message:
            'AUTH_MODE=local 不可与 ALLOW_DEV_FALLBACKS 同开：local 只放开鉴权，' +
            '平台凭证托管与派生主密钥两处降级不能跟着打开',
        });
      }
      // TRUST_PROXY=1 is the deployer saying outright "there's a reverse
      // proxy in front" — under local that means public traffic reaches the
      // loopback port via the proxy and all of it becomes the owner. It's
      // exactly what bypasses the loopback-listener boundary, so refuse to
      // start rather than rely on docs to dissuade. (A reverse proxy without
      // TRUST_PROXY set can't be detected from config; there's also a
      // request-level forwarding-header tripwire, see lib/local-auth.ts)
      if (e.TRUST_PROXY) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_MODE'],
          message:
            'AUTH_MODE=local 不可与 TRUST_PROXY 同开：local 模式不验身份，只适合本机使用，' +
            '套反向代理等于把所有者身份交给代理背后的所有人',
        });
      }
      // The master key is required regardless of NODE_ENV: self-hosters may
      // not set NODE_ENV=production (even this repo's .env.prod doesn't; see
      // the EXPOSE_OPENAPI_DOC comment), and under local the derived key is
      // unavailable anyway (ALLOW_DEV_FALLBACKS is rejected above); without
      // it, it would only blow up on the first Key binding — better to say so
      // clearly at startup
      if (!e.CREDENTIALS_MASTER_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['CREDENTIALS_MASTER_KEY'],
          message:
            'AUTH_MODE=local 必须配 CREDENTIALS_MASTER_KEY（openssl rand -base64 32）',
        });
      }
    }
    // Telegram webhook secret token fails closed (the check ignores NODE_ENV:
    // running the webhook form locally also hangs an unauthenticated endpoint
    // on a public tunnel).
    // Empty after normalization counts as unconfigured —
    // `TELEGRAM_WEBHOOK_SECRET_TOKEN="  "` and leaving it out are the same
    // thing to the adapter.
    if (
      e.TELEGRAM_BOT_TOKEN &&
      e.TELEGRAM_WEBHOOK_URL &&
      !e.TELEGRAM_WEBHOOK_SECRET_TOKEN
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_WEBHOOK_SECRET_TOKEN'],
        message:
          '配置了 TELEGRAM_WEBHOOK_URL 就必须配 TELEGRAM_WEBHOOK_SECRET_TOKEN：' +
          'webhook 端点刻意不鉴权，secret token 是它唯一的真实性校验，' +
          '缺失即等于把「解除任意绑定」暴露成无鉴权入口',
      });
    }
    if (
      e.BUN_CONFIG_VERBOSE_FETCH &&
      !['0', 'false'].includes(e.BUN_CONFIG_VERBOSE_FETCH.toLowerCase())
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['BUN_CONFIG_VERBOSE_FETCH'],
        message:
          'BUN_CONFIG_VERBOSE_FETCH 会把每个请求的签名头与 URL 打到 stderr（含交易所凭证），' +
          '本进程拒绝在它开启时启动（#682）',
      });
    }
    // The master key ring (format / KMS_KEY_ID / retired list) is validated in
    // every environment, and misconfiguration refuses to start — api used to
    // validate length only on the first encrypt/decrypt, by which time the
    // process was already serving
    for (const issue of keyringConfigIssues(e)) {
      ctx.addIssue({
        code: 'custom',
        path: [issue.path],
        message: issue.message,
      });
    }
    // The per-user market quota (#631) can't be below the per-connection cap:
    // set too low there's no error at all; instead a single tab can't
    // subscribe fully, extra channels are silently rejected, and the frontend
    // falls back to REST polling — two layers away from the root cause (#654
    // review). Refusing to start on misconfiguration is cheaper than slowly
    // discovering in production "why are there fewer pushes"
    if (e.WS_MAX_MD_CHANNELS_PER_USER < e.WS_MAX_SUBSCRIPTIONS) {
      ctx.addIssue({
        code: 'custom',
        path: ['WS_MAX_MD_CHANNELS_PER_USER'],
        message:
          `WS_MAX_MD_CHANNELS_PER_USER（${e.WS_MAX_MD_CHANNELS_PER_USER}）不能低于 ` +
          `WS_MAX_SUBSCRIPTIONS（${e.WS_MAX_SUBSCRIPTIONS}）：` +
          '否则单个页面就订不满，多出的行情频道被静默拒掉',
      });
    }
    if (e.NODE_ENV !== 'production') return;
    // fail-closed: production never falls back to dev defaults (auth bypass /
    // publicly derivable derived master key); missing values refuse to start
    // rather than silently degrading. AUTH_MODE=local explicitly chose not to
    // use Privy (constraints in the section above), so Privy's two keys aren't
    // required for it; the master key is required in both modes
    for (const key of [
      ...(e.AUTH_MODE === 'privy'
        ? (['PRIVY_APP_ID', 'PRIVY_APP_SECRET'] as const)
        : []),
      'CREDENTIALS_MASTER_KEY',
    ] as const) {
      if (!e[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} 为生产环境必填项`,
        });
      }
    }
  });

function isLoopbackHost(host: string): boolean {
  return (
    host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
  );
}

export const env = envSchema.parse(process.env);

/**
 * Inject the clientOrderId prefix by edition once (#893). Done at env parsing
 * rather than in index.ts: one-off scripts and bun test also get config via
 * this module, and different entry points must not differ in prefix; the
 * generator itself doesn't read env, and call sites must not each read their
 * own.
 */
setClientOrderIdEdition(env.HOKO_EDITION);

/**
 * Also register the platform's own credential material in the redact table.
 *
 * User credentials are registered at both ends of encrypt/decrypt in
 * crypto.ts, but these never go through that path: the master key and
 * Privy's app secret are "worst case once they appear in a log". The hosted
 * edition has a few more platform credentials (Broker master account Key,
 * internal endpoint signing key), registered likewise in their own config
 * modules.
 *
 * Empty strings are stopped by `registerSecret`'s minimum length check, so
 * leaving them unconfigured locally is fine.
 */
for (const secret of [
  env.CREDENTIALS_MASTER_KEY,
  env.PRIVY_APP_SECRET,
  // Platform trading credentials for dev integration (hosted by
  // lib/option-order.ts): they get encrypted, stored and then decrypted, and
  // registering at that moment is too late — register them at startup
  // (#683). Telegram / VAPID are registered by @hoko/notifications when read
  env.OKX_API_KEY,
  env.OKX_API_SECRET,
  env.OKX_API_PASSPHRASE,
  env.DERIBIT_API_KEY,
  env.DERIBIT_API_SECRET,
]) {
  registerSecret(secret);
}
// Old master keys kept during rotation likewise (#675)
// Register both the original literal and the canonical form (#701: for
// unpadded / base64url spellings the canonical form differs from the
// original)
for (const form of retiredKeySecretForms(env.CREDENTIALS_RETIRED_KEYS)) {
  registerSecret(form);
}

/**
 * Whether dev safety fallbacks are in effect (the single criterion for the
 * auth bypass / platform credential auto-hosting / derived master key).
 * When true, the schema guarantees non-production + loopback listener; any
 * new fallback point must reference this flag; no more checking NODE_ENV
 * separately.
 */
export const devFallbacksEnabled = env.ALLOW_DEV_FALLBACKS;

/**
 * Whether AUTH_MODE=local is in effect (#895). When true, the schema
 * guarantees a loopback listener, no Privy configured, no dev fallbacks, no
 * TRUST_PROXY, and a master key configured. Auth entry points (requireAuth,
 * verifyAccessToken, /ws handshake) recognize only this criterion; don't
 * read env.AUTH_MODE separately.
 */
export const localAuthMode = env.AUTH_MODE === 'local';
