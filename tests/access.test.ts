/**
 * Hosted-demo mode: access-code sign-in, session → room token exchange, rate limiting, and
 * serving the built client from the sync server.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { SqlitePersistence } from '../server/persistence'
import { createSyncServer, type SyncServer } from '../server/server'
import { decodeTokenClaims } from '../src/sync/token'

const EDITOR_CODE = 'editor-code-123'
const VIEWER_CODE = 'viewer-code-456'

let server: SyncServer
let base = ''
let staticDir = ''

before(async () => {
  staticDir = mkdtempSync(join(tmpdir(), 'lfkb-static-'))
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>app</title>')
  mkdirSync(join(staticDir, 'assets'))
  writeFileSync(join(staticDir, 'assets', 'app-abc123.js'), 'console.log(1)')
  server = createSyncServer({
    persistence: new SqlitePersistence(':memory:'),
    secret: 'access-test-secret',
    allowDevTokens: true, // ignored: access codes take precedence
    accessCodes: { editorCode: EDITOR_CODE, viewerCode: VIEWER_CODE, sessionTtlMs: 60 * 60 * 1000 },
    staticDir,
    log: () => {},
  })
  const port = await server.listen(0, '127.0.0.1')
  base = `http://127.0.0.1:${port}`
})

after(async () => {
  await server.close()
  rmSync(staticDir, { recursive: true, force: true })
})

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
}

async function signIn(code: string, forwardedFor?: string): Promise<Response> {
  return postJson('/api/session', { code, name: 'Client', userId: 'client-1' }, forwardedFor !== undefined ? { 'x-forwarded-for': forwardedFor } : {})
}

async function tokenOf(response: Response): Promise<string> {
  const body = (await response.json()) as { token?: unknown }
  assert.equal(typeof body.token, 'string')
  return body.token as string
}

test('config reports access-code mode and dev tokens are disabled', async () => {
  const config = (await (await fetch(`${base}/api/config`)).json()) as { authMode: string; viewerAccess: boolean }
  assert.deepEqual(config, { authMode: 'access-code', viewerAccess: true })
  const anonymous = await fetch(`${base}/api/token?room=demo&userId=u1&name=x`, { method: 'POST' })
  assert.equal(anonymous.status, 401)
})

test('a wrong code is refused; the editor code yields a session that mints room tokens', async () => {
  assert.equal((await signIn('nope')).status, 401)

  const session = await tokenOf(await signIn(EDITOR_CODE))
  const claims = decodeTokenClaims(session)
  assert.equal(claims?.room, '*')
  assert.equal(claims?.role, 'editor')
  assert.equal(claims?.sub, 'client-1')

  const room = await fetch(`${base}/api/token?room=demo`, { method: 'POST', headers: { authorization: `Bearer ${session}` } })
  assert.equal(room.status, 200)
  const roomClaims = decodeTokenClaims(await tokenOf(room))
  assert.equal(roomClaims?.room, 'demo')
  assert.equal(roomClaims?.role, 'editor')

  // A room token is not a session: it cannot mint tokens for other rooms.
  const roomToken = await tokenOf(await fetch(`${base}/api/token?room=demo`, { method: 'POST', headers: { authorization: `Bearer ${session}` } }))
  const misuse = await fetch(`${base}/api/token?room=other`, { method: 'POST', headers: { authorization: `Bearer ${roomToken}` } })
  assert.equal(misuse.status, 401)
})

test('a viewer session can never obtain an editor token', async () => {
  const session = await tokenOf(await signIn(VIEWER_CODE))
  const response = await fetch(`${base}/api/token?room=demo&role=editor`, { method: 'POST', headers: { authorization: `Bearer ${session}` } })
  assert.equal(decodeTokenClaims(await tokenOf(response))?.role, 'viewer')
})

test('sign-in attempts are rate limited per client address', async () => {
  const address = '203.0.113.9'
  const statuses: number[] = []
  for (let i = 0; i < 11; i++) statuses.push((await signIn('wrong', address)).status)
  // trustProxy is off, so X-Forwarded-For is ignored and the socket address is the key.
  assert.equal(statuses.at(-1), 429)
  assert.ok(statuses.slice(0, 10).every((s) => s === 401))
})

test('serves the built client with SPA fallback, caching and security headers', async () => {
  const index = await fetch(`${base}/`)
  assert.equal(index.status, 200)
  assert.match(await index.text(), /<title>app<\/title>/)
  assert.equal(index.headers.get('cache-control'), 'no-cache')
  assert.match(index.headers.get('content-security-policy') ?? '', /default-src 'self'/)

  const asset = await fetch(`${base}/assets/app-abc123.js`)
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/)
  assert.match(asset.headers.get('content-type') ?? '', /javascript/)

  const route = await fetch(`${base}/some/app/route`)
  assert.match(await route.text(), /<title>app<\/title>/)

  assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404)
  for (const path of ['/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/assets/..%5c..%5cpackage.json']) {
    const traversal = await fetch(base + path)
    assert.doesNotMatch(await traversal.text(), /"dependencies"/, `${path} must not escape the static root`)
  }

  const health = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>
  assert.deepEqual(Object.keys(health).sort(), ['connections', 'ok', 'rooms'])
})
