/**
 * Typed access to `workspaceMeta` (a `Y.Map<unknown>` at the CRDT level).
 *
 * Fixed keys hold scalars; link records are stored flat under `embed:<id>` instead of in a nested
 * map, so two offline clients that create the first link concurrently cannot overwrite each other's
 * lazily created container.
 */
import { nanoid } from 'nanoid'
import {
  CRDT_SCHEMA_VERSION,
  EMBED_KEY_PREFIX,
  WORKSPACE_MODES,
  type EmbedKey,
  type LinkedEmbed,
  type WorkspaceMetaFields,
  type WorkspaceMetaSnapshot,
  type WorkspaceMode,
} from '../types/crdt'
import type { WorkspaceRoot } from './workspaceSchema'

export const DEFAULT_TITLE = 'Untitled workspace'
export const MAX_TITLE_LENGTH = 200

type MetaGuards = { readonly [K in keyof WorkspaceMetaFields]: (value: unknown) => value is WorkspaceMetaFields[K] }

export const metaGuards: MetaGuards = {
  title: (v): v is string => typeof v === 'string' && v.length <= MAX_TITLE_LENGTH,
  mode: (v): v is WorkspaceMode => WORKSPACE_MODES.some((m) => m === v),
  schemaVersion: (v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0,
}

const metaDefaults: WorkspaceMetaFields = { title: DEFAULT_TITLE, mode: 'split', schemaVersion: 0 }

export function getMetaField<K extends keyof WorkspaceMetaFields>(root: WorkspaceRoot, key: K): WorkspaceMetaFields[K] {
  const value: unknown = root.workspaceMeta.get(key)
  const guard = metaGuards[key] as (value: unknown) => value is WorkspaceMetaFields[K]
  return guard(value) ? value : metaDefaults[key]
}

export function setMetaField<K extends keyof WorkspaceMetaFields>(root: WorkspaceRoot, key: K, value: WorkspaceMetaFields[K]): void {
  const guard = metaGuards[key] as (value: unknown) => value is WorkspaceMetaFields[K]
  if (!guard(value)) throw new Error(`Invalid value for workspaceMeta.${key}`)
  if (root.workspaceMeta.get(key) !== value) root.workspaceMeta.set(key, value)
}

export function isEmbedKey(key: string): key is EmbedKey {
  return key.startsWith(EMBED_KEY_PREFIX)
}

export function parseEmbed(key: string, value: unknown): LinkedEmbed | null {
  if (!isEmbedKey(key) || typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const { id, elementId, blockId, createdAt, createdBy } = record
  if (
    typeof id !== 'string' ||
    `${EMBED_KEY_PREFIX}${id}` !== key ||
    typeof elementId !== 'string' ||
    typeof blockId !== 'string' ||
    typeof createdAt !== 'number' ||
    typeof createdBy !== 'string'
  ) {
    return null
  }
  return { id, elementId, blockId, createdAt, createdBy }
}

export function readEmbeds(root: WorkspaceRoot): LinkedEmbed[] {
  const embeds: LinkedEmbed[] = []
  root.workspaceMeta.forEach((value: unknown, key: string) => {
    const embed = parseEmbed(key, value)
    if (embed !== null) embeds.push(embed)
  })
  return embeds.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
}

export function readMeta(root: WorkspaceRoot): WorkspaceMetaSnapshot {
  return {
    title: getMetaField(root, 'title'),
    mode: getMetaField(root, 'mode'),
    schemaVersion: getMetaField(root, 'schemaVersion'),
    linkedEmbeds: readEmbeds(root),
  }
}

export function addEmbed(root: WorkspaceRoot, elementId: string, blockId: string, actor: string): string {
  const existing = readEmbeds(root).find((e) => e.elementId === elementId && e.blockId === blockId)
  if (existing !== undefined) return existing.id
  const id = nanoid(10)
  const embed: LinkedEmbed = { id, elementId, blockId, createdAt: Date.now(), createdBy: actor }
  root.workspaceMeta.set(`${EMBED_KEY_PREFIX}${id}`, embed)
  return id
}

export function removeEmbed(root: WorkspaceRoot, embedId: string): void {
  root.workspaceMeta.delete(`${EMBED_KEY_PREFIX}${embedId}`)
}

export function removeEmbedsForElements(root: WorkspaceRoot, elementIds: ReadonlySet<string>): void {
  for (const embed of readEmbeds(root)) {
    if (elementIds.has(embed.elementId)) removeEmbed(root, embed.id)
  }
}

export function needsSchemaMigration(root: WorkspaceRoot): boolean {
  return getMetaField(root, 'schemaVersion') < CRDT_SCHEMA_VERSION
}
