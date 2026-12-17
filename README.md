# Hoko Terminal

A self-hostable trading terminal for crypto **options and perpetual futures**
on **OKX, Bitget and Deribit**: one interface for placing orders across
exchanges with your own API keys, platform-side take-profit / stop-loss
(staged, trailing, chase), position and liquidation-risk monitoring, and
Telegram / Web Push notifications. The web app is an installable PWA with an
English and Chinese interface.

Hoko Terminal is **source-available**, not open source: the code is public
under the [Elastic License 2.0](LICENSE), which restricts offering it as a
service to others (see below).

[中文说明](#中文说明)

## License in brief

This summary is for convenience only; the [LICENSE](LICENSE) file is what
applies.

- **Free to use for yourself.** Run it, study it, and modify it for your own
  trading or your organization's internal use, at no cost.
- **Your changes stay yours.** You do not have to publish your modifications.
- **No hosting it for others.** You may not provide the software to third
  parties as a hosted or managed service — paid or free.
- Keep the license and copyright notices, and mark files you modified if you
  redistribute the code.

## Trademarks

The name **Hoko** and the Hoko logo are **not** covered by the Elastic License
2.0 or by any other license in this repository. Do not use them to name or
brand your fork, product or service.

## Third-party notices

The charting library [Vela](https://velacharts.dev) (`@luxalgo/vela`, by
LuxAlgo) is licensed under the Apache License 2.0. Its LICENSE and NOTICE ship
in [`apps/web/public/licenses/vela/`](apps/web/public/licenses/vela/) and are
served by the web app at `/licenses/vela/`. The NOTICE requires a visible Vela
attribution on every screen that shows a chart: keep the built-in mark, or
replace it with an equivalent one (the name "Vela" and a link to the project
page) on the same screen.

## Architecture

```
apps/
  web       React 19 + Vite + Tailwind, PWA — the trading UI (never sees keys)
  api       Hono on Bun — REST + WebSocket for the UI, auth, order entry
  engine    long-running Bun process — exchange WebSocket pool, conditional
            order monitoring, trailing / chase, liquidation alerts
packages/   shared code: exchange adapters, schemas, database, key encryption,
            take-profit / stop-loss domain logic, risk math, notifications, UI
```

Data lives in PostgreSQL 18 and Redis 8. Only `api` and `engine` ever talk to
exchanges or decrypt API keys.

Charts use the open-source core of [Vela](https://velacharts.dev) (drawing
tools, indicators and keyboard shortcuts included; see "Third-party notices"
above). TradingView Advanced Charts is not included.

## Security model

- Exchange API keys are stored with **envelope encryption**: each key is
  encrypted with its own data key, which is in turn encrypted with a master key
  (`CREDENTIALS_MASTER_KEY`) that never goes into the database.
- Plaintext keys exist only briefly in the memory of `api` / `engine`. They are
  **never written to disk, logs or error reports**, and never sent to the
  browser.
- Use exchange API keys **without withdrawal permission**, and restrict them to
  your server's IP address where the exchange allows it.
- Report vulnerabilities privately — see [SECURITY.md](SECURITY.md).

## Run it with Docker

The simplest way to run it: the whole stack (PostgreSQL, Redis, api,
engine and the web app behind one nginx gateway) in Docker. Two ways, the
same stack and the same settings: prebuilt images (no source code, no
build) or built from this repository. Requirements: Docker with Compose v2
(and Git to build from source). Images are published for `linux/amd64` and
`linux/arm64` (Apple silicon, Graviton, Raspberry Pi 4/5).

### Prebuilt images

Download two files, fill in three secrets, start:

```bash
mkdir hoko && cd hoko
curl -fsSLo docker-compose.yml https://github.com/hoko-finance/hoko-mono-oss/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/hoko-finance/hoko-mono-oss/releases/latest/download/env.example
```

The database password and the two encryption keys (once; keep them, see
below):

```bash
sed -i.bak \
  -e "s|^POSTGRES_PASSWORD=$|POSTGRES_PASSWORD=$(openssl rand -hex 16)|" \
  -e "s|^HOKO_MASTER_KEY=$|HOKO_MASTER_KEY=$(openssl rand -base64 32)|" \
  -e "s|^HOKO_PAPER_MASTER_KEY=$|HOKO_PAPER_MASTER_KEY=$(openssl rand -base64 32)|" \
  .env && rm .env.bak
```

Pick what runs with `HOKO_SERVICES` in `.env` (`live` by default, see
[Live, paper or both](#live-paper-or-both)), then:

```bash
docker compose up -d
```

Open <http://localhost:8080> (`HOKO_PORT` in `.env`). The first start runs
the database migrations before the api comes up.

Update, pin a version, roll back:

```bash
docker compose pull && docker compose up -d --remove-orphans
```

`HOKO_VERSION` in `.env` picks the image tag: `latest` (default), a version
such as `1.2.0` or `1.2`, or `sha-<7 chars>` for one exact build. Set it
and run the same command to pin or roll back. An update restarts api and
engine in place: a few seconds without service (building from source
avoids that, below).

After changing `HOKO_SERVICES`, stop everything once so the kind you left
out does not keep running (its data stays in its volume), then start again:

```bash
docker compose --profile both down && docker compose up -d
```

Logs: `docker compose logs -f api-blue engine-blue` (live),
`api-paper-blue engine-paper-blue` (paper). The service names are those of
the from-source stack on purpose: an install can switch to building from
source at any time by putting its `.env` into the clone as `docker/.env`
and running `./docker/update.sh`, and keeps its data.

### Build from source

For changing the code, or updating without any interruption.

```bash
git clone https://github.com/hoko-finance/hoko-mono-oss.git hoko && cd hoko
./docker/update.sh
```

The first run creates `docker/.env` (with a generated database password
and encryption keys), builds the images and starts everything. Then open
<http://localhost:8080> (`HOKO_PORT` in `docker/.env`) and bind an exchange
API key on the account page.

`docker/.env` is the stack's own settings file, documented line by line in
`docker/.env.example` (the same file a release ships as `env.example`); the
root `.env` is only for running the processes without Docker (below).

### Live, paper or both

`HOKO_SERVICES` in `.env` (`docker/.env` when building from source) picks
what runs:

| Value | Runs | The web app |
| --- | --- | --- |
| `live` (default) | live trading with your exchange API keys | live only; paper trading is shown as not running here |
| `paper` | paper trading only: simulated orders against live market data, no exchange keys | paper only; choosing Hoko Terminal in the product menu opens Hoko's hosted live terminal |
| `both` | both side by side | switches between live and paper in place (settings, and the product menu at the top left) |

The two kinds never share data: each has its own database (`hoko` and
`hoko_paper` on the bundled PostgreSQL), its own Redis server and its own
encryption key, and the paper database carries an identity stamp that keeps
a live process off it (and a paper process off any other). Changing
`HOKO_SERVICES` later keeps both kinds' data: run `./docker/update.sh
--no-pull` (prebuilt images: the two commands above); the kind you leave
out is stopped, not deleted.

`HOKO_MASTER_KEY` (live) and `HOKO_PAPER_MASTER_KEY` (paper) are generated
on the first run of `./docker/update.sh` (prebuilt images: the `sed`
command above). The live services refuse to start without
`HOKO_MASTER_KEY`; `paper` alone does not need it.

With `paper` or `both`, `HOKO_PAPER_ALLOWED_EMAILS` (privy login only) limits
paper trading to the listed login emails (comma-separated; empty = anyone
who can sign in). With `both`, people not listed keep live trading: a
switch to paper sends them back to live with a notice.

### Updating and everyday commands (from source)

```bash
./docker/update.sh            # git pull, rebuild, rolling restart
./docker/update.sh --no-pull  # rebuild what is checked out

docker compose -f docker/compose.yml ps
docker compose -f docker/compose.yml logs -f api-blue engine-blue   # live (or the -green slot after an update)
docker compose -f docker/compose.yml logs -f api-paper-blue         # paper
docker compose -f docker/compose.yml down                           # stop (data stays in volumes)
```

The app keeps serving during an update: images are built while the old
version runs, and each api / engine starts in its other slot (blue / green)
before the old slot stops. An update that changes the gateway itself (its
settings such as `HOKO_SERVICES`, `HOKO_AUTH_MODE` or `HOKO_PORT`, or its
nginx configuration) recreates it, and the app is unreachable for a few
seconds. Keep `docker/.env`: the database password and both encryption keys
are needed to read the data in the volumes again.

### Login and exposure

- **`HOKO_AUTH_MODE=local`** (default): no login, one local user, the app
  bound to `127.0.0.1`. Anyone who can reach it is that user, so do not
  expose it.
- **`HOKO_AUTH_MODE=privy`**: real user accounts through
  [Privy](https://privy.io), required whenever someone else can reach the
  app (a tunnel, a reverse proxy). Fill in the `HOKO_PRIVY_*` keys, set
  `HOKO_TRUST_PROXY=1`, serve the app over HTTPS, add that origin to the
  Privy app's allowed origins and set it as `HOKO_PUBLIC_ORIGIN`. Live and
  paper share the login: one session works for both.

## Self-hosting from source

For development, or to run the processes yourself without Docker.

Requirements: [Bun](https://bun.sh) (version in `package.json` →
`packageManager`), Docker (or your own PostgreSQL 18 + Redis 8), Git.

```bash
bun install
docker compose up -d              # postgres:5432 + redis:6379
cp .env.example .env
```

Edit `.env`. The minimum for a local single-user setup is:

```bash
# Generate once per installation and keep it safe: losing it means every
# stored API key has to be entered again.
CREDENTIALS_MASTER_KEY=<output of: openssl rand -base64 32>
# Single local user, no external login provider (see "Authentication" below)
AUTH_MODE=local
```

Then create the database schema and start the three processes (each in its
own terminal):

```bash
bun run db:migrate
bun run dev:api                   # http://localhost:3001
bun run dev:engine
bun run dev:web                   # http://localhost:5173
```

Open http://localhost:5173 and bind an exchange API key on the account page.

To run without file watching, use `bun run --cwd apps/api start` and
`bun run --cwd apps/engine start`, and serve the static build from
`bun run --cwd apps/web build` (`apps/web/dist`) with any web server that
falls back to `index.html` for client-side routes. If the web app is served
from an origin other than `http://localhost:5173`, add that origin to
`CORS_ORIGINS` and point `VITE_API_URL` at the API server before building.

All configuration is read from the single `.env` at the repository root;
environment variables already set in the process take precedence.
`.env.example` documents every key.

### Authentication

- **`AUTH_MODE=local`** — no login provider. Every request is treated as one
  local user. Because anyone who can reach the server would be that user,
  **the API server refuses to start unless `HOST` is a loopback address**
  (`127.0.0.1`, `::1`, `localhost`). To use it from another machine, tunnel
  to it (for example `ssh -L 5173:localhost:5173 -L 3001:localhost:3001 …`)
  instead of binding a public address.
- **`AUTH_MODE=privy`** (default) — real user accounts via
  [Privy](https://privy.io). Required if the server is reachable from a
  network. Set `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_VERIFICATION_KEY`
  and `VITE_PRIVY_APP_ID`.

`CREDENTIALS_MASTER_KEY` is required in both modes when
`NODE_ENV=production`.

### Optional integrations

Everything below is off unless configured; the terminal runs without any of
it.

| Integration | Enable with | When not configured |
| --- | --- | --- |
| Privy login | `AUTH_MODE=privy` + `PRIVY_*`, `VITE_PRIVY_APP_ID` | use `AUTH_MODE=local` |
| PostHog error reporting | `POSTHOG_PROJECT_TOKEN` (+ `POSTHOG_API_HOST`) | nothing is sent anywhere |
| Telegram notifications | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` | Telegram channel unavailable |
| Web Push notifications | `VITE_VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` | in-app notifications only |

PostHog, when enabled, sends error reports to **your** PostHog project, with
credentials and keys scrubbed before sending. No telemetry goes to Hoko.

### Exchange broker codes

Orders placed through the terminal carry a **broker code** that tells the
exchange which software the order came from (OKX: a prefix on the client order
id; Bitget: the `X-CHANNEL-API-CODE` request header). It is an attribution tag
sent in plain text to the exchange; it gives nobody access to your account.

- By default, OKX and Bitget orders carry **Hoko's** broker codes. Deribit has
  no default.
- Set your own with `BROKER_CODE_OKX`, `BROKER_CODE_BITGET`,
  `BROKER_CODE_DERIBIT`. Leaving a variable out, or setting it to an empty
  value, keeps the default.

Changing a broker code while orders are open can make those orders
unaddressable by client order id on OKX; change it when you have no open
orders.

### Exchange sign-up links

Where the interface links to an exchange's sign-up page, the links default to
**Hoko's invitation links** (sign-ups through them are credited to Hoko by the
exchange). They are build-time settings of the web app and can be replaced
with your own links or with plain sign-up links that carry no invitation code;
when no fee discount is configured, the discount wording is not shown.

Set `EXCHANGE_SIGNUP_LINKS` in `.env` to one line of JSON keyed by `okx`,
`bitget` and `deribit`; exchanges you leave out keep the default. Each entry
takes `url` (required, https), `rebatePct` (1–100; omit it for a plain link
with no discount wording) and optionally `kind` (`cashback` or `discount`).
An invalid value fails the web build instead of shipping half a
configuration. See `.env.example` for an example.

### Client order id prefix

`HOKO_EDITION` decides the prefix of the client order ids this software
generates (`ho` for this source-available build). It defaults to `oss`; you do
not need to set it.

## Development

```bash
bun run typecheck && bun test && bun run lint
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and
[AGENTS.md](AGENTS.md) for the codebase conventions. This repository is
exported from Hoko's upstream repository; accepted pull requests are applied
upstream and come back with the next export.

## Disclaimer

This software places real orders on real exchanges with real money. It is
provided as is, without warranty (see [LICENSE](LICENSE)). Test with exchange
demo/testnet accounts first. You are responsible for your keys, your
deployment and your trades.

---

## 中文说明

Hoko Terminal 是一个可自部署的加密**期权与永续合约**交易终端，支持 **OKX、Bitget、
Deribit**：用你自己的 API Key 跨交易所下单，平台侧止盈止损（分批、移动、追价）、
仓位与爆仓风险盯盘、Telegram / Web Push 通知。前端是可安装的 PWA，界面中英双语。

**源码公开（source-available），不是开源软件**：代码以
[Elastic License 2.0](LICENSE) 公开。许可要点（以 LICENSE 原文为准）：

- **自用免费**：自己交易或组织内部使用，可运行、研究、修改。
- **改动不必公开**。
- **禁止对外托管提供服务**：不得把本软件作为托管或受管服务提供给第三方，收费免费都不行。
- 再分发时保留许可与版权声明，并标注你改过的文件。

**商标**：「Hoko」名称与 Hoko logo **不在**本许可范围内，不得用于命名或标识你的
fork、产品或服务。

**安全**：API Key 信封加密存储（每把 Key 一个数据密钥，数据密钥再由不入库的主密钥
`CREDENTIALS_MASTER_KEY` 加密）；明文只在 api / engine 内存中短暂存在，**不落盘、
不进日志、不进错误上报**，也不会发到浏览器。请使用**不带提币权限**的 Key，能绑 IP
白名单就绑。漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

**Docker 部署**（最简单的方式：PostgreSQL、Redis、api、engine 与网页都在 Docker 里，
由一个 nginx 网关对外）。两种方式，同一套服务、同一份配置：用预构建镜像（不要源码、不用构建），
或从本仓库源码构建。需要 Docker（Compose v2；源码构建另需 Git）。镜像有 `linux/amd64` 与
`linux/arm64` 两种架构。

**用预构建镜像**：下载两个文件，填三个密钥，启动。

```bash
mkdir hoko && cd hoko
curl -fsSLo docker-compose.yml https://github.com/hoko-finance/hoko-mono-oss/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/hoko-finance/hoko-mono-oss/releases/latest/download/env.example
sed -i.bak \
  -e "s|^POSTGRES_PASSWORD=$|POSTGRES_PASSWORD=$(openssl rand -hex 16)|" \
  -e "s|^HOKO_MASTER_KEY=$|HOKO_MASTER_KEY=$(openssl rand -base64 32)|" \
  -e "s|^HOKO_PAPER_MASTER_KEY=$|HOKO_PAPER_MASTER_KEY=$(openssl rand -base64 32)|" \
  .env && rm .env.bak
docker compose up -d    # 首次启动先跑数据库迁移，再起 api
```

- 先在 `.env` 里用 `HOKO_SERVICES` 选好起哪些（见下），再 `up`。打开 <http://localhost:8080>
  （端口是 `.env` 的 `HOKO_PORT`）。
- 更新 / 固定版本 / 回滚：`docker compose pull && docker compose up -d --remove-orphans`；
  `.env` 的 `HOKO_VERSION` 选镜像标签：`latest`（缺省）、版本号如 `1.2.0` / `1.2`，或
  `sha-<7 位>` 指定某一次构建。更新时 api / engine 原地重启，中断几秒（源码构建的蓝绿滚动不中断）。
- 改了 `HOKO_SERVICES` 之后先全停一次，免得不再启用的那一边继续跑（数据还在卷里）：
  `docker compose --profile both down && docker compose up -d`。
- 日志：`docker compose logs -f api-blue engine-blue`（实盘）、`api-paper-blue engine-paper-blue`
  （模拟）。服务名故意与源码构建的那套一致：随时可以把 `.env` 放进克隆下来的仓库当
  `docker/.env`、跑 `./docker/update.sh` 换成源码构建，数据不丢。

**从源码构建**（要改代码，或者更新时一点都不中断）：

```bash
git clone https://github.com/hoko-finance/hoko-mono-oss.git hoko && cd hoko
./docker/update.sh      # 首次：生成 docker/.env（含数据库口令与加密密钥）、构建、启动
```

然后打开 <http://localhost:8080>（端口是 `docker/.env` 的 `HOKO_PORT`）。`docker/.env` 是
这套部署自己的配置文件，逐项说明见 `docker/.env.example`（release 附带的 `env.example` 就是
这一份）；仓库根的 `.env` 只给下面不用 Docker 的源码运行用。

- **只起实盘 / 只起模拟 / 两个都起**：`.env`（源码构建是 `docker/.env`）的 `HOKO_SERVICES`。
  - `live`（缺省）：实盘交易，用你自己的交易所 API Key；页面上模拟交易显示为未启动。
  - `paper`：只有模拟交易（真实行情、模拟成交，不需要交易所 Key）；左上角产品菜单选
    「Hoko Terminal」会打开 Hoko 托管的实盘终端。
  - `both`：两个都起，页面内（设置、左上角产品菜单）原地切换实盘 / 模拟；实盘走 `/api`，
    模拟走 `/api-paper`。
- **两边数据绝不混**：各自的数据库（同一个 PostgreSQL 里的 `hoko` 与 `hoko_paper`）、各自的
  Redis、各自的加密密钥；模拟库首次迁移时盖上 `paper` 身份戳，实盘进程拒绝在它上面启动，
  模拟进程也只认它。之后改 `HOKO_SERVICES` 再跑一次 `./docker/update.sh --no-pull` 即可
  （预构建镜像用上面那两条命令），不再启用的那一边只是停掉，数据还在。
- `HOKO_MASTER_KEY`（实盘）与 `HOKO_PAPER_MASTER_KEY`（模拟）首次跑 `./docker/update.sh` 时
  自动生成（预构建镜像用上面的 `sed` 命令填），务必保管好 `.env`：丢了就读不回卷里的数据。实盘缺 `HOKO_MASTER_KEY` 拒绝启动；只起 `paper` 不需要它。
- `HOKO_PAPER_ALLOWED_EMAILS`（仅 privy 登录、`paper` / `both` 时有效）：只放这些登录邮箱用
  模拟交易（逗号分隔，空 = 所有能登录的人）。`both` 时名单外的人照常用实盘，切到模拟会被
  切回实盘并提示。
- 源码构建的更新：`./docker/update.sh`（拉代码、重新构建、蓝绿滚动重启，期间不停服；改了网关自身的
  设置如 `HOKO_SERVICES` / `HOKO_AUTH_MODE` / `HOKO_PORT` 时会重建网关，中断几秒）。
  日常：`docker compose -f docker/compose.yml ps / logs -f api-blue / down`（`down` 不删数据）。
- 登录：`HOKO_AUTH_MODE=local`（缺省）不登录、只绑 `127.0.0.1`，不要对外暴露；要让别人访问
  （隧道、反代）就用 `privy`：填 `HOKO_PRIVY_*`、设 `HOKO_TRUST_PROXY=1`、走 HTTPS、把该
  origin 加进 Privy 应用并写进 `HOKO_PUBLIC_ORIGIN`。实盘与模拟共用登录。

**从源码自部署**（开发，或不用 Docker 自己跑各进程）：

```bash
bun install
docker compose up -d
cp .env.example .env    # 至少填 CREDENTIALS_MASTER_KEY（openssl rand -base64 32）与 AUTH_MODE=local
bun run db:migrate
bun run dev:api         # http://localhost:3001
bun run dev:engine
bun run dev:web         # http://localhost:5173
```

- `AUTH_MODE=local`：不接登录服务，所有请求视为同一个本地用户；为此 api **只允许监听
  环回地址**，`HOST` 设成非环回会拒绝启动。要从别的机器访问请走 SSH 隧道。
  需要对网络开放时用 `AUTH_MODE=privy`（默认）并配置 Privy。
- **可选集成**（不配也能跑，配了才有）：Privy 登录、PostHog 错误上报（只发到你自己的
  PostHog 项目，不向 Hoko 发送任何数据）、Telegram 通知、Web Push 通知。
- **broker 码**：订单会带一个交易所归因标签（OKX 是客户端订单号前缀，Bitget 是请求头），
  只用于告诉交易所订单来自哪个软件，不能访问你的账户。OKX / Bitget 默认是 Hoko 的码，
  Deribit 无默认值；用 `BROKER_CODE_OKX` / `BROKER_CODE_BITGET` / `BROKER_CODE_DERIBIT`
  填自己的码；不写这一行或设为空值，都用默认值。
  有挂单时别改 OKX 的码。
- **交易所注册链接**默认是 Hoko 的邀请链接，可用 `.env` 的 `EXCHANGE_SIGNUP_LINKS`
  （一行 JSON，键为 okx / bitget / deribit，没写到的沿用默认；格式见 `.env.example`）换成
  你自己的或不带邀请码的普通注册链接，写错会让前端构建直接失败。
- `HOKO_EDITION` 决定客户端订单号前缀，本版本默认 `oss`（前缀 `ho`），不用设置。
- 图表使用 Vela 开源核心（含画线工具、指标、快捷键），不含 TradingView 高级图表。
- 第三方许可：图表库 Vela（`@luxalgo/vela`，Apache-2.0）的 LICENSE 与 NOTICE 在
  `apps/web/public/licenses/vela/`。NOTICE 要求显示图表的每个页面都有可见的 Vela 署名：
  保留自带的标记，或在同一屏放等价署名（「Vela」字样加项目链接）。

本软件会用真实资金在真实交易所下单，按「现状」提供、不作任何担保；请先用交易所的
模拟盘 / 测试网验证。贡献代码前请读 [CONTRIBUTING.md](CONTRIBUTING.md)。
