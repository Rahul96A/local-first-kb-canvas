import { useMemo, useSyncExternalStore } from 'react'
import type { DeepReadonly } from '../types/crdt'
import { createYjsSnapshotStore, type Selector, type SnapshotStoreOptions } from './snapshotStore'
import type { SchemaDefinition, TypedYDoc } from './TypedYDoc'

/**
 * Subscribes a component to a projection of the Y.Doc.
 *
 * - The selector runs only after a relevant Yjs transaction (or when the selector identity changes).
 * - Results are structurally shared with the previous snapshot and deeply frozen, so an unchanged
 *   projection keeps the same reference and `useSyncExternalStore` skips the re-render.
 * - Pass `observe` to restrict invalidation to specific root types (e.g. only `canvasNodes`).
 *
 * Prefer a stable selector (module-level function or `useCallback`); an inline lambda is correct
 * but re-runs the projection on every render.
 */
export function useYjsSelector<TSchema extends SchemaDefinition, T>(
  doc: TypedYDoc<TSchema>,
  selector: Selector<TSchema, T>,
  options: SnapshotStoreOptions<TSchema> = {},
): DeepReadonly<T> {
  const observeKey = options.observe?.join('|') ?? '*'
  // The store is recreated only when the document or the observed roots change.
  const store = useMemo(() => createYjsSnapshotStore(doc, selector, options), [doc, observeKey])
  store.setSelector(selector)
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
