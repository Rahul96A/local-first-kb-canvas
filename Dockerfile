# syntax=docker/dockerfile:1
# Single image: the Node sync server also serves the built client (one origin, one container).

ARG NODE_IMAGE=node:24-bookworm-slim

# 0. Compiler toolchain, in case better-sqlite3 has no prebuilt binary for this Node version.
FROM ${NODE_IMAGE} AS toolchain
RUN apt-get update  && apt-get install -y --no-install-recommends python3 make g++  && rm -rf /var/lib/apt/lists/*

# 1. Build client bundle + server bundle (typechecks first).
FROM toolchain AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# 2. Runtime dependencies. The server bundle inlines every pure-JS dependency, so only the
#    native SQLite driver is installed (at the exact version from package-lock.json).
FROM toolchain AS deps
WORKDIR /app
COPY package-lock.json /tmp/package-lock.json
RUN VERSION="$(node -p "require('/tmp/package-lock.json').packages['node_modules/better-sqlite3'].version")"  && npm init -y >/dev/null  && npm install --omit=dev --no-audit --no-fund "better-sqlite3@${VERSION}"

# 3. Litestream for SQLite replication to Azure Blob Storage.
FROM debian:bookworm-slim AS litestream
ARG LITESTREAM_VERSION=0.3.13
ADD https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-amd64.tar.gz /tmp/litestream.tar.gz
RUN tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream && chmod 0755 /usr/local/bin/litestream

# 4. Runtime.
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    SYNC_PORT=8080 \
    DATABASE_PATH=/data/sync.db \
    STATIC_DIR=/app/dist \
    TRUST_PROXY=true
# Litestream (Go) verifies TLS against the system trust store, which the slim image omits.
RUN apt-get update  && apt-get install -y --no-install-recommends ca-certificates  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY deploy/litestream.yml /etc/litestream.yml
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh && mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
