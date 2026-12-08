/**
 * HTTP + WebSocket sync server. `createSyncServer` is used by the CLI entry (server/index.ts) and
 * by the integration tests, which run it in-process on a random port.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { ROLES, type Role } from '../src/types/crdt'
import type { TokenClaims } from '../src/sync/token'
import { CLOSE_FORBIDDEN, CLOSE_UNAUTHORIZED } from '../src/sync/protocol'
import { AttemptLimiter, issueSessionToken, roleForAccessCode, verifySessionHeader, type AccessCodeConfig } from './access'
import { signToken, tokenGrantsRoom, verifyToken } from './auth'
import type { RoomPersistence } from './persistence'
import { Room, type RoomOptions } from './room'
import { SECURITY_HEADERS, createStaticHandler } from './static'

export interface SyncServerOptions {
  readonly persistence: RoomPersistence
  readonly secret: string
  /** Issue room tokens without authentication (local development only). */
  readonly allowDevTokens: boolean
  /** Require an access code to sign in (hosted demos). Disables dev tokens when set. */
  readonly accessCodes?: AccessCodeConfig
  /** Serve the built client from this directory (single-origin deployment). */
  readonly staticDir?: string
  /** Trust the first X-Forwarded-For hop as the client address (behind a reverse proxy/ingress). */
  readonly trustProxy?: boolean
  readonly tokenTtlMs?: number
  readonly corsOrigin?: string
  readonly heartbeatIntervalMs?: number
  /** Unload rooms this long after the last client left. */
  readonly roomIdleMs?: number
  readonly room?: Partial<RoomOptions>
  readonly log?: (message: string) => void
}

export type AuthMode = 'dev' | 'access-code'

export interface SyncServer {
  listen(port: number, host?: string): Promise<number>
  close(): Promise<void>
  getRoom(name: string): Room | undefined
  readonly rooms: ReadonlyMap<string, Room>
}

const ROOM_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

