import type { Awareness } from 'y-protocols/awareness'
import {
  ROLES,
  WORKSPACE_MODES,
  type CanvasPointer,
  type LocalAwarenessFields,
  type PresenceUser,
  type RemotePresence,
} from '../types/crdt'

function parseUser(value: unknown): PresenceUser | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, name, color, role } = value as Record<string, unknown>
  const knownRole = ROLES.find((r) => r === role) ?? 'editor'
  if (typeof id !== 'string' || typeof name !== 'string' || typeof color !== 'string') return null
  return { id, name, color, role: knownRole }
}

function parsePointer(value: unknown): CanvasPointer | null {
  if (typeof value !== 'object' || value === null) return null
  const { x, y } = value as Record<string, unknown>
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
}

/** Remote peers' presence, validated (awareness payloads are untrusted). Local client excluded. */
export function readRemotePresence(awareness: Awareness): RemotePresence[] {
  const peers: RemotePresence[] = []
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === awareness.clientID) return
    const record = state as Record<string, unknown>
    const user = parseUser(record.user)
    if (user === null) return
    const selection = Array.isArray(record.selection) ? record.selection.filter((s): s is string => typeof s === 'string').slice(0, 500) : []
    peers.push({
      clientId,
      user,
      pointer: parsePointer(record.pointer),
      selection,
      mode: WORKSPACE_MODES.find((m) => m === record.mode) ?? 'document',
      inDocument: typeof record.cursor === 'object' && record.cursor !== null,
    })
  })
  return peers.sort((a, b) => a.clientId - b.clientId)
}

export function setLocalPresence<K extends keyof LocalAwarenessFields>(awareness: Awareness, key: K, value: LocalAwarenessFields[K]): void {
  awareness.setLocalStateField(key, value)
}

/** Subscribable, cached list of remote peers for `useSyncExternalStore`. */
export class PresenceStore {
  private snapshot: readonly RemotePresence[] = []
  private readonly listeners = new Set<() => void>()
  private readonly detach: () => void

  constructor(private readonly awareness: Awareness) {
    const onChange = (): void => {
      this.snapshot = Object.freeze(readRemotePresence(this.awareness))
      for (const listener of [...this.listeners]) listener()
    }
    awareness.on('change', onChange)
    this.detach = () => awareness.off('change', onChange)
    this.snapshot = Object.freeze(readRemotePresence(awareness))
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): readonly RemotePresence[] => this.snapshot

  destroy(): void {
    this.detach()
    this.listeners.clear()
  }
}
