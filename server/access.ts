/**
 * Access-code sign-in for hosted demos and small private deployments.
 *
 * Visitors exchange a shared access code (one for editors, optionally one for viewers) for a
 * signed *session* token (room "*"). The client then trades the session token for short-lived,
 * room-scoped tokens at /api/token, so the long-lived credential never appears in WebSocket URLs.
 *
 * To plug in a real identity provider, replace `/api/session` with your own login flow that
 * calls `issueSessionToken` (or signs the same claims) after authenticating the user.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Role } from '../src/types/crdt'
import type { TokenClaims } from '../src/sync/token'
import { signToken, verifyToken } from './auth'

export interface AccessCodeConfig {
  /** Grants the editor role. */
  readonly editorCode: string
  /** Optional: grants the viewer role. */
  readonly viewerCode?: string
  readonly sessionTtlMs: number
}

/** Compares two strings in constant time with respect to their content. */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest()
  const db = createHash('sha256').update(b).digest()
  return timingSafeEqual(da, db)
}

export function roleForAccessCode(config: AccessCodeConfig, code: string): Role | null {
  // Evaluate both comparisons so timing does not reveal which code matched.
  const editor = safeEqual(code, config.editorCode)
  const viewer = config.viewerCode !== undefined && config.viewerCode !== '' ? safeEqual(code, config.viewerCode) : false
  if (editor) return 'editor'
  if (viewer) return 'viewer'
  return null
}

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export function issueSessionToken(
  secret: string,
  user: { readonly userId?: string; readonly name: string; readonly role: Role },
  ttlMs: number,
  now = Date.now(),
): { token: string; claims: TokenClaims } {
  const claims: TokenClaims = {
    sub: user.userId !== undefined && USER_ID_PATTERN.test(user.userId) ? user.userId : randomUUID(),
    name: user.name.trim().slice(0, 40) || 'Guest',
    room: '*',
    role: user.role,
    exp: now + ttlMs,
  }
  return { token: signToken(claims, secret), claims }
}

/** Returns the session claims for a `Authorization: Bearer <session>` header, or null. */
export function verifySessionHeader(header: string | undefined, secret: string, now = Date.now()): TokenClaims | null {
  if (header === undefined) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  if (match?.[1] === undefined) return null
  const verdict = verifyToken(match[1], secret, now)
  // Room tokens (scoped to one room) are not sessions and cannot mint tokens for other rooms.
  return verdict.ok && verdict.claims.room === '*' ? verdict.claims : null
}

/** Fixed-window attempt limiter keyed by client address (sign-in brute-force protection). */
export class AttemptLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>()

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
  ) {}

  /** Records an attempt; returns the seconds to wait if the key is over the limit, else 0. */
  hit(key: string, now = Date.now()): number {
    if (this.windows.size > 10_000) this.sweep(now)
    const entry = this.windows.get(key)
    if (entry === undefined || entry.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs })
      return 0
    }
    entry.count++
    return entry.count > this.maxAttempts ? Math.ceil((entry.resetAt - now) / 1000) : 0
  }

  reset(key: string): void {
    this.windows.delete(key)
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.windows) if (entry.resetAt <= now) this.windows.delete(key)
  }
}
