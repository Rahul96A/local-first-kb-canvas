/**
 * Compact descriptions of *which* Yjs items an update or transaction touches.
 *
 * The server attaches a summary to every ACK / REJECT so the client can map a reconciliation
 * verdict back to the optimistic actions that produced the affected items.
 */
import * as Y from 'yjs'

/** [client, clock, length] */
export type IdRange = readonly [client: number, clock: number, len: number]

export interface UpdateSummary {
  /** Items created by the update. */
  readonly inserts: readonly IdRange[]
  /** Items deleted by the update (may reference other clients' items). */
  readonly deletes: readonly IdRange[]
}

export const EMPTY_SUMMARY: UpdateSummary = Object.freeze({ inserts: [], deletes: [] })

function normalize(ranges: IdRange[]): IdRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number, number]> = []
  for (const [client, clock, len] of sorted) {
    if (len <= 0) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && last[0] === client && clock <= last[1] + last[2]) {
      last[2] = Math.max(last[1] + last[2], clock + len) - last[1]
    } else {
      merged.push([client, clock, len])
    }
  }
  return merged
}

export function summarizeUpdate(update: Uint8Array): UpdateSummary {
  const { structs, ds } = Y.decodeUpdate(update)
  const inserts: IdRange[] = []
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue
    inserts.push([struct.id.client, struct.id.clock, struct.length])
  }
  const deletes: IdRange[] = []
  ds.clients.forEach((items, client) => {
    for (const item of items) deletes.push([client, item.clock, item.len])
  })
  return { inserts: normalize(inserts), deletes: normalize(deletes) }
}

export function summarizeTransaction(tr: Y.Transaction): UpdateSummary {
  const inserts: IdRange[] = []
  tr.afterState.forEach((after, client) => {
    const before = tr.beforeState.get(client) ?? 0
    if (after > before) inserts.push([client, before, after - before])
  })
  const deletes: IdRange[] = []
  tr.deleteSet.clients.forEach((items, client) => {
    for (const item of items) deletes.push([client, item.clock, item.len])
  })
  return { inserts: normalize(inserts), deletes: normalize(deletes) }
}

export function mergeSummaries(summaries: readonly UpdateSummary[]): UpdateSummary {
  return {
    inserts: normalize(summaries.flatMap((s) => [...s.inserts])),
    deletes: normalize(summaries.flatMap((s) => [...s.deletes])),
  }
}

function rangesOverlap(a: readonly IdRange[], b: readonly IdRange[]): boolean {
  for (const [ca, clockA, lenA] of a) {
    for (const [cb, clockB, lenB] of b) {
      if (ca === cb && clockA < clockB + lenB && clockB < clockA + lenA) return true
    }
  }
  return false
}

export function summariesOverlap(a: UpdateSummary, b: UpdateSummary): boolean {
  return rangesOverlap(a.inserts, b.inserts) || rangesOverlap(a.deletes, b.deletes)
}

/** True when every inserted range of `inner` is contained in `outer` and every deletion is covered. */
export function summaryCovers(outer: UpdateSummary, inner: UpdateSummary): boolean {
  const covered = (ranges: readonly IdRange[], [client, clock, len]: IdRange): boolean =>
    ranges.some(([c, start, l]) => c === client && start <= clock && clock + len <= start + l)
  return inner.inserts.every((r) => covered(outer.inserts, r)) && inner.deletes.every((r) => covered(outer.deletes, r))
}

export function insertClients(summary: UpdateSummary): Set<number> {
  return new Set(summary.inserts.map(([client]) => client))
}

export function isEmptySummary(summary: UpdateSummary): boolean {
  return summary.inserts.length === 0 && summary.deletes.length === 0
}

export function isIdRange(value: unknown): value is IdRange {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0)
  )
}

export function parseSummary(value: unknown): UpdateSummary | null {
  if (typeof value !== 'object' || value === null) return null
  const { inserts, deletes } = value as Record<string, unknown>
  if (!Array.isArray(inserts) || !Array.isArray(deletes)) return null
  if (!inserts.every(isIdRange) || !deletes.every(isIdRange)) return null
  return { inserts, deletes }
}
