/**
 * Headless test harness: an in-process sync server (in-memory SQLite) and Node clients that use the
 * exact same CRDT, rollback and sync modules as the browser app (minus React and IndexedDB).
 */
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { OptimisticRollbackManager, type RollbackEvent } from '../src/crdt/optimisticRollback'
import { createWorkspaceDoc, type WorkspaceDoc } from '../src/crdt/workspaceSchema'
import { readCanvas, type CanvasSnapshot } from '../src/crdt/canvasModel'
import { validateWorkspace } from '../src/crdt/validation'
import { fetchRoomToken } from '../src/sync/auth'
import { SyncConnection } from '../src/sync/SyncConnection'
import type { PresenceUser, Role } from '../src/types/crdt'
import { SqlitePersistence, type RoomPersistence } from '../server/persistence'
import { createSyncServer, type SyncServer } from '../server/server'

export const TEST_SECRET = 'test-secret'

export interface HarnessServer {
  readonly server: SyncServer
  readonly persistence: RoomPersistence
  readonly port: number
  readonly httpBaseUrl: string
  readonly syncUrl: string
  readonly logs: string[]
  close(): Promise<void>
}

export async function startServer(
  options: { quarantineTimeoutMs?: number; persistence?: RoomPersistence; verbose?: boolean } = {},
): Promise<HarnessServer> {
  const persistence = options.persistence ?? new SqlitePersistence(':memory:')
  const logs: string[] = []
  const log = (message: string): void => {
    logs.push(message)
    if (options.verbose === true) console.log(`    ${message}`)
  }
  const server = createSyncServer({
    persistence,
    secret: TEST_SECRET,
    allowDevTokens: true,
    heartbeatIntervalMs: 60_000,
    roomIdleMs: 60_000,
    room: { quarantineTimeoutMs: options.quarantineTimeoutMs ?? 3_000, compactDebounceMs: 50, compactMaxWaitMs: 200 },
    log,
  })
  const port = await server.listen(0, '127.0.0.1')
  return {
    server,
    persistence,
    port,
    logs,
    httpBaseUrl: `http://127.0.0.1:${port}`,
    syncUrl: `ws://127.0.0.1:${port}/sync`,
    async close() {
      await server.close()
    },
  }
}

export interface HarnessClient {
  readonly name: string
  readonly user: PresenceUser
  readonly doc: WorkspaceDoc
  readonly rollback: OptimisticRollbackManager
  readonly connection: SyncConnection
  readonly awareness: Awareness
  readonly rollbackEvents: RollbackEvent[]
  canvas(): CanvasSnapshot
  goOffline(): void
  goOnline(): void
  destroy(): void
}

export async function createClient(
  server: HarnessServer,
  room: string,
  name: string,
  role: Role = 'editor',
): Promise<HarnessClient> {
  const user: PresenceUser = { id: `user-${name.toLowerCase()}`, name, color: '#2563eb', role }
  const doc = createWorkspaceDoc(new Y.Doc())
  const rollback = new OptimisticRollbackManager(doc, { readOnly: role === 'viewer' })
  const awareness = new Awareness(doc.ydoc)
  awareness.setLocalStateField('user', user)
  const rollbackEvents: RollbackEvent[] = []
  rollback.onRollback((event) => rollbackEvents.push(event))
  const connection = new SyncConnection({
    serverUrl: server.syncUrl,
    room,
    doc,
    awareness,
    rollback,
    getToken: () => fetchRoomToken(server.httpBaseUrl, room, user),
    heartbeatIntervalMs: 60_000,
    maxBackoffMs: 200,
  })
  await connection.start()
  await connection.whenSynced()
  return {
    name,
    user,
    doc,
    rollback,
    connection,
    awareness,
    rollbackEvents,
    canvas: () => readCanvas(doc.root),
    goOffline: () => connection.setManualOffline(true),
    goOnline: () => connection.setManualOffline(false),
    destroy: () => {
      connection.destroy()
      rollback.destroy()
      awareness.destroy()
      doc.destroy()
    },
  }
}

export async function waitFor(description: string, predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for: ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/** Two replicas converged when they hold exactly the same set of items and deletions. */
export function converged(a: Y.Doc, b: Y.Doc): boolean {
  const sa = Y.encodeStateVector(a)
  const sb = Y.encodeStateVector(b)
  if (sa.length !== sb.length || !sa.every((byte, i) => byte === sb[i])) return false
  return JSON.stringify(a.getMap('canvasNodes').toJSON()) === JSON.stringify(b.getMap('canvasNodes').toJSON()) &&
    a.getXmlFragment('docBlocks').toString() === b.getXmlFragment('docBlocks').toString() &&
    JSON.stringify(a.getMap('workspaceMeta').toJSON()) === JSON.stringify(b.getMap('workspaceMeta').toJSON())
}

export function violationsOf(doc: WorkspaceDoc): number {
  return validateWorkspace(doc.root).length
}

/** Plain-text content of the first paragraph block of the document. */
export function firstParagraphText(doc: WorkspaceDoc): string {
  const first = doc.root.docBlocks.get(0)
  if (!(first instanceof Y.XmlElement)) return ''
  return first
    .toArray()
    .map((child) => (child instanceof Y.XmlText ? child.toString() : ''))
    .join('')
}
