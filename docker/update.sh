#!/usr/bin/env bash
# Pulls the latest code, rebuilds and (re)starts the self-hosted stack.
#
#   ./docker/update.sh              git pull + rebuild + rolling restart
#   ./docker/update.sh --no-pull    rebuild what is checked out
#
# First run: creates docker/.env (with generated secrets) and starts what
# HOKO_SERVICES names. Later runs keep the app serving while they work: the
# images are built while the old containers run, the new frontend is
# published into the web volume as a new release, and each api / engine is
# started in its other slot (blue <-> green) before the old slot is stopped.
# A kind that HOKO_SERVICES no longer names is stopped (its data stays); a
# newly named one is started. Open WebSocket connections reconnect once.
#
# This is the from-source install. Without a clone, the same stack runs from
# the prebuilt images (docker-compose.yml + env.example from a release:
# README, "Prebuilt images"), updated with `docker compose pull` instead of
# this script. An install started that way switches to this one by moving
# its .env to docker/.env here and running this script: the project,
# service and volume names are the same, so it rolls the running services
# over like any update and keeps the data.
set -euo pipefail
cd "$(dirname "$0")"

pull=1
for arg in "$@"; do
  case "$arg" in
    --no-pull) pull=0 ;;
    -h | --help) sed -n '2,21p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n==> %s\n' "$*"; }

secret() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }

if [ ! -f .env ]; then
  log 'creating docker/.env from docker/.env.example'
  cp .env.example .env
  chmod 600 .env
fi
# Generated secrets: filled in once when empty (a .env copied and edited by
# hand gets them too), never replaced. Both master keys, whatever
# HOKO_SERVICES says now: switching to another set later must not start a
# kind without its key
if grep -qE '^(POSTGRES_PASSWORD|HOKO_MASTER_KEY|HOKO_PAPER_MASTER_KEY)=$' .env; then
  log 'generating secrets in docker/.env'
  pg=$(secret | tr -d '/+=' | cut -c1-32)
  key=$(secret)
  paper_key=$(secret)
  tmp=$(mktemp)
  awk -v pg="$pg" -v key="$key" -v paper_key="$paper_key" '
    /^POSTGRES_PASSWORD=$/ { print "POSTGRES_PASSWORD=" pg; next }
    /^HOKO_MASTER_KEY=$/ { print "HOKO_MASTER_KEY=" key; next }
    /^HOKO_PAPER_MASTER_KEY=$/ { print "HOKO_PAPER_MASTER_KEY=" paper_key; next }
    { print }
  ' .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
fi
# A .env from before this line existed, or edited by hand: without it a
# plain `docker compose up -d` starts no api at all
if ! grep -qE '^COMPOSE_PROFILES=' .env; then
  printf '\n# Do not edit: makes compose start only the services HOKO_SERVICES names.\nCOMPOSE_PROFILES=${HOKO_SERVICES}\n' >> .env
fi

env_value() {
  grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true
}
# The process environment wins over .env, as it does for compose itself
services=${HOKO_SERVICES:-$(env_value HOKO_SERVICES)}
services=${services:-live}
case "$services" in
  live) kinds='live' ;;
  paper) kinds='paper' ;;
  both) kinds='live paper' ;;
  *) echo "HOKO_SERVICES in docker/.env must be live, paper or both, got '$services'" >&2; exit 2 ;;
esac

# --profile replaces COMPOSE_PROFILES, so the selection is explicit here
dc() { docker compose --profile "$services" "$@"; }
# Every service of both kinds and both slots: to find, roll and stop
# services whatever HOKO_SERVICES says now
dc_all() {
  docker compose --profile live --profile paper \
    --profile live-green --profile paper-green "$@"
}

if [ "$pull" = 1 ]; then
  if git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then
    log 'git pull'
    git pull --ff-only
  else
    log 'no upstream branch to pull from; building what is checked out'
  fi
fi

log "building images for HOKO_SERVICES=$services (the running version keeps serving)"
dc build

