#!/bin/sh
# Container entry point: restore the database from Azure Blob Storage (when configured), then run
# the sync server under Litestream so every committed write is replicated within about a second.
set -eu

DATABASE_PATH="${DATABASE_PATH:-/data/sync.db}"
export DATABASE_PATH
mkdir -p "$(dirname "$DATABASE_PATH")"

SERVER="node --enable-source-maps /app/dist-server/index.js"

if [ -n "${AZURE_STORAGE_ACCOUNT:-}" ] && [ -n "${AZURE_STORAGE_CONTAINER:-}" ] && [ -n "${LITESTREAM_AZURE_ACCOUNT_KEY:-}" ]; then
  echo "[entrypoint] restoring $DATABASE_PATH from Azure Blob Storage (if a replica exists)"
  litestream restore -config /etc/litestream.yml -if-db-not-exists -if-replica-exists "$DATABASE_PATH"
  echo "[entrypoint] starting the sync server with continuous replication"
  # Litestream forwards SIGTERM to the server, waits for it to exit, then flushes the last changes.
  exec litestream replicate -config /etc/litestream.yml -exec "$SERVER"
fi

echo "[entrypoint] WARNING: Azure Blob Storage is not configured; data is lost when this container stops"
exec $SERVER
