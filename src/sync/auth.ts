/**
 * Client side of authentication.
 *
 * - `dev` mode (local development): the sync server issues room tokens to anyone.
 * - `access-code` mode (hosted demos): the visitor signs in with an access code and receives a
 *   signed session token, stored per identity in localStorage. Room tokens are then requested
 *   with `Authorization: Bearer <session>`.
 *
 * Local-first: a stored session is enough to open a workspace offline. If the server later
 * refuses the session, `AUTH_REQUIRED_EVENT` fires and the app shows the sign-in screen again.
 */
import type { PresenceUser } from '../types/crdt'
import { decodeTokenClaims, type TokenClaims } from './token'

export type AuthMode = 'dev' | 'access-code'

export interface ServerAuthConfig {
  readonly authMode: AuthMode
  readonly viewerAccess: boolean
}

export interface StoredSession {
  readonly token: string
  readonly claims: TokenClaims
}

export const AUTH_REQUIRED_EVENT = 'lfkb:auth-required'

export class AuthRequiredError extends Error {
  constructor(message = 'Sign in required') {
    super(message)
    this.name = 'AuthRequiredError'
  }
}

const SESSION_KEY_PREFIX = 'lfkb:session:'
const EXPIRY_MARGIN_MS = 60_000

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    const message = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined
    return typeof message === 'string' ? message : `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

/** Asks the server which auth mode it runs in. Returns null when the server is unreachable. */
export async function fetchAuthConfig(httpBaseUrl: string, timeoutMs = 4000): Promise<ServerAuthConfig | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(new URL('/api/config', httpBaseUrl), { signal: controller.signal, cache: 'no-store' })
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return null
    const { authMode, viewerAccess } = body as Record<string, unknown>
    if (authMode !== 'dev' && authMode !== 'access-code') return null
    return { authMode, viewerAccess: viewerAccess === true }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function loadSession(identityId: string, now = Date.now()): StoredSession | null {
  const raw = storage()?.getItem(SESSION_KEY_PREFIX + identityId) ?? null
  if (raw === null) return null
  const claims = decodeTokenClaims(raw)
  if (claims === null || claims.room !== '*' || claims.exp - EXPIRY_MARGIN_MS <= now) {
    storage()?.removeItem(SESSION_KEY_PREFIX + identityId)
    return null
  }
  return { token: raw, claims }
}

export function clearSession(identityId: string): void {
  storage()?.removeItem(SESSION_KEY_PREFIX + identityId)
}

/** Exchanges an access code for a session token and stores it for this identity. */
export async function signIn(httpBaseUrl: string, identityId: string, name: string, code: string): Promise<StoredSession> {
  const response = await fetch(new URL('/api/session', httpBaseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, userId: identityId }),
  })
  if (!response.ok) throw new Error(await readError(response))
  const body: unknown = await response.json()
  const token = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined
  const claims = typeof token === 'string' ? decodeTokenClaims(token) : null
  if (typeof token !== 'string' || claims === null) throw new Error('Malformed sign-in response')
  storage()?.setItem(SESSION_KEY_PREFIX + identityId, token)
  return { token, claims }
}

/**
 * Requests a short-lived token for one room. Sends the stored session when there is one; in dev
 * mode the server issues tokens without it.
 */
export async function fetchRoomToken(httpBaseUrl: string, room: string, user: PresenceUser): Promise<string> {
  const session = loadSession(user.id)
  const url = new URL('/api/token', httpBaseUrl)
  url.searchParams.set('room', room)
  url.searchParams.set('userId', user.id)
  url.searchParams.set('name', user.name)
  url.searchParams.set('role', user.role)
  const response = await fetch(url, {
    method: 'POST',
    headers: session !== null ? { authorization: `Bearer ${session.token}` } : {},
  })
  if (response.status === 401) {
    clearSession(user.id)
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
    throw new AuthRequiredError(await readError(response))
  }
  if (!response.ok) throw new Error(await readError(response))
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null || typeof (body as Record<string, unknown>).token !== 'string') {
    throw new Error('Malformed token response')
  }
  return (body as { token: string }).token
}