# The slots of each kind; the gateway's entrypoint uses the same ports
api_svc() { if [ "$1" = live ]; then echo "api-$2"; else echo "api-paper-$2"; fi; }
engine_svc() { if [ "$1" = live ]; then echo "engine-$2"; else echo "engine-paper-$2"; fi; }
slot_port() {
  case "$1:$2" in
    live:blue) echo 3001 ;;
    live:green) echo 3002 ;;
    paper:blue) echo 3011 ;;
    paper:green) echo 3012 ;;
  esac
}
# Which upstream file names a kind's api: /api is the paper api only when
# paper runs alone
upstream_of() {
  if [ "$1" = paper ] && [ "$services" = both ]; then
    echo upstream-paper.conf
  else
    echo upstream.conf
  fi
}
kind_services() {
  if [ "$1" = live ]; then
    echo 'api-blue api-green engine-blue engine-green migrate redis'
  else
    echo 'api-paper-blue api-paper-green engine-paper-blue engine-paper-green migrate-paper paper-db redis-paper'
  fi
}

running() { [ -n "$(dc_all ps -q --status running "$1" 2>/dev/null)" ]; }

# Waits until an api answers on its port through the gateway's network
wait_api() {
  for _ in $(seq 1 90); do
    if dc exec -T gateway wget -qO- "http://127.0.0.1:$1/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

port_of() {
  p=${HOKO_PORT:-$(env_value HOKO_PORT)}
  echo "${p:-8080}"
}

# A kind HOKO_SERVICES no longer names: stop and remove its containers. Its
# database and Redis volume stay, so naming it again brings its data back
for kind in live paper; do
  case " $kinds " in *" $kind "*) continue ;; esac
  # shellcheck disable=SC2046
  if [ -n "$(dc_all ps -aq $(kind_services "$kind") 2>/dev/null)" ]; then
    log "HOKO_SERVICES=$services: stopping the $kind services (their data stays)"
    # shellcheck disable=SC2046
    dc_all rm -sf $(kind_services "$kind")
  fi
done

if ! running gateway; then
  log 'starting the stack'
  dc up -d
  for kind in $kinds; do
    if ! wait_api "$(slot_port "$kind" blue)"; then
      echo "the $kind api did not come up; see: docker compose -f docker/compose.yml logs $(api_svc "$kind" blue)" >&2
      exit 1
    fi
  done
  log "ready: http://localhost:$(port_of) (HOKO_SERVICES=$services)"
  exit 0
fi

gateway_id() { dc ps -q gateway 2>/dev/null || true; }

# What the running gateway serves with: its nginx configuration and its
# entrypoint. A new gateway image with the same two only brings a new
# frontend, which publish-web delivers without touching the container.
gateway_fingerprint_running() {
  dc exec -T gateway sh -c \
    'cat /usr/local/bin/hoko-gateway; find /etc/nginx/conf.d -type f | sort | xargs cat' \
    2>/dev/null | cksum
}
gateway_fingerprint_built() {
  docker run --rm --entrypoint sh hoko-gateway:latest -c \
    'cat /usr/local/bin/hoko-gateway; find /etc/nginx/conf.d -type f | sort | xargs cat' |
    cksum
}

# Compose's own record of the gateway's definition (environment, ports,
# volumes) against the definition now; differs after HOKO_SERVICES,
# HOKO_AUTH_MODE, HOKO_PRIVY_APP_ID, HOKO_BRANDFETCH_CLIENT_ID, HOKO_BIND,
# HOKO_PORT or the compose file changed
gateway_definition_changed() {
  current=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' \
    "$(gateway_id)" 2>/dev/null || true)
  [ "$current" != "$(dc config --hash gateway | awk '{ print $2 }')" ]
}

# nginx writes its pid file only once it has started, and `nginx -s reload`
# fails before that. A gateway that was just recreated is in that state for
# a moment; reloading it straight away aborted an update halfway once, with
# the old slot already cut off.
reload_gateway() {
  for _ in $(seq 1 30); do
    if dc exec -T gateway test -s /run/nginx.pid 2>/dev/null; then
      dc exec -T gateway nginx -s reload
      return 0
    fi
    sleep 1
  done
  echo 'the gateway did not start; see: docker compose -f docker/compose.yml logs gateway' >&2
  return 1
}