export function createSyncServer(options: SyncServerOptions): SyncServer {
  const log = options.log ?? ((message: string) => console.log(message))
  const roomOptions: RoomOptions = {
    quarantineTimeoutMs: options.room?.quarantineTimeoutMs ?? 8_000,
    compactDebounceMs: options.room?.compactDebounceMs ?? 2_000,
    compactMaxWaitMs: options.room?.compactMaxWaitMs ?? 15_000,
    compactUpdateThreshold: options.room?.compactUpdateThreshold ?? 500,
    log: options.room?.log ?? log,
  }
  const rooms = new Map<string, Room>()
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const socketRooms = new Map<WebSocket, Room>()
  const authMode: AuthMode = options.accessCodes !== undefined ? 'access-code' : 'dev'
  const devTokens = options.allowDevTokens && authMode === 'dev'
  const signInLimiter = new AttemptLimiter(10, 10 * 60 * 1000)
  const serveStatic = options.staticDir !== undefined ? createStaticHandler(options.staticDir) : null
  let closing = false

  const getOrLoadRoom = (name: string): Room => {
    const timer = idleTimers.get(name)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(name)
    }
    let room = rooms.get(name)
    if (room === undefined) {
      room = new Room(name, options.persistence, roomOptions)
      rooms.set(name, room)
      log(`[server] loaded room ${name}`)
    }
    return room
  }

  const scheduleUnload = (room: Room): void => {
    // Sockets terminated by close() report their 'close' event afterwards: schedule nothing then.
    if (closing || !room.isIdle || idleTimers.has(room.name)) return
    idleTimers.set(
      room.name,
      setTimeout(() => {
        idleTimers.delete(room.name)
        if (!room.isIdle) return
        room.destroy()
        rooms.delete(room.name)
        log(`[server] unloaded idle room ${room.name}`)
      }, options.roomIdleMs ?? 30_000),
    )
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': options.corsOrigin ?? '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      ...extraHeaders,
    })
    res.end(status === 204 ? undefined : JSON.stringify(body))
  }

  const clientAddress = (req: IncomingMessage): string => {
    const forwarded = req.headers['x-forwarded-for']
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
    return options.trustProxy === true && first !== undefined && first !== '' ? first : (req.socket.remoteAddress ?? 'unknown')
  }

  const readJsonBody = (req: IncomingMessage, limitBytes: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limitBytes) {
          reject(new Error('Request body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          resolve(chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown))
        } catch {
          reject(new Error('Invalid JSON body'))
        }
      })
      req.on('error', reject)
    })

  const handleSession = async (req: IncomingMessage, res: ServerResponse, access: AccessCodeConfig): Promise<void> => {
    const address = clientAddress(req)
    const wait = signInLimiter.hit(address)
    if (wait > 0) {
      sendJson(res, 429, { error: `Too many attempts. Try again in ${wait}s.` }, { 'retry-after': String(wait) })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req, 4096)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Bad request' })
      return
    }
    const fields = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const code = typeof fields.code === 'string' ? fields.code : ''
    const name = typeof fields.name === 'string' ? fields.name : ''
    const userId = typeof fields.userId === 'string' ? fields.userId : undefined
    const role = roleForAccessCode(access, code)
    if (role === null) {
      log(`[server] rejected sign-in from ${address}`)
      sendJson(res, 401, { error: 'Invalid access code' })
      return
    }
    signInLimiter.reset(address)
    const session = issueSessionToken(options.secret, { ...(userId !== undefined ? { userId } : {}), name, role }, access.sessionTtlMs)
    log(`[server] ${session.claims.name} signed in (${role})`)
    sendJson(res, 200, { token: session.token, claims: session.claims })
  }

  const handleToken = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const room = url.searchParams.get('room') ?? ''
    if (!ROOM_NAME_PATTERN.test(room)) {
      sendJson(res, 400, { error: 'A valid room is required' })
      return
    }
    const ttl = options.tokenTtlMs ?? 60 * 60 * 1000
    const requestedRole = ROLES.find((r) => r === url.searchParams.get('role'))
    if (authMode === 'access-code') {
      const session = verifySessionHeader(req.headers.authorization, options.secret)
      if (session === null) {
        sendJson(res, 401, { error: 'Sign in required' })
        return
      }
      // A session can step down to viewer but never up to editor.
      const role: Role = session.role === 'viewer' || requestedRole === 'viewer' ? 'viewer' : 'editor'
      const claims: TokenClaims = { sub: session.sub, name: session.name, room, role, exp: Math.min(Date.now() + ttl, session.exp) }
      sendJson(res, 200, { token: signToken(claims, options.secret), expiresAt: claims.exp })
      return
    }
    if (!devTokens) {
      sendJson(res, 404, { error: 'Development tokens are disabled' })
      return
    }
    const userId = url.searchParams.get('userId') ?? ''
    const name = (url.searchParams.get('name') ?? 'Anonymous').slice(0, 40)
    if (userId.length === 0 || userId.length > 64) {
      sendJson(res, 400, { error: 'userId is required' })
      return
    }
    const claims: TokenClaims = { sub: userId, name, room, role: requestedRole ?? 'editor', exp: Date.now() + ttl }
    sendJson(res, 200, { token: signToken(claims, options.secret), expiresAt: claims.exp })
  }

  const handleHttp = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'OPTIONS') {
      sendJson(res, 204, null)
      return
    }
    if (url.pathname === '/api/health') {
      let connections = 0
      for (const room of rooms.values()) connections += room.connectionCount
      // Counts only: room names are workspace ids and must not leak from a public endpoint.
      sendJson(res, 200, { ok: true, rooms: rooms.size, connections })
      return
    }
    if (url.pathname === '/api/config') {
      sendJson(res, 200, { authMode, viewerAccess: options.accessCodes?.viewerCode !== undefined && options.accessCodes.viewerCode !== '' })
      return
    }
    if (url.pathname === '/api/session') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Use POST' }, { allow: 'POST' })
        return
      }
      if (options.accessCodes === undefined) {
        sendJson(res, 404, { error: 'Access-code sign-in is not enabled' })
        return
      }
      void handleSession(req, res, options.accessCodes)
      return
    }
    if (url.pathname === '/api/token') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Use POST' }, { allow: 'POST' })
        return
      }
      handleToken(req, res, url)
      return
    }
    if (serveStatic !== null && serveStatic(req, res)) return
    sendJson(res, 404, { error: 'Not found' })
  }

  const httpServer = createServer(handleHttp)

  // ─── WebSocket ─────────────────────────────────────────────────────────────

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const match = /^\/sync\/(.+)$/.exec(url.pathname)
    const roomName = match?.[1] !== undefined ? decodeURIComponent(match[1]) : ''
    if (!ROOM_NAME_PATTERN.test(roomName)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Accept, then close with a 44xx code so y-websocket treats auth failures as permanent.
      const verdict = verifyToken(url.searchParams.get('token') ?? '', options.secret)
      if (!verdict.ok) {
        ws.close(CLOSE_UNAUTHORIZED, verdict.reason)
        return
      }
      if (!tokenGrantsRoom(verdict.claims, roomName)) {
        ws.close(CLOSE_FORBIDDEN, 'Token does not grant this room')
        return
      }
      const room = getOrLoadRoom(roomName)
      socketRooms.set(ws, room)
      room.addConnection(ws, verdict.claims)
      log(`[server] ${verdict.claims.name} (${verdict.claims.role}) joined ${roomName} — ${room.connectionCount} connected`)

      ws.on('message', (data: RawData) => {
        try {
          room.handleMessage(ws, toUint8Array(data))
        } catch (error) {
          log(`[server] failed to handle message in ${roomName}: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      ws.on('pong', () => room.markAlive(ws))
      ws.on('close', () => {
        room.removeConnection(ws)
        socketRooms.delete(ws)
        scheduleUnload(room)
      })
      ws.on('error', (error) => log(`[server] socket error in ${roomName}: ${error.message}`))
    })
  })

  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const dead of room.sweepDeadConnections()) dead.terminate()
    }
  }, options.heartbeatIntervalMs ?? 30_000)

  return {
    rooms,
    getRoom: (name) => rooms.get(name),
    listen(port, host) {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject)
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject)
          resolve((httpServer.address() as AddressInfo).port)
        })
      })
    },
    async close() {
      closing = true
      clearInterval(heartbeat)
      for (const timer of idleTimers.values()) clearTimeout(timer)
      idleTimers.clear()
      for (const ws of socketRooms.keys()) ws.terminate()
      for (const room of rooms.values()) room.destroy()
      rooms.clear()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => {
        httpServer.closeAllConnections()
        httpServer.close(() => resolve())
      })
    },
  }
}

function toUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}
