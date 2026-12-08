/**
 * Typed IndexedDB persistence for a workspace Y.Doc.
 *
 * Object stores (one database per workspace):
 *   updates      auto-increment log of incremental Yjs updates (append-only between compactions)
 *   checkpoints  rotating compacted snapshots: full state + state vector + CRDT schema version
 *   meta         small key/value records (last hydration stats, client info)
 *
 * Cold start reads the newest checkpoint plus the update tail in ONE read transaction, merges them
 * with `Y.mergeUpdates` and applies a single update — that keeps hydration in the low-millisecond
 * range even for documents with long edit histories.
 */
import * as Y from 'yjs'
import { CRDT_SCHEMA_VERSION } from '../types/crdt'

/** IndexedDB *database* schema version (object stores / indexes), independent of the CRDT schema. */
export const STORAGE_SCHEMA_VERSION = 2
const CHECKPOINTS_TO_KEEP = 3
const DB_PREFIX = 'lfkb-workspace:'

const STORE_UPDATES = 'updates'
const STORE_CHECKPOINTS = 'checkpoints'
const STORE_META = 'meta'
type StoreName = typeof STORE_UPDATES | typeof STORE_CHECKPOINTS | typeof STORE_META

export interface UpdateRecord {
  readonly seq?: number
  readonly update: Uint8Array
  readonly createdAt: number
}

export interface CheckpointRecord {
  readonly id?: number
  /** Format version of this record. */
  readonly recordVersion: number
  /** CRDT schema version of the document content when the checkpoint was taken. */
  readonly crdtSchemaVersion: number
  readonly state: Uint8Array
  readonly stateVector: Uint8Array
  /** Highest `updates.seq` folded into `state`. */
  readonly upToSeq: number
  readonly createdAt: number
  readonly byteLength: number
}

export interface MetaRecord {
  readonly key: string
  readonly value: string | number | boolean
}

export interface HydrationReport {
  readonly durationMs: number
  readonly checkpointLoaded: boolean
  readonly checkpointId: number | null
  readonly updatesApplied: number
  readonly bytes: number
  readonly crdtSchemaVersion: number | null
}

export interface WorkspaceIndexedDBOptions {
  /** Inject a factory (e.g. fake-indexeddb in tests). Defaults to `globalThis.indexedDB`. */
  readonly indexedDB?: IDBFactory
  /** Number of stored incremental updates that triggers automatic compaction. */
  readonly compactThreshold?: number
  /** Delay used to batch bursts of updates (drags, typing) into one IndexedDB write. */
  readonly flushDelayMs?: number
}

// ─── Promise helpers ─────────────────────────────────────────────────────────

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

function isUpdateRecord(value: unknown): value is UpdateRecord & { seq: number } {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return typeof r.seq === 'number' && r.update instanceof Uint8Array
}

/** Upgrades checkpoint records written by older builds to the current record format. */
function upgradeCheckpoint(value: unknown): CheckpointRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const r = value as Record<string, unknown>
  if (!(r.state instanceof Uint8Array) || typeof r.upToSeq !== 'number') return null
  const recordVersion = typeof r.recordVersion === 'number' ? r.recordVersion : 1
  if (recordVersion > STORAGE_SCHEMA_VERSION) {
    throw new Error(`Checkpoint was written by a newer client (record v${recordVersion})`)
  }
  const stateVector = r.stateVector instanceof Uint8Array ? r.stateVector : Y.encodeStateVectorFromUpdate(r.state)
  return {
    ...(typeof r.id === 'number' ? { id: r.id } : {}),
    recordVersion: STORAGE_SCHEMA_VERSION,
    crdtSchemaVersion: typeof r.crdtSchemaVersion === 'number' ? r.crdtSchemaVersion : 0,
    state: r.state,
    stateVector,
    upToSeq: r.upToSeq,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
    byteLength: r.state.byteLength,
  }
}

/** Ordered database migrations; index i upgrades from version i to i + 1. */
const DB_MIGRATIONS: ReadonlyArray<(db: IDBDatabase) => void> = [
  (db) => {
    db.createObjectStore(STORE_UPDATES, { keyPath: 'seq', autoIncrement: true })
    db.createObjectStore(STORE_CHECKPOINTS, { keyPath: 'id', autoIncrement: true })
  },
  (db) => {
    db.createObjectStore(STORE_META, { keyPath: 'key' })
  },
]

// ─── WorkspaceIndexedDB ──────────────────────────────────────────────────────

