/**
 * Room access token format shared by client and server:
 *   base64url(JSON claims) + "." + base64url(HMAC-SHA256(claims part, secret))
 * The client only *reads* claims (expiry, role); the server verifies the signature.
 */
import { ROLES, type Role } from '../types/crdt'

export interface TokenClaims {
  /** Stable user id. */
  readonly sub: string
  readonly name: string
  /** Room the token grants access to, or "*" for any room. */
  readonly room: string
  readonly role: Role
  /** Expiry, epoch milliseconds. */
  readonly exp: number
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlDecode(text: string): Uint8Array {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function parseClaims(value: unknown): TokenClaims | null {
  if (typeof value !== 'object' || value === null) return null
  const { sub, name, room, role, exp } = value as Record<string, unknown>
  const knownRole = ROLES.find((r) => r === role)
  if (typeof sub !== 'string' || typeof name !== 'string' || typeof room !== 'string' || typeof exp !== 'number' || knownRole === undefined) {
    return null
  }
  return { sub, name, room, role: knownRole, exp }
}

/** Decodes the claims WITHOUT verifying the signature (client-side convenience only). */
export function decodeTokenClaims(token: string): TokenClaims | null {
  const [payload] = token.split('.')
  if (payload === undefined || payload.length === 0) return null
  try {
    return parseClaims(JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))))
  } catch {
    return null
  }
}

export function tokenExpiresAt(token: string): number {
  return decodeTokenClaims(token)?.exp ?? 0
}
