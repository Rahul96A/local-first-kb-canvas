import { nanoid } from 'nanoid'
import type { PresenceUser, Role } from '../types/crdt'

const STORAGE_KEY = 'lfkb:identity'
const PALETTE = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d']
const ADJECTIVES = ['Swift', 'Quiet', 'Bright', 'Curious', 'Bold', 'Calm', 'Clever', 'Lucky']
const ANIMALS = ['Otter', 'Falcon', 'Lynx', 'Panda', 'Heron', 'Fox', 'Koala', 'Orca']

interface StoredIdentity {
  readonly id: string
  readonly name: string
  readonly color: string
}

function pick<T>(items: readonly T[]): T {
  const item = items[Math.floor(Math.random() * items.length)]
  if (item === undefined) throw new Error('Cannot pick from an empty list')
  return item
}

function readStored(): StoredIdentity | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { id, name, color } = parsed as Record<string, unknown>
    return typeof id === 'string' && typeof name === 'string' && typeof color === 'string' ? { id, name, color } : null
  } catch {
    return null
  }
}

function writeStored(identity: StoredIdentity): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(identity))
  } catch {
    // Storage disabled (private mode): identity just won't survive a reload.
  }
}

/**
 * Identity for this browser profile. `?as=<name>` creates a separate, session-only identity so
 * you can open two windows as two different users; `?role=viewer` joins read-only.
 */
export function loadIdentity(search: string): PresenceUser {
  const params = new URLSearchParams(search)
  const role: Role = params.get('role') === 'viewer' ? 'viewer' : 'editor'
  const alias = params.get('as')
  if (alias !== null && alias.trim() !== '') {
    const name = alias.trim().slice(0, 40)
    let hash = 0
    for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
    return { id: `alias-${hash.toString(36)}`, name, color: PALETTE[hash % PALETTE.length] ?? '#2563eb', role }
  }
  let stored = readStored()
  if (stored === null) {
    stored = { id: nanoid(12), name: `${pick(ADJECTIVES)} ${pick(ANIMALS)}`, color: pick(PALETTE) }
    writeStored(stored)
  }
  return { ...stored, role }
}

export function renameIdentity(user: PresenceUser, name: string): PresenceUser {
  const next = { ...user, name: name.trim().slice(0, 40) || user.name }
  if (!user.id.startsWith('alias-')) writeStored({ id: next.id, name: next.name, color: next.color })
  return next
}