export class WorkspaceIndexedDB {
  /** Transaction origin used when applying stored state, so it is not written back. */
  readonly origin = this
  private readonly db: IDBDatabase
  private readonly compactThreshold: number
  private readonly flushDelayMs: number
  private queue: Uint8Array[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushing: Promise<void> = Promise.resolve()
  private storedSinceCheckpoint = 0
  private boundDoc: Y.Doc | null = null
  private closed = false

  private constructor(db: IDBDatabase, options: WorkspaceIndexedDBOptions) {
    this.db = db
    this.compactThreshold = options.compactThreshold ?? 300
    this.flushDelayMs = options.flushDelayMs ?? 25
  }

  static async open(workspaceId: string, options: WorkspaceIndexedDBOptions = {}): Promise<WorkspaceIndexedDB> {
    const factory = options.indexedDB ?? globalThis.indexedDB
    if (factory === undefined) throw new Error('IndexedDB is not available in this environment')
    const request = factory.open(`${DB_PREFIX}${workspaceId}`, STORAGE_SCHEMA_VERSION)
    request.onupgradeneeded = (event) => {
      const db = request.result
      for (let v = event.oldVersion; v < STORAGE_SCHEMA_VERSION; v++) DB_MIGRATIONS[v]?.(db)
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'))
      request.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another open tab'))
    })
    // Another tab upgraded the schema: close so the upgrade can proceed; this instance stops writing.
    db.onversionchange = () => db.close()
    return new WorkspaceIndexedDB(db, options)
  }

