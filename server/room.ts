/**
 * One collaborative room = one authoritative Y.Doc + awareness + connected sockets.
 *
 * Reconciliation pipeline for every incoming Yjs update (SyncStep2 or Update):
 *
 *   1. Permission: viewers may not write. Their updates are quarantined and compensated at once.
 *   2. Invariants: the update is applied to a *shadow* replica and `validateWorkspace` runs. Only
 *      violations that did not exist before count (pre-existing problems never block edits).
 *   3. Accepted → applied to the room doc, broadcast, appended to SQLite, ACKed with the item ids.
 *      Rejected → quarantined. The author gets REJECT (+ violations + item ids) and reverts the
 *      offending optimistic actions; its compensating update is appended to the quarantine, and
 *      once the merged quarantine validates it is applied as a whole (RESOLVED/client-reverted).
 *   4. If the author does not fix it within `quarantineTimeoutMs` (or cannot, e.g. a reload lost its
 *      action log), the server applies the quarantined updates and immediately reverts them with a
 *      scoped UndoManager, broadcasting the net result (RESOLVED/server-compensated).
 *
 * Quarantining instead of dropping matters: Yjs needs every client's clock range to be contiguous,
 * so rejected structs must eventually be integrated (possibly as deleted content) or every later
 * update from that client would stay pending forever.
 */
import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import * as Y from 'yjs'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as syncProtocol from 'y-protocols/sync'
import type { TokenClaims } from '../src/sync/token'
import type { Violation } from '../src/types/crdt'
import { createWorkspaceDoc } from '../src/crdt/workspaceSchema'
import { newViolations, validateYDoc, violationKeySet } from '../src/crdt/validation'
import {
  insertClients,
  isEmptySummary,
  mergeSummaries,
  summarizeUpdate,
  type UpdateSummary,
} from '../src/crdt/updateSummary'
import {
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MESSAGE_AWARENESS,
  MESSAGE_HEARTBEAT,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  encodeHeartbeat,
  encodeReconcile,
  type ReconcileMessage,
  type RejectReason,
} from '../src/sync/protocol'
import type { RoomPersistence } from './persistence'

export interface Connection {
  readonly id: string
  readonly socket: WebSocket
  readonly claims: TokenClaims
  /** Awareness client ids announced over this socket (removed when it closes). */
  readonly awarenessClients: Set<number>
  alive: boolean
}

export interface RoomOptions {
  readonly quarantineTimeoutMs: number
  readonly compactDebounceMs: number
  readonly compactMaxWaitMs: number
  /** Compact immediately once this many log rows accumulated. */
  readonly compactUpdateThreshold: number
  readonly log: (message: string) => void
}

interface Quarantine {
  readonly id: string
  conn: Connection
  readonly reason: RejectReason
  readonly violations: readonly Violation[]
  readonly clientIds: Set<number>
  readonly updates: Uint8Array[]
  readonly summaries: UpdateSummary[]
  readonly timer: ReturnType<typeof setTimeout>
}

const PERSISTENCE_ORIGIN = Symbol('persistence')

class CompensationOrigin {
  constructor(readonly quarantineId: string) {}
}

export class Room {
  readonly name: string
  readonly doc: Y.Doc
  readonly awareness: awarenessProtocol.Awareness
  private readonly conns = new Map<WebSocket, Connection>()
  private readonly persistence: RoomPersistence
  private readonly options: RoomOptions
  private readonly quarantines = new Map<string, Quarantine>()
  private shadow: Y.Doc | null = null
  private baseline: Set<string>
  private compensating = false
  private compactTimer: ReturnType<typeof setTimeout> | null = null
  private firstUncompactedAt: number | null = null
  private destroyed = false

