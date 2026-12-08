/**
 * Sync server entry point.
 *
 * Environment:
 *   SYNC_PORT         (default 1234; deliberately not PORT, which dev tooling often sets)
 *   HOST              (default 0.0.0.0)
 *   DATABASE_PATH     SQLite file (default ./data/sync.db)
 *   SYNC_SECRET       HMAC secret for room tokens (required when NODE_ENV=production)
 *   ALLOW_DEV_TOKENS  "true" exposes /api/token (default: true unless NODE_ENV=production)
 *   CORS_ORIGIN       Access-Control-Allow-Origin for /api (default *)
 *   QUARANTINE_TIMEOUT_MS  how long a client gets to revert a rejected update (default 8000)
 *   ACCESS_CODE       enables access-code sign-in (editor role); disables dev tokens
 *   VIEWER_ACCESS_CODE optional second code that grants read-only access
 *   SESSION_TTL_HOURS how long a sign-in lasts (default 168 = 7 days)
 *   STATIC_DIR        serve the built client from this directory (default: ./dist in production)
 *   TRUST_PROXY       "true" when behind a reverse proxy / ingress (uses X-Forwarded-For for rate limits)
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { SqlitePersistence } from './persistence'
import { createSyncServer } from './server'

const production = process.env.NODE_ENV === 'production'
const DEV_SECRET = 'dev-only-insecure-secret-change-me'
const secret = process.env.SYNC_SECRET ?? (production ? '' : DEV_SECRET)
if (secret.length === 0) {
  console.error('SYNC_SECRET must be set in production')
  process.exit(1)
}
if (secret === DEV_SECRET) console.warn('[server] using the built-in development SYNC_SECRET — do not expose this server')

const accessCode = process.env.ACCESS_CODE?.trim() ?? ''
const viewerAccessCode = process.env.VIEWER_ACCESS_CODE?.trim() ?? ''
if (accessCode !== '' && accessCode.length < 8) {
  console.error('ACCESS_CODE must be at least 8 characters')
  process.exit(1)
}
if (viewerAccessCode !== '' && viewerAccessCode === accessCode) {
  console.error('VIEWER_ACCESS_CODE must differ from ACCESS_CODE')
  process.exit(1)
}
const allowDevTokens = process.env.ALLOW_DEV_TOKENS !== undefined ? process.env.ALLOW_DEV_TOKENS === 'true' : !production
if (production && accessCode === '' && !allowDevTokens) {
  console.warn('[server] neither ACCESS_CODE nor ALLOW_DEV_TOKENS is set: no client can obtain a token')
}
const sessionTtlHours = Number(process.env.SESSION_TTL_HOURS ?? 168)
const staticDir = process.env.STATIC_DIR ?? (production && existsSync(resolve('dist', 'index.html')) ? 'dist' : undefined)

const port = Number(process.env.SYNC_PORT ?? 1234)
const host = process.env.HOST ?? '0.0.0.0'
const databasePath = resolve(process.env.DATABASE_PATH ?? 'data/sync.db')
const persistence = new SqlitePersistence(databasePath)

const server = createSyncServer({
  persistence,
  secret,
  allowDevTokens,
  ...(accessCode !== ''
    ? {
        accessCodes: {
          editorCode: accessCode,
          ...(viewerAccessCode !== '' ? { viewerCode: viewerAccessCode } : {}),
          sessionTtlMs: (Number.isFinite(sessionTtlHours) && sessionTtlHours > 0 ? sessionTtlHours : 168) * 60 * 60 * 1000,
        },
      }
    : {}),
  ...(staticDir !== undefined ? { staticDir: resolve(staticDir) } : {}),
  trustProxy: process.env.TRUST_PROXY === 'true',
  ...(process.env.CORS_ORIGIN !== undefined ? { corsOrigin: process.env.CORS_ORIGIN } : {}),
  room: {
    quarantineTimeoutMs: Number(process.env.QUARANTINE_TIMEOUT_MS ?? 8_000),
  },
})

const actualPort = await server.listen(port, host)
console.log(`[server] sync server on ws://${host}:${actualPort}/sync/:room  (SQLite: ${databasePath})`)
console.log(`[server] auth: ${accessCode !== '' ? `access code${viewerAccessCode !== '' ? ' + viewer code' : ''}` : allowDevTokens ? 'development tokens (open)' : 'disabled'}${staticDir !== undefined ? ` · serving client from ${resolve(staticDir)}` : ''}`)

let shuttingDown = false
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[server] ${signal}: compacting rooms and shutting down`)
  await server.close()
  persistence.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