  static deleteDatabase(workspaceId: string, factory: IDBFactory = globalThis.indexedDB): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = factory.deleteDatabase(`${DB_PREFIX}${workspaceId}`)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error ?? new Error('Failed to delete database'))
    })
  }

  private tx(stores: StoreName[], mode: IDBTransactionMode): IDBTransaction {
    if (this.closed) throw new Error('WorkspaceIndexedDB is closed')
    return this.db.transaction(stores, mode)
  }

  /** Loads the newest valid checkpoint plus every later update into `doc` as one update. */
  async hydrate(doc: Y.Doc): Promise<HydrationReport> {
    const started = performance.now()
    const tx = this.tx([STORE_CHECKPOINTS, STORE_UPDATES], 'readonly')
    const checkpointsRaw = await requestToPromise(tx.objectStore(STORE_CHECKPOINTS).getAll())
    const checkpoints = checkpointsRaw
      .map(upgradeCheckpoint)
      .filter((c): c is CheckpointRecord => c !== null)
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
    const updatesRaw = await requestToPromise(tx.objectStore(STORE_UPDATES).getAll())
    await transactionDone(tx)
    const updates = updatesRaw.filter(isUpdateRecord)

    // Try the newest checkpoint first; fall back to older ones if a record is corrupt.
    for (const checkpoint of [...checkpoints, null]) {
      const tail = updates.filter((u) => checkpoint === null || u.seq > checkpoint.upToSeq).map((u) => u.update)
      const parts = checkpoint === null ? tail : [checkpoint.state, ...tail]
      try {
        const merged = parts.length === 0 ? null : parts.length === 1 ? parts[0] ?? null : Y.mergeUpdates(parts)
        if (merged !== null) Y.applyUpdate(doc, merged, this.origin)
        this.storedSinceCheckpoint = tail.length
        return {
          durationMs: performance.now() - started,
          checkpointLoaded: checkpoint !== null,
          checkpointId: checkpoint?.id ?? null,
          updatesApplied: tail.length,
          bytes: parts.reduce((sum, p) => sum + p.byteLength, 0),
          crdtSchemaVersion: checkpoint?.crdtSchemaVersion ?? null,
        }
      } catch (error) {
        if (checkpoint === null) throw error
        console.warn(`[storage] checkpoint ${checkpoint.id ?? '?'} is unreadable, trying an older one`, error)
      }
    }
    throw new Error('unreachable')
  }

  /** Persists every local or remote update of `doc` (except ones that came from this store). */
  bind(doc: Y.Doc): () => void {
    if (this.boundDoc !== null) throw new Error('WorkspaceIndexedDB is already bound to a document')
    this.boundDoc = doc
    const onUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === this.origin) return
      this.queue.push(update)
      this.scheduleFlush()
    }
    doc.on('update', onUpdate)
    return () => {
      doc.off('update', onUpdate)
      this.boundDoc = null
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flush()
    }, this.flushDelayMs)
  }

  /** Writes queued updates now. Safe to call concurrently; writes are serialized. */
  flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    const run = async (): Promise<void> => {
      if (this.queue.length === 0 || this.closed) return
      const batch = this.queue
      this.queue = []
      const update = batch.length === 1 ? (batch[0] as Uint8Array) : Y.mergeUpdates(batch)
      const tx = this.tx([STORE_UPDATES], 'readwrite')
      const record: UpdateRecord = { update, createdAt: Date.now() }
      tx.objectStore(STORE_UPDATES).add(record)
      await transactionDone(tx)
      this.storedSinceCheckpoint++
      if (this.storedSinceCheckpoint >= this.compactThreshold && this.boundDoc !== null) {
        await this.compactNow(this.boundDoc)
      }
    }
    this.flushing = this.flushing.then(run, run)
    return this.flushing
  }

  /** Folds the update log into a new checkpoint. Serialized with flushes. */
  compact(doc: Y.Doc): Promise<void> {
    const run = (): Promise<void> => this.compactNow(doc)
    this.flushing = this.flushing.then(run, run)
    return this.flushing
  }

  private async compactNow(doc: Y.Doc): Promise<void> {
    if (this.closed) return
    // Queued updates are already part of the in-memory doc, so the checkpoint covers them.
    this.queue = []
    const tx = this.tx([STORE_UPDATES, STORE_CHECKPOINTS, STORE_META], 'readwrite')
    const updatesStore = tx.objectStore(STORE_UPDATES)
    const checkpointStore = tx.objectStore(STORE_CHECKPOINTS)
    // Updates written by other tabs may not be in this doc yet: fold them in instead of dropping them.
    const stored = (await requestToPromise(updatesStore.getAll())).filter(isUpdateRecord)
    const upToSeq = stored.reduce((max, u) => Math.max(max, u.seq), 0)
    const state = stored.length > 0 ? Y.mergeUpdates([Y.encodeStateAsUpdate(doc), ...stored.map((u) => u.update)]) : Y.encodeStateAsUpdate(doc)
    const checkpoint: CheckpointRecord = {
      recordVersion: STORAGE_SCHEMA_VERSION,
      crdtSchemaVersion: CRDT_SCHEMA_VERSION,
      state,
      stateVector: Y.encodeStateVectorFromUpdate(state),
      upToSeq,
      createdAt: Date.now(),
      byteLength: state.byteLength,
    }
    checkpointStore.add(checkpoint)
    if (upToSeq > 0) updatesStore.delete(IDBKeyRange.upperBound(upToSeq))
    // Keep a few older checkpoints for corruption recovery.
    const keys = (await requestToPromise(checkpointStore.getAllKeys())).filter((k): k is number => typeof k === 'number')
    keys.sort((a, b) => a - b)
    for (const key of keys.slice(0, Math.max(0, keys.length - CHECKPOINTS_TO_KEEP))) checkpointStore.delete(key)
    const meta: MetaRecord = { key: 'lastCompactionAt', value: Date.now() }
    tx.objectStore(STORE_META).put(meta)
    await transactionDone(tx)
    this.storedSinceCheckpoint = 0
  }

  async stats(): Promise<{ updates: number; checkpoints: number; latestCheckpointBytes: number }> {
    const tx = this.tx([STORE_UPDATES, STORE_CHECKPOINTS], 'readonly')
    const updates = await requestToPromise(tx.objectStore(STORE_UPDATES).count())
    const checkpoints = (await requestToPromise(tx.objectStore(STORE_CHECKPOINTS).getAll()))
      .map(upgradeCheckpoint)
      .filter((c): c is CheckpointRecord => c !== null)
    await transactionDone(tx)
    const latest = checkpoints.sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]
    return { updates, checkpoints: checkpoints.length, latestCheckpointBytes: latest?.byteLength ?? 0 }
  }

  async setMeta(key: string, value: MetaRecord['value']): Promise<void> {
    const tx = this.tx([STORE_META], 'readwrite')
    const record: MetaRecord = { key, value }
    tx.objectStore(STORE_META).put(record)
    await transactionDone(tx)
  }

  async getMeta(key: string): Promise<MetaRecord['value'] | undefined> {
    const tx = this.tx([STORE_META], 'readonly')
    const raw: unknown = await requestToPromise(tx.objectStore(STORE_META).get(key))
    await transactionDone(tx)
    if (typeof raw !== 'object' || raw === null) return undefined
    const value: unknown = (raw as Record<string, unknown>).value
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : undefined
  }

  async close(): Promise<void> {
    await this.flush()
    this.closed = true
    this.db.close()
  }
}
