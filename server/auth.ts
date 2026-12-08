import { createHmac, timingSafeEqual } from 'node:crypto'
import { base64UrlDecode, base64UrlEncode, parseClaims, type TokenClaims } from '../src/sync/token'

function sign(payload: string, secret: string): string {
  return base64UrlEncode(createHmac('sha256', secret).update(payload).digest())
}

export function signToken(claims: TokenClaims, secret: string): string {
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)))
  return `${payload}.${sign(payload, secret)}`
}

export type VerifyResult = { readonly ok: true; readonly claims: TokenClaims } | { readonly ok: false; readonly reason: string }

export function verifyToken(token: string, secret: string, now = Date.now()): VerifyResult {
  const parts = token.split('.')
  if (parts.length !== 2) return { ok: false, reason: 'Malformed token' }
  const [payload, signature] = parts as [string, string]
  const expected = Buffer.from(sign(payload, secret))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, reason: 'Bad signature' }
  let claims: TokenClaims | null
  try {
    claims = parseClaims(JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))))
  } catch {
    claims = null
  }
  if (claims === null) return { ok: false, reason: 'Malformed claims' }
  if (claims.exp <= now) return { ok: false, reason: 'Token expired' }
  return { ok: true, claims }
}

export function tokenGrantsRoom(claims: TokenClaims, room: string): boolean {
  return claims.room === '*' || claims.room === room
}
