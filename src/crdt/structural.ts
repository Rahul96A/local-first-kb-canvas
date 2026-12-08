import type { DeepReadonly } from '../types/crdt'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Recursively freezes plain objects and arrays. Already-frozen subtrees are skipped (O(changed)). */
export function deepFreeze<T>(value: T): DeepReadonly<T> {
  if ((Array.isArray(value) || isPlainObject(value)) && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value as DeepReadonly<T>
}

/**
 * Returns `prev` when `next` is structurally equal to it; otherwise returns a copy of `next` that
 * reuses every unchanged subtree of `prev`. Unchanged canvas elements therefore keep their object
 * identity across Yjs transactions, which makes `React.memo` on element components effective.
 */
export function structuralShare<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next
  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length
    const result = next.map((item: unknown, i: number) => {
      const shared = structuralShare(prev[i], item)
      if (shared !== prev[i]) same = false
      return shared
    })
    return (same ? prev : result) as T
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const prevKeys = Object.keys(prev)
    const nextKeys = Object.keys(next)
    let same = prevKeys.length === nextKeys.length
    const result: Record<string, unknown> = {}
    for (const key of nextKeys) {
      const prevValue = prev[key]
      const shared = structuralShare(prevValue, next[key])
      if (shared !== prevValue || !(key in prev)) same = false
      result[key] = shared
    }
    return (same ? prev : result) as T
  }
  return next
}
