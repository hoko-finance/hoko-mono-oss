# AGENTS.md

Conventions for anyone — human or coding agent — changing this repository.
Read it before your first change; reviewers hold pull requests to it.
`CLAUDE.md` only imports this file, so there is a single copy.

Hoko Terminal is a trading terminal for crypto options and perpetual futures on
OKX, Bitget and Deribit. See [README.md](README.md) for what it does and how to
run it, and [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request process.

## Tech stack

| Area | Choice | Notes |
| --- | --- | --- |
| Runtime | **Bun** | All server processes and scripts run with `bun run`, not node/tsx |
| Workspaces | **Bun workspaces** (`bun.lock`) | `apps/*`, `packages/*`, `tests`; internal deps use `workspace:*` |
| Language | **TypeScript** | `strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`, `noEmit` everywhere |
| Validation / types | **Zod 4** | One definition = runtime validation + type + OpenAPI docs |
| Database | **PostgreSQL 18** + **Drizzle ORM** + drizzle-zod | Dedicated pg schema `hoko`; migrations in `packages/db/drizzle` |
| Cache / bus | **Redis 8** + ioredis | Rate limits, distributed locks, market-data fan-out, leader election |
| Style | **Biome** (`biome.jsonc`) | Single quotes, 2 spaces, width 80, organized imports, zero warnings |
| Tests | **bun test** | Unit tests next to the code; cross-app tests in the root `tests/` |
| Error reporting | PostHog (optional) | `packages/telemetry`; off when not configured |

Versions are whatever the `package.json` files say. React, TypeScript and Zod
are pinned once in the root `workspaces.catalog`; sub-packages use
`"catalog:"` — do not pin those versions in a sub-package.

## Layout

```
apps/
  web      Trading UI: React 19 + Vite + Tailwind 4 + shadcn/ui, PWA
  api      Hono on Bun: REST/OpenAPI, auth, order entry, WebSocket for the UI
  engine   Long-running Bun process: exchange WebSocket pool, conditional order
           monitoring, trailing / chase, liquidation alerts
packages/
  schemas            Shared Zod schemas (single source of validation, types, API docs)
  exchange-adapters  Unified exchange adapter layer (native OKX / Bitget / Deribit)
  db                 Drizzle schema, migrations, client (postgres.js)
  credential-crypto  API key envelope encryption and master key ring (pure functions)
  tpsl-domain        Take-profit / stop-loss domain logic shared by api and engine
  position-risk      Position and risk calculations (pure)
  public-candles     Exchanges' public candle wire format: symbol mapping, row parsing, history-page requests (pure; shared by the adapters and the web)
  paper-exchange     Paper trading rules / matching / margin (pure; api and engine only)
  paper-venue        Paper trading storage: paper_* tables, wallet lock, instance identity (api and engine only)
  notifications      Telegram (Bot API) and Web Push
  telemetry          Error reporting, console capture, redaction of secrets
  ui                 Shared UI components (shadcn style: Radix + CVA + tailwind-merge)
  avatars            Placeholder avatar generation
tests/               Cross-app contract and race-condition tests
```

## Security boundaries (hard rules)

- **Only `api` and `engine` may talk to exchange APIs or hold decrypted user
  API keys.** Plaintext keys live briefly in memory only: **never write them to
  disk, never log them, never put them in error reports**, never send them to
  the browser.
- **`web` never touches secrets.** Only `VITE_`-prefixed variables reach the
  web build (the two PostHog values are injected explicitly by name in
  `apps/web/vite.config.ts`, not by prefix). Anything you add with a `VITE_`
  prefix is public.
- `credential-crypto` may be imported only by `api` and `engine`; `web` and
  the pure shared packages cannot import the exchange adapters or the
  database. These boundaries are enforced by `noRestrictedImports` in
  `biome.jsonc` — do not loosen them to make an import work.
- Configuration comes from the single **root `.env`** (api/engine load it
  themselves; web uses `envDir`). Do not add per-app env files. Variables
  already set in the process take precedence over the file.
- Unsafe configurations fail closed: the API server refuses to start rather
  than silently degrade (for example missing production secrets, development
  fallbacks or `AUTH_MODE=local` on a non-loopback `HOST`). Keep new checks in
  that style.
- **Paper trading is a separate instance, never a mode of a live one.** It is
  the same code run with `HOKO_PAPER=1` (set in the process environment, not in
  `.env`) against its **own** PostgreSQL and Redis. The database carries an
  identity stamp: api and engine refuse to start when the stamp and
  `HOKO_PAPER` disagree, and a fresh paper database is stamped once by hand
  (`bun apps/api/scripts/paper/check-instance.ts --stamp paper`, which refuses
  any database that has ever had a user). Its Redis must run with
  `appendonly yes` (leverage settings live only there), and it must be its
  own Redis server, not another db index of the live one (Pub/Sub is
  server-wide). The Docker stack in `docker/` runs it that way
  (`HOKO_SERVICES=paper|both`: its own database, Redis server and master key,
  stamped by its `migrate`), both when built from source
  (`docker/compose.yml`) and from the prebuilt images
  (`docker/compose.release.yml`).

## Development

```bash
bun install
docker compose up -d          # postgres:5432 + redis:6379
cp .env.example .env
bun run db:migrate
bun run dev:api               # localhost:3001
bun run dev:web               # localhost:5173
bun run dev:engine
```

Must pass before every pull request:

```bash
bun run typecheck && bun test && bun run lint
```

- `typecheck` covers every workspace, including the root `tests/`.
- Tests that need PostgreSQL/Redis skip with a warning when the containers are
  down; `REQUIRE_TEST_INFRA=1 bun test` turns that into a failure. Run the full
  suite at least once before opening a pull request: Bun runs test files in
  one process with a shared module registry, so cross-file pollution only shows
  up in a full run.
- `lint` is Biome; the pre-commit hook (installed by `bun install`) runs it on
  staged files.

Scripts that connect to real exchanges are **not** part of `bun test`, because
they place real orders. They are opt-in, and their preconditions and safety
checks are written at the top of each script. Use demo/testnet accounts.

## Conventions

- **Comments explain why, not what.** Many decisions in this codebase survive
  only because the comment next to them records the incident or exchange
  behavior that forced them. Read and understand a comment before deleting it;
  when you work around something non-obvious, leave the reason in the code.
- **Accepted is not filled.** An exchange's acknowledgement only proves it
  received the request. The final state of an order must always be read back;
  never infer it from the response to the write.
- **Read the exchange's official API documentation before writing exchange
  code** — request parameters, response fields, rate limits and error codes.
  Do not build parameters from memory. Cite the documentation section in the
  pull request.
- **Logic shared by apps lives in `packages/`.** Take-profit / stop-loss,
  risk calculations and the exchange adapters are separate packages precisely
  so that `api` and `engine` never carry two copies.
- **Shared schemas in `packages/schemas`.** Define a shape once with Zod and
  derive types from it.
- **Migrations** are generated with `bun run db:generate`; never hand-edit
  files in `packages/db/drizzle`. Migrations are additive so that the
  previous release keeps working against the new schema; a migration that
  rewrites a whole table needs a maintenance window and must say so in the
  pull request.
- **Database connections are a budget.** Every long-running process has a
  pool size; the quotas and the reasoning live in `packages/db/src/client.ts`
  and a test guards the total. A new long-running process must take its share
  from that budget.
- **Icons have one source**: `apps/web/public/logo.svg`. All generated icons
  come from `bun run icons:gen`; do not edit the generated files.
- `apps/web/src/lib/vela/` contains compiled output (`.js` + `.d.ts`).
- **Charts: Vela open-source core only** (`@luxalgo/vela`, Apache-2.0).
  `@luxalgo/vela-pinets` is AGPL-3.0 and must never be added; paid Vela Pro
  packages are not part of this repository. Vela's bundled market-data
  providers (`@luxalgo/vela/providers/*`, Apache-2.0 like the rest of the
  core; the browser reads the exchange's public API directly) feed only the
  view-only Markets page's extra venues (`apps/web/src/lib/markets/venues.ts`);
  trading charts read candles from our own API
  (`apps/web/src/lib/vela/provider.js`) so they show the price of the venue
  and environment the order goes to. The version is pinned exactly and
  `apps/web/public/licenses/vela/` must match the installed LICENSE / NOTICE;
  never hide the Vela attribution mark without an equivalent visible
  attribution on the same screen. `tests/vela-license.test.ts` enforces all of
  this.
- **Exchange adapters are native implementations.** `ccxt` is a declared
  dependency of `exchange-adapters` but is not used by the OKX, Bitget or
  Deribit adapters; do not route existing adapters through it. Its capability
  flags describe which endpoints exist, while this codebase declares
  capabilities from tested behavior. If it is ever used for a new exchange, it
  stays an internal detail of that adapter and its types do not leak into the
  adapter interface.
