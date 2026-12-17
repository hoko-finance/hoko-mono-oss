#!/bin/sh
# Entrypoint of the gateway image (docker/Dockerfile, target `gateway`):
# nginx serving the frontend baked into the image and proxying to the api(s).
# Everything deployment-specific comes from the environment, so one image
# runs in any login mode and with any set of services.
#
#   (no argument)   check the settings, prepare the config, run nginx
#   publish-web     copy the baked frontend into the /srv/web volume as a new
#                   release and exit (update.sh: publish while the running
#                   gateway keeps serving)
#
# Environment:
#   HOKO_SERVICES       live (default) | paper | both — which api answers
#                       where (docker/nginx/default.conf):
#                         live   /api → live api;  /api-paper → 503
#                         paper  /api → paper api; /api-paper → 503
#                         both   /api → live api;  /api-paper → paper api
#   HOKO_AUTH_MODE      local (default) | privy
#   HOKO_PRIVY_APP_ID   required with privy, must be empty with local
#   HOKO_API_UPSTREAM / HOKO_PAPER_API_UPSTREAM
#                       host:port of the api behind /api and of the paper api
#                       behind /api-paper (both only); default: the two
#                       update.sh slots on this container's network
#                       (live 3001 / 3002, paper 3011 / 3012)
#   HOKO_WEB_RELEASES   1 = serve from the /srv/web volume, publishing the
#                       baked frontend into it first; unset = serve the baked
#                       frontend directly
set -eu

baked=/opt/hoko/web
web=/srv/web
state=/etc/nginx/hoko-state

# The api slots, by kind. Fixed per kind rather than per path so that a kind
# keeps its ports when HOKO_SERVICES changes (paper → both moves the paper
# api from /api to /api-paper, not to other ports); update.sh uses the same
# numbers.
LIVE_SLOTS='3001 3002'
PAPER_SLOTS='3011 3012'

fail() {
  echo "gateway: $*" >&2
  exit 1
}

publish_web() {
  id=$(date -u +%Y%m%d%H%M%S)
  mkdir -p "$web/releases"
  rm -rf "$web/releases/$id.tmp"
  cp -a "$baked" "$web/releases/$id.tmp"
  mv "$web/releases/$id.tmp" "$web/releases/$id"
  # One rename: the gateway never serves a half-copied build
  ln -sfn "releases/$id" "$web/current.next"
  mv -Tf "$web/current.next" "$web/current"
  ls -1d "$web"/releases/* | sort | head -n -3 | xargs -r rm -rf
  echo "gateway: web release $id published"
}

if [ "${1:-}" = publish-web ]; then
  publish_web
  exit 0
fi
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

services=${HOKO_SERVICES:-live}
case "$services" in
  live | paper | both) ;;
  *) fail "HOKO_SERVICES must be live, paper or both, got '$services'" ;;
esac

mode=${HOKO_AUTH_MODE:-local}
app_id=${HOKO_PRIVY_APP_ID:-}
case "$mode" in
  local)
    # Same pairing the api enforces: a frontend asking for a login in front
    # of an api that verifies nobody, or the other way round, is refused
    [ -z "$app_id" ] ||
      fail 'HOKO_AUTH_MODE=local must not have HOKO_PRIVY_APP_ID set (use privy, or clear the key)'
    ;;
  privy)
    [ -n "$app_id" ] || fail 'HOKO_AUTH_MODE=privy needs HOKO_PRIVY_APP_ID'
    ;;
  *) fail "HOKO_AUTH_MODE must be local or privy, got '$mode'" ;;
esac
# Written into a script served to every visitor: allow only the characters a
# Privy App ID has, instead of escaping
case "$app_id" in
  *[!A-Za-z0-9_-]*) fail 'HOKO_PRIVY_APP_ID has unexpected characters' ;;
esac
# Optional: the Markets page's logos come from Brandfetch with it, from our
# own icons without. Public by design: it is part of every logo URL. Same
# character rule, same reason
brandfetch_id=${HOKO_BRANDFETCH_CLIENT_ID:-}
case "$brandfetch_id" in
  *[!A-Za-z0-9_-]*) fail 'HOKO_BRANDFETCH_CLIENT_ID has unexpected characters' ;;
esac

# upstream_file FILE HOST:PORT SLOTS: the servers of one api. A host name (a
# compose service, a k8s Service) is looked up at run time with `resolve`:
# a plain `server api:3001` makes nginx refuse to start while that name does
# not resolve yet, and would pin the address it saw at start forever after.
# Without one, the active slot first and the other as backup, so a switch by
# update.sh is a graceful reload.
upstream_file() {
  if [ -n "$2" ]; then
    ns=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)
    [ -n "$ns" ] || fail "no nameserver in /etc/resolv.conf for $2"
    case "$ns" in *:*) ns="[$ns]" ;; esac
    printf 'resolver %s valid=10s;\nserver %s resolve;\n' "$ns" "$2" > "$1"
  else
    set -- "$1" "" $3
    printf 'server 127.0.0.1:%s;\nserver 127.0.0.1:%s backup;\n' "$3" "$4" > "$1"
  fi
}

mkdir -p "$state"
ln -sf "/etc/nginx/conf.d/forwarding/$mode.conf" "$state/forwarding.conf"
# The upstream files are kept across restarts (update.sh rewrites them to
# switch slots, and that choice must survive a gateway restart), unless the
# set of services changed: then /api may now belong to the other kind, and a
# kept file would send it to the wrong api.
if [ "$(cat "$state/services" 2>/dev/null || true)" != "$services" ] ||
  [ ! -s "$state/upstream.conf" ] || [ ! -s "$state/upstream-paper.conf" ]; then
  if [ "$services" = paper ]; then
    upstream_file "$state/upstream.conf" "${HOKO_API_UPSTREAM:-}" "$PAPER_SLOTS"
  else
    upstream_file "$state/upstream.conf" "${HOKO_API_UPSTREAM:-}" "$LIVE_SLOTS"
  fi
  # Always written: nginx needs a server in every upstream block it loads,
  # and in the other modes the gate below keeps anything from reaching it
  upstream_file "$state/upstream-paper.conf" "${HOKO_PAPER_API_UPSTREAM:-}" "$PAPER_SLOTS"
  printf '%s\n' "$services" > "$state/services"
fi
# /api-paper only exists with both. 503 otherwise, not the SPA fallback: the
# web reads a 5xx from /api-paper/health as "the paper backend is not
# there", where an index.html with 200 would be a confusing non-answer.
if [ "$services" = both ]; then
  : > "$state/api-paper-gate.conf"
else
  printf 'return 503;\n' > "$state/api-paper-gate.conf"
fi
# apps/web/src/lib/runtime-config.ts; served with no-store (default.conf).
# `services` tells the web which apis this stack runs: whether it can switch
# between live and paper, and which one /api is
printf 'window.__HOKO_CONFIG__ = { privyAppId: "%s", brandfetchClientId: "%s", services: "%s" };\n' \
  "$app_id" "$brandfetch_id" "$services" > "$state/config.js"

if [ "${HOKO_WEB_RELEASES:-}" = 1 ]; then
  publish_web
else
  mkdir -p "$web"
  ln -sfn "$baked" "$web/current"
fi

exec nginx -g 'daemon off;'
