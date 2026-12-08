/**
 * Framework-agnostic external store that projects a Y.Doc into immutable snapshots.
 * `useYjsSelector` wraps it for React; tests and the server can use it directly.
 */
import type * as Y from 'yjs'
import type { DeepReadonly } from '../types/crdt'
import { deepFreeze, structuralShare } from './structural'
import type { RootTypes, SchemaDefinition, TypedYDoc } from './TypedYDoc'

export type Selector<TSchema extends SchemaDefinition, T> = (root: RootTypes<TSchema>) => T

export interface SnapshotStoreOptions<TSchema extends SchemaDefinition> {
  /**
   * Root keys whose deep changes invalidate the snapshot. When omitted, every transaction that
   * changed anything invalidates it.
   */
  readonly observe?: ReadonlyArray<keyof TSchema & string>
}

export interface SnapshotStore<T> {
  readonly subscribe: (onChange: () => void) => () => void
  readonly getSnapshot: () => DeepReadonly<T>
}

export interface YjsSnapshotStore<TSchema extends SchemaDefinition, T> extends SnapshotStore<T> {
  setSelector(selector: Selector<TSchema, T>): void
  /** Number of times the selector actually ran (useful for render-efficiency tests). */
  readonly computeCount: () => number
}

export function createYjsSnapshotStore<TSchema extends SchemaDefinition, T>(
  doc: TypedYDoc<TSchema>,
  initialSelector: Selector<TSchema, T>,
  options: SnapshotStoreOptions<TSchema> = {},
): YjsSnapshotStore<TSchema, T> {
  let selector = initialSelector
  let current: DeepReadonly<T> | undefined
  let dirty = true
  let computations = 0
  const listeners = new Set<() => void>()
  let detach: (() => void) | null = null

  const invalidate = (): void => {
    dirty = true
    for (const listener of [...listeners]) listener()
  }

  const attach = (): (() => void) => {
    const keys = options.observe
    if (keys !== undefined && keys.length > 0) {
      const types = keys.map((key) => doc.root[key] as unknown as Y.AbstractType<Y.YEvent<Y.AbstractType<unknown>>>)
      const handler = (): void => invalidate()
      for (const type of types) type.observeDeep(handler)
      return () => {
        for (const type of types) type.unobserveDeep(handler)
      }
    }
    return doc.onAfterTransaction((tr) => {
      if (tr.changed.size > 0 || tr.deleteSet.clients.size > 0) invalidate()
    })
  }

  const getSnapshot = (): DeepReadonly<T> => {
    if (dirty || current === undefined) {
      computations++
      const next = selector(doc.root)
      const shared = current === undefined ? next : structuralShare(current, next)
      current = deepFreeze(shared)
      dirty = false
    }
    return current
  }

  const subscribe = (onChange: () => void): (() => void) => {
    listeners.add(onChange)
    if (detach === null) {
      detach = attach()
      // Changes that happened while nobody listened were not tracked.
      dirty = true
    }
    return () => {
      listeners.delete(onChange)
      if (listeners.size === 0 && detach !== null) {
        detach()
        detach = null
      }
    }
  }

  return {
    subscribe,
    getSnapshot,
    setSelector(next) {
      if (next !== selector) {
        selector = next
        dirty = true
      }
    },
    computeCount: () => computations,
  }
}
