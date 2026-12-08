/**
 * Serves the built client (`vite build` output) from the sync server, so a single container hosts
 * the whole app on one origin (no CORS, same-origin WebSocket).
 */
import { createReadStream, existsSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

/** Security headers for every HTML/asset response. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    // React/TipTap set inline style attributes.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

export type StaticHandler = (req: IncomingMessage, res: ServerResponse) => boolean

/**
 * Returns a handler that serves files under `rootDir` and falls back to index.html for app routes.
 * The handler returns false when it did not handle the request (non-GET, or /api and /sync paths).
 */
export function createStaticHandler(rootDir: string): StaticHandler {
  const root = resolve(rootDir)
  const indexPath = join(root, 'index.html')
  if (!existsSync(indexPath)) throw new Error(`Static directory ${root} has no index.html (run "npm run build" first)`)

  const send = (req: IncomingMessage, res: ServerResponse, filePath: string, immutable: boolean): void => {
    const stats = statSync(filePath)
    const etag = `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'content-type': CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag,
    }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    headers['content-length'] = String(stats.size)
    res.writeHead(200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(filePath)
      .on('error', () => res.destroy())
      .pipe(res)
  }

  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
    } catch {
      return false
    }
    if (pathname.startsWith('/api/') || pathname.startsWith('/sync/')) return false

    const candidate = resolve(join(root, normalize(pathname)))
    const insideRoot = candidate === root || candidate.startsWith(root + sep)
    if (insideRoot && candidate !== root && existsSync(candidate) && statSync(candidate).isFile()) {
      // Vite fingerprints everything under /assets, so those can be cached forever.
      send(req, res, candidate, pathname.startsWith('/assets/'))
      return true
    }
    // Missing files with an extension are real 404s; everything else is an app route.
    if (extname(pathname) !== '') {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return true
    }
    send(req, res, indexPath, false)
    return true
  }
}
