# syntax=docker/dockerfile:1
FROM node:22.23.4-alpine AS build
RUN npm install -g pnpm@10.22.0
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY packages/stats/package.json packages/stats/
COPY packages/telemetry/package.json packages/telemetry/
COPY packages/streaming/package.json packages/streaming/
COPY packages/conformance/package.json packages/conformance/
COPY packages/sdk-node/package.json packages/sdk-node/
COPY packages/sdk-browser/package.json packages/sdk-browser/
COPY packages/sdk-edge/package.json packages/sdk-edge/
COPY packages/sdk-react/package.json packages/sdk-react/
COPY packages/admin-client/package.json packages/admin-client/
COPY packages/cli/package.json packages/cli/
COPY apps/server/package.json apps/server/
COPY apps/admin/package.json apps/admin/
COPY apps/relay/package.json apps/relay/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @flagship/core --filter @flagship/stats --filter @flagship/telemetry --filter @flagship/streaming --filter @flagship/node --filter @flagship/server --filter @flagship/relay --filter @flagship/admin build \
 && pnpm --filter @flagship/server deploy --prod --legacy /out \
 && cp -r apps/admin/dist /out/admin \
 && pnpm --filter @flagship/relay deploy --prod --legacy /relay \
 && mkdir -p /relay-data

# The relay: `docker build --target relay .`. Configured through FLAGSHIP_UPSTREAM_URL
# and the other FLAGSHIP_RELAY_* settings; see the relay section of docs/DESIGN.md.
FROM gcr.io/distroless/nodejs22-debian12:nonroot AS relay
WORKDIR /app
COPY --from=build /relay /app
# /data belongs to nonroot, so a volume mounted there starts out writable for
# the bundle and the event buffer.
COPY --from=build --chown=65532:65532 /relay-data /data
ENV NODE_ENV=production
USER nonroot:nonroot
EXPOSE 8090
CMD ["dist/main.js"]

# The server and admin UI, the default target.
FROM gcr.io/distroless/nodejs22-debian12:nonroot AS server
WORKDIR /app
COPY --from=build /out /app
ENV NODE_ENV=production FLAGSHIP_ADMIN_UI_DIR=/app/admin
USER nonroot:nonroot
EXPOSE 8080
# AsyncContextFrame keeps trace context without async_hooks, which would
# otherwise cost every promise and socket write once tracing is on (the
# default from Node 24). See Tracing in docs/DESIGN.md.
CMD ["--experimental-async-context-frame", "dist/main.js"]