  constructor(name: string, persistence: RoomPersistence, options: RoomOptions) {
    this.name = name
    this.persistence = persistence
    this.options = options
    this.doc = new Y.Doc({ gc: true })
    const stored = persistence.load(name)
    if (stored !== null) Y.applyUpdate(this.doc, stored, PERSISTENCE_ORIGIN)
    this.baseline = violationKeySet(validateYDoc(this.doc))
    if (this.baseline.size > 0) options.log(`[room ${name}] loaded with ${this.baseline.size} pre-existing violation(s)`)

    this.awareness = new awarenessProtocol.Awareness(this.doc)
    this.awareness.setLocalState(null)

    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === PERSISTENCE_ORIGIN || this.compensating) return
      this.persist(update)
      const sender = origin instanceof Object && this.isConnection(origin) ? origin : null
      this.broadcast(encodeSyncUpdate(update), sender)
    })

    this.awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        const changed = [...added, ...updated, ...removed]
        if (origin instanceof Object && this.isConnection(origin)) {
          for (const id of [...added, ...updated]) origin.awarenessClients.add(id)
          for (const id of removed) origin.awarenessClients.delete(id)
        }
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
        encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed))
        this.broadcast(encoding.toUint8Array(encoder), null)
      },
    )
  }

  private isConnection(value: object): value is Connection {
    return [...this.conns.values()].includes(value as Connection)
  }

  get connectionCount(): number {
    return this.conns.size
  }

  get openQuarantines(): number {
    return this.quarantines.size
  }

  get isIdle(): boolean {
    return this.conns.size === 0 && this.quarantines.size === 0
  }

  // ─── Connections ───────────────────────────────────────────────────────────

  addConnection(socket: WebSocket, claims: TokenClaims): Connection {
    const conn: Connection = { id: randomUUID(), socket, claims, awarenessClients: new Set(), alive: true }
    this.conns.set(socket, conn)

    // SyncStep1: ask the client for everything we are missing.
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(encoder, this.doc)
    this.send(conn, encoding.toUint8Array(encoder))

    const states = this.awareness.getStates()
    if (states.size > 0) {
      const awarenessEncoder = encoding.createEncoder()
      encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(awarenessEncoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]))
      this.send(conn, encoding.toUint8Array(awarenessEncoder))
    }
    return conn
  }

  removeConnection(socket: WebSocket): void {
    const conn = this.conns.get(socket)
    if (conn === undefined) return
    this.conns.delete(socket)
    awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.awarenessClients], null)
    // Quarantines survive the socket: the author may reconnect and finish reverting.
  }

  handleMessage(socket: WebSocket, data: Uint8Array): void {
    const conn = this.conns.get(socket)
    if (conn === undefined) return
    conn.alive = true
    const decoder = decoding.createDecoder(data)
    const type = decoding.readVarUint(decoder)
    switch (type) {
      case MESSAGE_SYNC: {
        const syncType = decoding.readVarUint(decoder)
        if (syncType === syncProtocol.messageYjsSyncStep1) {
          const encoder = encoding.createEncoder()
          encoding.writeVarUint(encoder, MESSAGE_SYNC)
          syncProtocol.writeSyncStep2(encoder, this.doc, decoding.readVarUint8Array(decoder))
          this.send(conn, encoding.toUint8Array(encoder))
        } else if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
          this.receiveUpdate(conn, decoding.readVarUint8Array(decoder))
        }
        break
      }
      case MESSAGE_AWARENESS: {
        const update = decoding.readVarUint8Array(decoder)
        // Identity comes from the verified token, never from the client's own claims.
        const sanitized = awarenessProtocol.modifyAwarenessUpdate(update, (state: unknown) => {
          if (typeof state !== 'object' || state === null) return state
          const record = state as Record<string, unknown>
          const user = typeof record.user === 'object' && record.user !== null ? (record.user as Record<string, unknown>) : {}
          return {
            ...record,
            user: { ...user, id: conn.claims.sub, name: conn.claims.name, role: conn.claims.role },
          }
        })
        awarenessProtocol.applyAwarenessUpdate(this.awareness, sanitized, conn)
        break
      }
      case MESSAGE_QUERY_AWARENESS: {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
        encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...this.awareness.getStates().keys()]))
        this.send(conn, encoding.toUint8Array(encoder))
        break
      }
      case MESSAGE_HEARTBEAT: {
        if (decoding.readVarUint(decoder) === HEARTBEAT_PING) this.send(conn, encodeHeartbeat(HEARTBEAT_PONG))
        break
      }
      default:
        this.options.log(`[room ${this.name}] ignored message type ${type}`)
    }
  }

  // ─── Reconciliation ────────────────────────────────────────────────────────

  private receiveUpdate(conn: Connection, update: Uint8Array): void {
    let summary: UpdateSummary
    try {
      summary = summarizeUpdate(update)
    } catch {
      this.options.log(`[room ${this.name}] dropping undecodable update from ${conn.claims.sub}`)
      return
    }
    if (isEmptySummary(summary)) return

    const quarantine = this.findQuarantine(conn, summary)
    if (quarantine !== null) {
      quarantine.conn = conn
      quarantine.updates.push(update)
      quarantine.summaries.push(summary)
      for (const client of insertClients(summary)) quarantine.clientIds.add(client)
      if (quarantine.reason === 'invariant') this.tryResolve(quarantine)
      return
    }

    if (conn.claims.role !== 'editor') {
      const q = this.openQuarantine(conn, update, summary, 'permission', [
        { code: 'permission-denied', entityIds: [], message: `${conn.claims.name} has read-only access` },
      ])
      // Nothing the client could do will make a viewer's write acceptable: compensate right away.
      this.compensate(q)
      return
    }

    const verdict = this.evaluate([update])
    if (verdict.ok) {
      Y.applyUpdate(this.doc, update, conn)
      this.baseline = verdict.keys
      this.reply(conn, { type: 'ack', summary })
    } else {
      this.openQuarantine(conn, update, summary, 'invariant', verdict.violations)
    }
  }

  /** Applies updates to the shadow replica and checks for newly introduced violations. */
  private evaluate(updates: readonly Uint8Array[]): { ok: true; keys: Set<string> } | { ok: false; violations: Violation[] } {
    if (this.shadow === null) {
      this.shadow = new Y.Doc({ gc: false })
      Y.applyUpdate(this.shadow, Y.encodeStateAsUpdate(this.doc))
    }
    for (const update of updates) Y.applyUpdate(this.shadow, update)
    const violations = validateYDoc(this.shadow)
    const introduced = newViolations(this.baseline, violations)
    if (introduced.length === 0) return { ok: true, keys: violationKeySet(violations) }
    this.shadow.destroy()
    this.shadow = null
    return { ok: false, violations: introduced }
  }

  private findQuarantine(conn: Connection, summary: UpdateSummary): Quarantine | null {
    const clients = insertClients(summary)
    for (const q of this.quarantines.values()) {
      if (q.conn === conn || [...clients].some((c) => q.clientIds.has(c))) return q
    }
    return null
  }

  private openQuarantine(
    conn: Connection,
    update: Uint8Array,
    summary: UpdateSummary,
    reason: RejectReason,
    violations: readonly Violation[],
  ): Quarantine {
    const id = randomUUID()
    const timeoutMs = reason === 'permission' ? 0 : this.options.quarantineTimeoutMs
    const quarantine: Quarantine = {
      id,
      conn,
      reason,
      violations,
      clientIds: insertClients(summary),
      updates: [update],
      summaries: [summary],
      timer: setTimeout(() => {
        const q = this.quarantines.get(id)
        if (q !== undefined) this.compensate(q)
      }, Math.max(timeoutMs, 1)),
    }
    if (reason === 'permission') clearTimeout(quarantine.timer)
    this.quarantines.set(id, quarantine)
    this.options.log(
      `[room ${this.name}] REJECT ${reason} from ${conn.claims.name}: ${violations.map((v) => v.message).join('; ')}`,
    )
    this.reply(conn, { type: 'reject', rejectionId: id, reason, violations, summary, timeoutMs })
    return quarantine
  }

  private tryResolve(quarantine: Quarantine): void {
    const verdict = this.evaluate(quarantine.updates)
    if (!verdict.ok) return
    clearTimeout(quarantine.timer)
    this.quarantines.delete(quarantine.id)
    const merged = Y.mergeUpdates(quarantine.updates)
    Y.applyUpdate(this.doc, merged, quarantine.conn)
    this.baseline = verdict.keys
    const summary = mergeSummaries(quarantine.summaries)
    this.options.log(`[room ${this.name}] RESOLVED ${quarantine.id} (client reverted)`)
    this.reply(quarantine.conn, { type: 'ack', summary })
    this.reply(quarantine.conn, { type: 'resolved', rejectionId: quarantine.id, outcome: 'client-reverted', summary })
  }

  /**
   * Integrates the quarantined updates and reverts them in the same breath with a scoped
   * UndoManager, so clocks stay contiguous while the net document state is unchanged.
   */
  private compensate(quarantine: Quarantine): void {
    clearTimeout(quarantine.timer)
    this.quarantines.delete(quarantine.id)
    const origin = new CompensationOrigin(quarantine.id)
    const scope = createWorkspaceDoc(this.doc).rootTypes()
    const undoManager = new Y.UndoManager(scope, { trackedOrigins: new Set<unknown>([origin]), captureTimeout: 0 })
    const produced: Uint8Array[] = []
    const collect = (update: Uint8Array): void => {
      produced.push(update)
    }
    this.doc.on('update', collect)
    this.compensating = true
    try {
      Y.applyUpdate(this.doc, Y.mergeUpdates(quarantine.updates), origin)
      undoManager.undo()
    } finally {
      this.compensating = false
      this.doc.off('update', collect)
      undoManager.destroy()
    }
    if (produced.length > 0) {
      const net = Y.mergeUpdates(produced)
      this.persist(net)
      this.broadcast(encodeSyncUpdate(net), null)
    }
    this.shadow?.destroy()
    this.shadow = null
    this.baseline = violationKeySet(validateYDoc(this.doc))
    const summary = mergeSummaries(quarantine.summaries)
    this.options.log(`[room ${this.name}] RESOLVED ${quarantine.id} (server compensated)`)
    this.reply(quarantine.conn, { type: 'resolved', rejectionId: quarantine.id, outcome: 'server-compensated', summary })
  }

  // ─── Persistence ───────────────────────────────────────────────────────────

  private persist(update: Uint8Array): void {
    this.persistence.appendUpdate(this.name, update)
    this.firstUncompactedAt ??= Date.now()
    if (this.persistence.pendingUpdateCount(this.name) >= this.options.compactUpdateThreshold) {
      this.compactNow()
      return
    }
    this.scheduleCompaction()
  }

  private scheduleCompaction(): void {
    if (this.compactTimer !== null) clearTimeout(this.compactTimer)
    const waited = Date.now() - (this.firstUncompactedAt ?? Date.now())
    const delay = Math.max(0, Math.min(this.options.compactDebounceMs, this.options.compactMaxWaitMs - waited))
    this.compactTimer = setTimeout(() => this.compactNow(), delay)
  }

  compactNow(): void {
    if (this.compactTimer !== null) clearTimeout(this.compactTimer)
    this.compactTimer = null
    this.firstUncompactedAt = null
    if (this.destroyed) return
    const result = this.persistence.compact(this.name, this.doc)
    if (result.foldedUpdates > 0) {
      this.options.log(
        `[room ${this.name}] compacted ${result.foldedUpdates} update(s): ${result.bytesBefore} → ${result.bytesAfter} bytes`,
      )
    }
  }

  // ─── Transport helpers ─────────────────────────────────────────────────────

  private send(conn: Connection, message: Uint8Array): void {
    if (conn.socket.readyState !== conn.socket.OPEN) return
    conn.socket.send(message, (error) => {
      if (error) this.options.log(`[room ${this.name}] send failed: ${error.message}`)
    })
  }

  private reply(conn: Connection, message: ReconcileMessage): void {
    this.send(conn, encodeReconcile(message))
  }

  private broadcast(message: Uint8Array, except: Connection | null): void {
    for (const conn of this.conns.values()) if (conn !== except) this.send(conn, message)
  }

  /** Protocol-level liveness check; returns sockets that missed the previous ping. */
  sweepDeadConnections(): WebSocket[] {
    const dead: WebSocket[] = []
    for (const conn of this.conns.values()) {
      if (!conn.alive) {
        dead.push(conn.socket)
        continue
      }
      conn.alive = false
      conn.socket.ping()
    }
    return dead
  }

  markAlive(socket: WebSocket): void {
    const conn = this.conns.get(socket)
    if (conn !== undefined) conn.alive = true
  }

  destroy(): void {
    if (this.destroyed) return
    for (const q of this.quarantines.values()) this.compensate(q)
    this.compactNow()
    this.destroyed = true
    this.shadow?.destroy()
    this.awareness.destroy()
    this.doc.destroy()
  }
}

function encodeSyncUpdate(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_SYNC)
  syncProtocol.writeUpdate(encoder, update)
  return encoding.toUint8Array(encoder)
}