for kind in $kinds; do
  if [ "$kind" = live ]; then migrate=migrate; else migrate=migrate-paper; fi
  log "database migrations ($kind)"
  dc run --rm "$migrate"
done

log 'publishing the new frontend'
# Runs the new gateway image against the web volume only (no ports, not the
# running container): the running gateway serves the new release at once
dc run --rm --no-deps gateway publish-web
# The gateway container is replaced only when what it runs with changed: its
# definition in compose (HOKO_SERVICES included), or the nginx configuration
# / entrypoint in its image. The api slots live in the gateway's network
# namespace, so a replaced gateway cuts the running slots off: nothing
# answers until the new slots below are up. Every other update keeps the
# gateway and only reloads it.
gateway_recreated=0
if gateway_definition_changed ||
  [ "$(gateway_fingerprint_running)" != "$(gateway_fingerprint_built)" ]; then
  log 'the gateway itself changed: recreating it; the app is unreachable until the new api slots are up'
  dc up -d --no-deps --force-recreate gateway
  gateway_recreated=1
fi
reload_gateway

# switch_to KIND SLOT: point the kind's upstream file at SLOT first, the
# other slot as backup
switch_to() {
  port=$(slot_port "$1" "$2")
  if [ "$2" = blue ]; then other=$(slot_port "$1" green); else other=$(slot_port "$1" blue); fi
  dc exec -T gateway sh -c \
    "printf 'server 127.0.0.1:$port;\\nserver 127.0.0.1:$other backup;\\n' > /etc/nginx/hoko-state/$(upstream_of "$1")"
  reload_gateway
}

for kind in $kinds; do
  if running "$(api_svc "$kind" green)"; then
    active=green; next=blue
  elif running "$(api_svc "$kind" blue)"; then
    active=blue; next=green
  else
    # Newly named by HOKO_SERVICES (or stopped by hand): nothing to roll
    log "starting the $kind api / engine"
    dc up -d "$(api_svc "$kind" blue)" "$(engine_svc "$kind" blue)"
    if ! wait_api "$(slot_port "$kind" blue)"; then
      echo "the $kind api did not come up; see: docker compose -f docker/compose.yml logs $(api_svc "$kind" blue)" >&2
      exit 1
    fi
    switch_to "$kind" blue
    continue
  fi

  log "starting the $kind api / engine in the $next slot"
  dc_all up -d --no-deps "$(api_svc "$kind" "$next")" "$(engine_svc "$kind" "$next")"

  log "waiting for $(api_svc "$kind" "$next")"
  if ! wait_api "$(slot_port "$kind" "$next")"; then
    echo "$(api_svc "$kind" "$next") did not become healthy." >&2
    echo "logs: docker compose -f docker/compose.yml logs $(api_svc "$kind" "$next")" >&2
    if [ "$gateway_recreated" = 1 ]; then
      # The old slot lost its network with the old gateway: leave the new
      # one running for its logs, there is nothing left to fall back to
      echo "the gateway was recreated, so the $active slot is unreachable too;" >&2
      echo "fix the cause and run ./docker/update.sh --no-pull again." >&2
    else
      echo "the $active slot keeps serving." >&2
      dc_all stop "$(api_svc "$kind" "$next")" "$(engine_svc "$kind" "$next")" || true
    fi
    exit 1
  fi

  log "switching the gateway to $(api_svc "$kind" "$next")"
  switch_to "$kind" "$next"
  # Requests already on the old slot finish; new ones go to the new slot
  sleep 5

  log "stopping the $kind $active slot"
  dc_all rm -sf "$(api_svc "$kind" "$active")" "$(engine_svc "$kind" "$active")" >/dev/null
done

log "updated: HOKO_SERVICES=$services, http://localhost:$(port_of)"
