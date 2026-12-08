/**
 * Durable room storage on SQLite (better-sqlite3, synchronous and transactional).
 *
 *   rooms         one compacted Yjs state per room (BLOB) + its state vector
 *   room_updates  append-only log of updates accepted since the last compaction
 *
 * Every accepted update is appended immediately (crash safety). Compaction folds the log into
 * `rooms.state` via `Y.encodeStateAsUpdate(doc)` — which also drops garbage-collected (deleted)
 * content — and deletes the folded log rows in the same transaction.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import * as Y from 'yjs'

export interface CompactionResult {
  readonly room: string
  readonly foldedUpdates: number
  readonly bytesBefore: number
  readonly bytesAfter: number
}

export interface RoomStats {
  readonly room: string
  readonly stateBytes: number
  readonly pendingUpdates: number
  readonly pendingBytes: number
  readonly compactedAt: number | null
}

export interface RoomPersistence {
  /** The merged persisted state of a room, or null if the room has never been stored. */
  load(room: string): Uint8Array | null
  appendUpdate(room: string, update: Uint8Array): void
  /** Number of log rows not yet folded into the snapshot. */
  pendingUpdateCount(room: string): number
  compact(room: string, doc: Y.Doc): CompactionResult
  stats(room: string): RoomStats
  close(): void
}

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS rooms (
     name         TEXT PRIMARY KEY,
     state        BLOB    NOT NULL,
     state_vector BLOB    NOT NULL,
     byte_length  INTEGER NOT NULL,
     created_at   INTEGER NOT NULL,
     compacted_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS room_updates (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     room        TEXT    NOT NULL,
     update_data BLOB    NOT NULL,
     byte_length INTEGER NOT NULL,
     created_at  INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_room_updates_room ON room_updates (room, id);`,
]

interface StateRow {
  readonly state: Uint8Array
  readonly compacted_at: number
  readonly byte_length: number
}
interface UpdateRow {
  readonly id: number
  readonly update_data: Uint8Array
}
interface CountRow {
  readonly count: number
  readonly bytes: number | null
  readonly max_id: number | null
}

function prepareStatements(db: Database.Database) {
  return {
    getState: db.prepare<[string], StateRow>('SELECT state, compacted_at, byte_length FROM rooms WHERE name = ?'),
    getUpdates: db.prepare<[string], UpdateRow>('SELECT id, update_data FROM room_updates WHERE room = ? ORDER BY id'),
    appendUpdate: db.prepare<[string, Uint8Array, number, number]>(
      'INSERT INTO room_updates (room, update_data, byte_length, created_at) VALUES (?, ?, ?, ?)',
    ),
    countUpdates: db.prepare<[string], CountRow>(
      'SELECT COUNT(*) AS count, SUM(byte_length) AS bytes, MAX(id) AS max_id FROM room_updates WHERE room = ?',
    ),
    upsertState: db.prepare<[string, Uint8Array, Uint8Array, number, number, number]>(
      `INSERT INTO rooms (name, state, state_vector, byte_length, created_at, compacted_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET state = excluded.state, state_vector = excluded.state_vector,
         byte_length = excluded.byte_length, compacted_at = excluded.compacted_at`,
    ),
    deleteFolded: db.prepare<[string, number]>('DELETE FROM room_updates WHERE room = ? AND id <= ?'),
  }
}
type Statements = ReturnType<typeof prepareStatements>

export class SqlitePersistence implements RoomPersistence {
  private readonly db: Database.Database
  private readonly statements: Statements

  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true })
    this.db = new Database(filename)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.migrate()
    this.statements = prepareStatements(this.db)
  }

  private migrate(): void {
    const current = Number(this.db.pragma('user_version', { simple: true }))
    for (let version = current; version < MIGRATIONS.length; version++) {
      const sql = MIGRATIONS[version]
      if (sql === undefined) continue
      this.db.transaction(() => {
        this.db.exec(sql)
        this.db.pragma(`user_version = ${version + 1}`)
      })()
    }
  }

  load(room: string): Uint8Array | null {
    const row = this.statements.getState.get(room)
    const updates = this.statements.getUpdates.all(room).map((r) => new Uint8Array(r.update_data))
    const parts = row === undefined ? updates : [new Uint8Array(row.state), ...updates]
    if (parts.length === 0) return null
    return parts.length === 1 ? (parts[0] as Uint8Array) : Y.mergeUpdates(parts)
  }

  appendUpdate(room: string, update: Uint8Array): void {
    this.statements.appendUpdate.run(room, update, update.byteLength, Date.now())
  }

  pendingUpdateCount(room: string): number {
    return this.statements.countUpdates.get(room)?.count ?? 0
  }

  compact(room: string, doc: Y.Doc): CompactionResult {
    return this.db.transaction((): CompactionResult => {
      const counts = this.statements.countUpdates.get(room)
      const previous = this.statements.getState.get(room)
      const bytesBefore = (previous?.byte_length ?? 0) + (counts?.bytes ?? 0)
      // The in-memory doc already contains every logged update (they are appended after being applied).
      const state = Y.encodeStateAsUpdate(doc)
      const now = Date.now()
      this.statements.upsertState.run(room, state, Y.encodeStateVector(doc), state.byteLength, now, now)
      if (counts?.max_id != null) this.statements.deleteFolded.run(room, counts.max_id)
      return { room, foldedUpdates: counts?.count ?? 0, bytesBefore, bytesAfter: state.byteLength }
    })()
  }

  stats(room: string): RoomStats {
    const row = this.statements.getState.get(room)
    const counts = this.statements.countUpdates.get(room)
    return {
      room,
      stateBytes: row?.byte_length ?? 0,
      pendingUpdates: counts?.count ?? 0,
      pendingBytes: counts?.bytes ?? 0,
      compactedAt: row?.compacted_at ?? null,
    }
  }

  close(): void {
    this.db.close()
  }
}
