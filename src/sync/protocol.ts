/**
 * Wire protocol shared by client and server. Message types 0–3 are the standard y-websocket
 * messages; 100+ are this app's extensions, framed the same way (varUint type + payload).
 */
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import type { Violation } from '../types/crdt'
import { VIOLATION_CODES } from '../types/crdt'
import { parseSummary, type UpdateSummary } from '../crdt/updateSummary'

export const MESSAGE_SYNC = 0
export const MESSAGE_AWARENESS = 1
export const MESSAGE_AUTH = 2
export const MESSAGE_QUERY_AWARENESS = 3
/** Server → client verdicts about updates the client sent. */
export const MESSAGE_RECONCILE = 100
/** Bidirectional application-level heartbeat. */
export const MESSAGE_HEARTBEAT = 101

export const HEARTBEAT_PING = 0
export const HEARTBEAT_PONG = 1

/** Close codes. 44xx are permanent (y-websocket stops reconnecting), 45xx are retryable. */
export const CLOSE_UNAUTHORIZED = 4401
export const CLOSE_FORBIDDEN = 4403
export const CLOSE_TRY_AGAIN = 4503

export type RejectReason = 'invariant' | 'permission'
export type ResolutionOutcome = 'client-reverted' | 'server-compensated'

export type ReconcileMessage =
  | { readonly type: 'ack'; readonly summary: UpdateSummary }
  | {
      readonly type: 'reject'
      readonly rejectionId: string
      readonly reason: RejectReason
      readonly violations: readonly Violation[]
      readonly summary: UpdateSummary
      /** After this long the server reverts the quarantined updates itself. */
      readonly timeoutMs: number
    }
  | {
      readonly type: 'resolved'
      readonly rejectionId: string
      readonly outcome: ResolutionOutcome
      readonly summary: UpdateSummary
    }

export function encodeReconcile(message: ReconcileMessage): Uint8Array<ArrayBuffer> {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_RECONCILE)
  encoding.writeVarString(encoder, JSON.stringify(message))
  return new Uint8Array(encoding.toUint8Array(encoder))
}

export function encodeHeartbeat(kind: typeof HEARTBEAT_PING | typeof HEARTBEAT_PONG): Uint8Array<ArrayBuffer> {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_HEARTBEAT)
  encoding.writeVarUint(encoder, kind)
  return new Uint8Array(encoding.toUint8Array(encoder))
}

function parseViolation(value: unknown): Violation | null {
  if (typeof value !== 'object' || value === null) return null
  const { code, entityIds, message } = value as Record<string, unknown>
  const knownCode = VIOLATION_CODES.find((c) => c === code)
  if (knownCode === undefined || typeof message !== 'string') return null
  if (!Array.isArray(entityIds) || !entityIds.every((id: unknown) => typeof id === 'string')) return null
  return { code: knownCode, entityIds, message }
}

/** Reads the payload of a MESSAGE_RECONCILE frame (the type varUint has already been consumed). */
export function readReconcile(decoder: decoding.Decoder): ReconcileMessage | null {
  let raw: unknown
  try {
    raw = JSON.parse(decoding.readVarString(decoder))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const summary = parseSummary(record.summary)
  if (summary === null) return null
  switch (record.type) {
    case 'ack':
      return { type: 'ack', summary }
    case 'reject': {
      const { rejectionId, reason, violations, timeoutMs } = record
      if (typeof rejectionId !== 'string' || (reason !== 'invariant' && reason !== 'permission')) return null
      if (!Array.isArray(violations) || typeof timeoutMs !== 'number') return null
      const parsed = violations.map(parseViolation)
      if (parsed.some((v) => v === null)) return null
      return { type: 'reject', rejectionId, reason, violations: parsed.filter((v): v is Violation => v !== null), summary, timeoutMs }
    }
    case 'resolved': {
      const { rejectionId, outcome } = record
      if (typeof rejectionId !== 'string') return null
      if (outcome !== 'client-reverted' && outcome !== 'server-compensated') return null
      return { type: 'resolved', rejectionId, outcome, summary }
    }
    default:
      return null
  }
}
