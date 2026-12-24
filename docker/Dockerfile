# Images of the self-hosted stack (docker/compose.yml), built with the
# repository root as the context:
#   `server`   api / engine / migrate of either kind, live or paper
#              (HOKO_PAPER; docker/server/entrypoint.sh)
#   `gateway`  nginx with the built frontend inside, configured from the
#              environment at start (docker/gateway/entrypoint.sh)
FROM oven/bun:1.5.0 AS deps
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS server
ENV NODE_ENV=production
LABEL org.opencontainers.image.licenses="Elastic-2.0"
COPY docker/server/entrypoint.sh /usr/local/bin/hoko-server
RUN chmod 0755 /usr/local/bin/hoko-server
# api | engine | migrate (docker/server/entrypoint.sh); other arguments run
# as given. Empty CMD: without arguments the role is HOKO_ROLE (default api)
ENTRYPOINT ["/usr/local/bin/hoko-server"]
CMD []

# The frontend, with no Privy App ID: the gateway hands it to the browser at
# start through /config.js (apps/web/src/lib/runtime-config.ts), together
# with which services this stack runs, so one image fits every .env
FROM deps AS web-build
ENV VITE_PRIVY_APP_ID=
RUN bun run --cwd apps/web build && test -s apps/web/dist/index.html

FROM nginx:1.27-alpine AS gateway
LABEL org.opencontainers.image.licenses="Elastic-2.0"
# coreutils: `head -n -3` and `mv -T` in the entrypoint's release publishing
RUN apk add --no-cache coreutils
COPY LICENSE /usr/share/licenses/hoko/LICENSE
COPY docker/nginx/ /etc/nginx/conf.d/
COPY --from=web-build /app/apps/web/dist /opt/hoko/web
COPY docker/gateway/entrypoint.sh /usr/local/bin/hoko-gateway
RUN chmod 0755 /usr/local/bin/hoko-gateway
ENTRYPOINT ["/usr/local/bin/hoko-gateway"]
# Empty on purpose: the base image's CMD would reach the entrypoint as
# arguments, and the entrypoint runs arguments instead of setting up
CMD []
