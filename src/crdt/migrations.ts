/**
 * CRDT schema migrations. Each migration must be idempotent and commutative with itself, because
 * several offline replicas may run the same migration concurrently and merge afterwards.
 */
import * as Y from 'yjs'
import { CRDT_SCHEMA_VERSION } from '../types/crdt'
import { getMetaField, setMetaField } from './metaModel'
import type { WorkspaceDoc, WorkspaceRoot } from './workspaceSchema'
import type { TransactionOrigin } from './TypedYDoc'

interface Migration {
  readonly version: number
  readonly description: string
  readonly migrate: (root: WorkspaceRoot) => void
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'Backfill updatedAt/updatedBy on canvas elements created before audit fields existed',
    migrate: (root) => {
      root.canvasNodes.forEach((value: unknown) => {
        if (!(value instanceof Y.Map)) return
        const element = value as Y.Map<unknown>
        if (typeof element.get('updatedAt') !== 'number') element.set('updatedAt', 0)
        if (typeof element.get('updatedBy') !== 'string') element.set('updatedBy', 'migration')
      })
    },
  },
]

export const MIGRATION_ORIGIN = 'schema-migration'

/** Runs pending migrations in one transaction. Returns the versions that were applied. */
export function runMigrations(doc: WorkspaceDoc, origin: TransactionOrigin = MIGRATION_ORIGIN): number[] {
  const current = getMetaField(doc.root, 'schemaVersion')
  if (current >= CRDT_SCHEMA_VERSION) return []
  const pending = MIGRATIONS.filter((m) => m.version > current && m.version <= CRDT_SCHEMA_VERSION)
  doc.transact((root) => {
    for (const migration of pending) migration.migrate(root)
    setMetaField(root, 'schemaVersion', CRDT_SCHEMA_VERSION)
  }, origin)
  return pending.map((m) => m.version)
}
