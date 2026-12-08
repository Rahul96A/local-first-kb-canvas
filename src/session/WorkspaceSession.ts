/**
 * Wires one workspace together: Y.Doc ← IndexedDB hydration → migrations → rollback manager →
 * awareness → WebSocket sync. Local-first: the session is usable as soon as IndexedDB hydration
 * finishes, whether or not the server is reachable.
 */
import { Awareness } from 'y-protocols/awareness'
import { runMigrations } from '../crdt/migrations'
import { OptimisticRollbackManager } from '../crdt/optimisticRollback'
import { createWorkspaceDoc, type WorkspaceDoc } from '../crdt/workspaceSchema'
import { WorkspaceIndexedDB, type HydrationReport } from '../storage/indexedDbPersistence'
import { fetchRoomToken } from '../sync/auth'
import { SyncConnection } from '../sync/SyncConnection'
import type { PresenceUser, WorkspaceMode } from '../types/crdt'
import { PresenceStore, setLocalPresence } from './presence'

export interface WorkspaceSessionConfig {
  readonly workspaceId: string
  readonly user: PresenceUser
  /** WebSocket base, e.g. ws://localhost:5173/sync */
  readonly syncUrl: string
  /** HTTP base for the token endpoint, e.g. http://localhost:5173 */
  readonly httpBaseUrl: string
  readonly initialMode: WorkspaceMode
}

export class WorkspaceSession {
  readonly workspaceId: string
  readonly doc: WorkspaceDoc
  readonly awareness: Awareness
  readonly rollback: OptimisticRollbackManager
  readonly connection: SyncConnection
  readonly presence: PresenceStore
  readonly persistence: WorkspaceIndexedDB | null
  readonly hydration: HydrationReport | null
  readonly storageError: string | null
  private user: PresenceUser
  private readonly disposers: Array<() => void> = []

  private constructor(args: {
    config: WorkspaceSessionConfig
    doc: WorkspaceDoc
    persistence: WorkspaceIndexedDB | null
    hydration: HydrationReport | null
    storageError: string | null
  }) {
    const { config } = args
    this.workspaceId = config.workspaceId
    this.user = config.user
    this.doc = args.doc
    this.persistence = args.persistence
    this.hydration = args.hydration
    this.storageError = args.storageError
    this.rollback = new OptimisticRollbackManager(this.doc, { readOnly: config.user.role === 'viewer' })
    this.awareness = new Awareness(this.doc.ydoc)
    setLocalPresence(this.awareness, 'user', config.user)
    setLocalPresence(this.awareness, 'pointer', null)
    setLocalPresence(this.awareness, 'selection', [])
    setLocalPresence(this.awareness, 'mode', config.initialMode)
    this.presence = new PresenceStore(this.awareness)
    this.connection = new SyncConnection({
      serverUrl: config.syncUrl,
      room: config.workspaceId,
      doc: this.doc,
      awareness: this.awareness,
      rollback: this.rollback,
      getToken: () => fetchRoomToken(config.httpBaseUrl, config.workspaceId, this.user),
    })

    if (typeof window !== 'undefined' && this.persistence !== null) {
      const persistence = this.persistence
      const flush = (): void => {
        void persistence.flush()
      }
      const onVisibility = (): void => {
        if (document.visibilityState === 'hidden') flush()
      }
      window.addEventListener('pagehide', flush)
      document.addEventListener('visibilitychange', onVisibility)
      this.disposers.push(() => {
        window.removeEventListener('pagehide', flush)
        document.removeEventListener('visibilitychange', onVisibility)
      })
    }
  }

  static async open(config: WorkspaceSessionConfig): Promise<WorkspaceSession> {
    const doc = createWorkspaceDoc()
    let persistence: WorkspaceIndexedDB | null = null
    let hydration: HydrationReport | null = null
    let storageError: string | null = null
    try {
      persistence = await WorkspaceIndexedDB.open(config.workspaceId)
      hydration = await persistence.hydrate(doc.ydoc)
      persistence.bind(doc.ydoc)
    } catch (error) {
      storageError = error instanceof Error ? error.message : 'IndexedDB unavailable'
      console.warn('[session] running without offline persistence:', storageError)
    }
    if (config.user.role === 'editor') runMigrations(doc)
    const session = new WorkspaceSession({ config, doc, persistence, hydration, storageError })
    void session.connection.start()
    return session
  }

  get currentUser(): PresenceUser {
    return this.user
  }

  get canEdit(): boolean {
    return this.user.role === 'editor'
  }

  updateUser(user: PresenceUser): void {
    this.user = user
    setLocalPresence(this.awareness, 'user', user)
  }

  async destroy(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.connection.destroy()
    this.presence.destroy()
    this.awareness.destroy()
    this.rollback.destroy()
    if (this.persistence !== null) await this.persistence.close()
    this.doc.destroy()
  }
}
