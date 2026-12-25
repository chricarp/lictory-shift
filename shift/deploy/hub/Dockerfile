# syntax=docker/dockerfile:1
# Build from shift/: docker build -f deploy/hub/Dockerfile -t lictory-shift .
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app
RUN npm install --global pnpm@12.26.0

FROM base AS manifests
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches patches
COPY contracts/package.json contracts/
COPY hub/package.json hub/
COPY console/package.json console/
COPY node/package.json node/
COPY cli/package.json cli/

FROM manifests AS console
RUN pnpm install --frozen-lockfile --filter "@lictory/shift-console..."
COPY tsconfig.base.json ./
COPY contracts contracts
COPY hub hub
COPY console console
COPY docs/brand docs/brand
RUN pnpm --filter @lictory/shift-console build

FROM manifests AS cli
RUN pnpm install --frozen-lockfile --filter "@lictory/shift..."
COPY contracts contracts
COPY cli cli
RUN pnpm --filter @lictory/shift build

FROM manifests AS packages
RUN pnpm install --frozen-lockfile --prod --filter "@lictory/shift-hub..."

# The node machines get from this hub: exactly the one of this version.
FROM manifests AS node
RUN pnpm install --frozen-lockfile --prod --filter "@lictory/shift-node..."
COPY LICENSE ./
COPY contracts contracts
COPY node node
COPY deploy/node deploy/node
# The engine image that was built with this version, best with its digest.
ARG ENGINE_IMAGE=ghcr.io/chricarp/lictory-shift-engine:latest
RUN node deploy/node/bundle.ts /install "$ENGINE_IMAGE"

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
# The hub starts Node alone. What is not there needs no fixes.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production SHIFT_HOST=0.0.0.0
COPY --from=packages /app ./
COPY contracts/src contracts/src
COPY hub/src hub/src
COPY hub/drizzle hub/drizzle
COPY --from=cli /app/cli/dist cli/dist
COPY --from=console /app/console/dist console/dist
COPY --from=node /install install
COPY LICENSE ./
USER node
EXPOSE 4800
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:4800/readyz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "hub/src/main.ts"]
