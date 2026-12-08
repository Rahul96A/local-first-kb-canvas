/**
 * Typed contracts for everything that lives inside the workspace Y.Doc.
 *
 * Two representations exist for every shared entity:
 *  - the *field* representation stored in Yjs (nested Y.Map per canvas element, Y.Text for content)
 *  - the *snapshot* representation handed to React (plain, deeply frozen discriminated unions)
 */
import type * as Y from 'yjs'

/** Bump when the shape of shared data changes; migrations live in `src/crdt/migrations.ts`. */
export const CRDT_SCHEMA_VERSION = 1

// ─── Workspace meta ──────────────────────────────────────────────────────────

export const WORKSPACE_MODES = ['document', 'canvas', 'split'] as const
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number]

export const ROLES = ['editor', 'viewer'] as const
export type Role = (typeof ROLES)[number]

/** A link between a canvas element and a heading block in the document. */
export interface LinkedEmbed {
  readonly id: string
  readonly elementId: string
  readonly blockId: string
  readonly createdAt: number
  readonly createdBy: string
}

/** Values stored at fixed keys of `workspaceMeta`. Embeds are stored flat under `embed:<id>`. */
export interface WorkspaceMetaFields {
  title: string
  mode: WorkspaceMode
  schemaVersion: number
}

export const EMBED_KEY_PREFIX = 'embed:'
export type EmbedKey = `${typeof EMBED_KEY_PREFIX}${string}`

export interface WorkspaceMetaSnapshot {
  readonly title: string
  readonly mode: WorkspaceMode
  readonly schemaVersion: number
  readonly linkedEmbeds: readonly LinkedEmbed[]
}

// ─── Canvas elements (snapshot representation) ───────────────────────────────

export const CANVAS_ELEMENT_KINDS = ['sticky', 'shape', 'connector', 'text'] as const
export type CanvasElementKind = (typeof CANVAS_ELEMENT_KINDS)[number]

export const SHAPE_VARIANTS = ['rect', 'ellipse', 'diamond'] as const
export type ShapeVariant = (typeof SHAPE_VARIANTS)[number]

export const STICKY_COLORS = ['yellow', 'pink', 'blue', 'green', 'purple'] as const
export type StickyColor = (typeof STICKY_COLORS)[number]

interface CanvasElementBase<K extends CanvasElementKind> {
  readonly id: string
  readonly kind: K
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** Fractional index key (see `fractional-indexing`); ties are broken by `id`. */
  readonly zIndex: string
  /** Plain-text projection of the element's collaborative Y.Text. */
  readonly content: string
  readonly updatedAt: number
  readonly updatedBy: string
}

export interface StickyNote extends CanvasElementBase<'sticky'> {
  readonly color: StickyColor
}

export interface ShapeNode extends CanvasElementBase<'shape'> {
  readonly shape: ShapeVariant
  readonly fill: string
  readonly stroke: string
}

export interface TextNode extends CanvasElementBase<'text'> {
  readonly fontSize: number
  readonly color: string
}

export interface ConnectorEdge extends CanvasElementBase<'connector'> {
  readonly sourceId: string
  readonly targetId: string
  readonly stroke: string
}

export type CanvasElement = StickyNote | ShapeNode | TextNode | ConnectorEdge
export type NodeElement = Exclude<CanvasElement, ConnectorEdge>
export type CanvasElementOf<K extends CanvasElementKind> = Extract<CanvasElement, { kind: K }>

// ─── Canvas elements (Yjs field representation) ──────────────────────────────

/** Field shape of an element as stored in its nested Y.Map: `content` is a collaborative Y.Text. */
export type ElementFields<E extends CanvasElement> = {
  -readonly [K in keyof E]: K extends 'content' ? Y.Text : E[K]
}
export type AnyElementFields =
  | ElementFields<StickyNote>
  | ElementFields<ShapeNode>
  | ElementFields<TextNode>
  | ElementFields<ConnectorEdge>

/** Every value that may legally appear inside an element Y.Map. */
export type CanvasFieldValue = string | number | Y.Text
/** One nested map per element so concurrent edits of different properties merge field-by-field. */
export type CanvasElementYMap = Y.Map<CanvasFieldValue>

/** Keys of the element that never change after creation. */
type ImmutableKeys = 'id' | 'kind' | 'content' | 'updatedAt' | 'updatedBy'

/** A property patch for one element kind (content is edited through its Y.Text). */
export type ElementPatch<E extends CanvasElement> = Partial<{
  -readonly [K in Exclude<keyof E, ImmutableKeys>]: E[K]
}>
export type AnyElementPatch =
  | ElementPatch<StickyNote>
  | ElementPatch<ShapeNode>
  | ElementPatch<TextNode>
  | ElementPatch<ConnectorEdge>

/** Input for creating an element: everything except bookkeeping fields. */
export type NewElement<E extends CanvasElement> = Omit<E, 'id' | 'zIndex' | 'updatedAt' | 'updatedBy'> & {
  readonly id?: string
  readonly zIndex?: string
}
export type AnyNewElement =
  | NewElement<StickyNote>
  | NewElement<ShapeNode>
  | NewElement<TextNode>
  | NewElement<ConnectorEdge>

// ─── Awareness / presence ────────────────────────────────────────────────────

export interface PresenceUser {
  readonly id: string
  readonly name: string
  readonly color: string
  readonly role: Role
}

export interface CanvasPointer {
  readonly x: number
  readonly y: number
}

/** Fields this app writes into Yjs awareness. (`cursor` is owned by y-prosemirror.) */
export interface LocalAwarenessFields {
  user: PresenceUser
  pointer: CanvasPointer | null
  selection: readonly string[]
  mode: WorkspaceMode
}

export interface RemotePresence {
  readonly clientId: number
  readonly user: PresenceUser
  readonly pointer: CanvasPointer | null
  readonly selection: readonly string[]
  readonly mode: WorkspaceMode
  /** True when the peer has an active text selection/caret inside the document editor. */
  readonly inDocument: boolean
}

// ─── Validation ──────────────────────────────────────────────────────────────

export const VIOLATION_CODES = [
  'invalid-element',
  'dangling-connector',
  'dangling-embed',
  'invalid-meta',
  'element-limit',
  'permission-denied',
] as const
export type ViolationCode = (typeof VIOLATION_CODES)[number]

export interface Violation {
  readonly code: ViolationCode
  readonly entityIds: readonly string[]
  readonly message: string
}

// ─── Utility types ───────────────────────────────────────────────────────────

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends ReadonlyMap<infer K, infer V>
      ? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
      : T extends ReadonlySet<infer U>
        ? ReadonlySet<DeepReadonly<U>>
        : T extends object
          ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
          : T
