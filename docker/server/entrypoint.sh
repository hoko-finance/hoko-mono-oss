#!/bin/sh
# Entrypoint of the server image (docker/Dockerfile, target `server`). One
# image plays both kinds of instance: HOKO_PAPER=1 makes api / engine /
# migrate the paper ones, unset the live ones (docker/compose.yml runs each
# kind against its own database and Redis).
#
#   api       the REST / WebSocket api
#   engine    the long-running engine (run exactly ONE per kind: it has no
#             leader election, apps/engine/src/lib/instance-guard.ts)
#   migrate   apply schema migrations under an advisory lock and exit (any
#             number may run at once). Paper: then stamp the database
#             'paper'. Live: then refuse a database stamped 'paper'
#   engine-health   liveness probe of the engine in this container: exit 0
#             healthy, 1 not (blocked event loop, or no task completing)
#   anything else is run as given (e.g. `bun …`, `sh`)
#
# With no argument the role comes from HOKO_ROLE (default api).
#
# Settings come from the environment. The plain names the processes read
# (DATABASE_URL, REDIS_URL, CREDENTIALS_MASTER_KEY, AUTH_MODE, PRIVY_*, …)
# win; otherwise the HOKO_-prefixed names of docker/.env.example fill them
# in, so `docker run --env-file docker/.env` works as well as compose.
#
#   HOKO_MIGRATE_ON_START=1   api / engine migrate before starting
set -eu

default() {
  # default NAME VALUE: set NAME to VALUE when NAME is unset or empty
  eval "cur=\${$1:-}"
  if [ -z "$cur" ] && [ -n "$2" ]; then
    export "$1=$2"
  fi
}

fail() {
  echo "hoko-server: $*" >&2
  exit 1
}

case "${HOKO_PAPER:-}" in
  1 | true) paper=1 ;;
  '' | 0 | false) paper=0 ;;
  *) fail "HOKO_PAPER must be 1 or empty, got '${HOKO_PAPER}'" ;;
esac

# Each kind has its own master key. The paper one also seals real secrets
# (the market-data API keys users enter in settings), and a shared key would
# let a leak of either database's ciphertext be read with the other's.
if [ "$paper" = 1 ]; then
  default CREDENTIALS_MASTER_KEY "${HOKO_PAPER_MASTER_KEY:-}"
else
  default CREDENTIALS_MASTER_KEY "${HOKO_MASTER_KEY:-}"
fi
default AUTH_MODE "${HOKO_AUTH_MODE:-local}"
default PRIVY_APP_ID "${HOKO_PRIVY_APP_ID:-}"
default PRIVY_APP_SECRET "${HOKO_PRIVY_APP_SECRET:-}"
default PRIVY_VERIFICATION_KEY "${HOKO_PRIVY_VERIFICATION_KEY:-}"
default TRUST_PROXY "${HOKO_TRUST_PROXY:-}"
default PAPER_ALLOWED_EMAILS "${HOKO_PAPER_ALLOWED_EMAILS:-}"
default CORS_ORIGINS "${HOKO_PUBLIC_ORIGIN:-}"
# The one public address the remote MCP endpoint and its OAuth sign-in
# announce. HOKO_PUBLIC_ORIGIN may list several origins for CORS; the api
# refuses a list here, so take the first. Empty → the local address the
# compose file passes (HOKO_LOCAL_ORIGIN = http://localhost:<HOKO_PORT>)
first_origin=$(printf '%s' "${HOKO_PUBLIC_ORIGIN:-}" | cut -d, -f1 | tr -d '[:space:]')
default PUBLIC_WEB_ORIGIN "${first_origin:-${HOKO_LOCAL_ORIGIN:-}}"
default NODE_ENV production
default TELEMETRY_DISABLED 1
default ENGINE_HEALTH_FILE /tmp/hoko-engine-health.json

# The api refuses to start without a master key too, but several layers
# later and without saying which setting of this stack feeds it. Said here,
# before anything touches the database, it names the line to fix.
require_key() {
  [ -n "${CREDENTIALS_MASTER_KEY:-}" ] && return 0
  if [ "$paper" = 1 ]; then
    fail 'the paper api / engine need HOKO_PAPER_MASTER_KEY (it encrypts the paper accounts and the market-data keys users enter). Set it in .env (docker/.env when built from source; openssl rand -base64 32), or run ./docker/update.sh, which generates it'
  fi
  fail 'HOKO_SERVICES=live or both runs the live api / engine, which encrypt your exchange API keys with HOKO_MASTER_KEY, and it is empty. Set it in .env (docker/.env when built from source; openssl rand -base64 32), or run ./docker/update.sh, which generates it. Keep it: losing it means binding every API key again. Only HOKO_SERVICES=paper runs without it'
}

migrate_script() {
  if [ "$paper" = 1 ]; then
    echo apps/api/scripts/paper/migrate.ts
  else
    echo apps/api/scripts/migrate-live.ts
  fi
}

prepare_schema() {
  if [ "${HOKO_MIGRATE_ON_START:-}" = 1 ]; then
    bun "$(migrate_script)"
  else
    # Exit 3 = migrations pending: say so and stop rather than run new code
    # on an old schema
    bun "$(migrate_script)" --check
  fi
}

if [ "$#" -eq 0 ]; then
  set -- "${HOKO_ROLE:-api}"
fi

case "${1:-}" in
  migrate)
    require_key
    cd /app
    exec bun "$(migrate_script)"
    ;;
  api)
    require_key
    cd /app
    prepare_schema
    # local mode only listens on loopback (the api refuses anything else);
    # privy is the mode meant to be reached over a network
    if [ "$AUTH_MODE" = privy ]; then default HOST 0.0.0.0; fi
    cd /app/apps/api
    exec bun run src/index.ts
    ;;
  engine)
    require_key
    cd /app
    prepare_schema
    cd /app/apps/engine
    exec bun run src/index.ts
    ;;
  engine-health)
    exec bun /app/apps/engine/scripts/health-check.ts
    ;;
  *)
    exec "$@"
    ;;
esac
