/**
 * Canvas element model: runtime parsing (Y → immutable snapshot) and typed mutations.
 *
 * Every mutation function expects to run inside a transaction owned by the caller (usually an
 * optimistic action from `optimisticRollback.ts`), so a user gesture lands as one atomic update.
 */
import * as Y from 'yjs'
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { nanoid } from 'nanoid'
import {
  SHAPE_VARIANTS,
  STICKY_COLORS,
  type AnyElementPatch,
  type AnyNewElement,
  type CanvasElement,
  type CanvasElementYMap,
  type CanvasFieldValue,
  type NodeElement,
} from '../types/crdt'
import type { WorkspaceRoot } from './workspaceSchema'
import { removeEmbedsForElements } from './metaModel'
import { applyTextDiff } from './text'

export const CANVAS_LIMITS = {
  maxElements: 5000,
  maxCoordinate: 10_000_000,
  minSize: 1,
  maxSize: 100_000,
  maxContentLength: 20_000,
  maxZIndexLength: 64,
  minFontSize: 6,
  maxFontSize: 400,
} as const

const COLOR_PATTERN = /^(#[0-9a-fA-F]{3,8}|transparent)$/
const ZINDEX_PATTERN = /^[A-Za-z][0-9A-Za-z]*$/
const IMMUTABLE_FIELDS = new Set(['id', 'kind', 'content', 'updatedAt', 'updatedBy'])

// ─── Parsing ─────────────────────────────────────────────────────────────────

export type ParseResult = { readonly ok: true; readonly element: CanvasElement } | { readonly ok: false; readonly reason: string }

class FieldReader {
  readonly problems: string[] = []
  constructor(private readonly map: Y.Map<unknown>) {}

  number(key: string, min: number = -CANVAS_LIMITS.maxCoordinate, max: number = CANVAS_LIMITS.maxCoordinate): number {
    const value = this.map.get(key)
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.problems.push(`${key} must be a finite number`)
      return 0
    }
    if (value < min || value > max) this.problems.push(`${key} must be within [${min}, ${max}]`)
    return value
  }

  string(key: string, maxLength = 256): string {
    const value = this.map.get(key)
    if (typeof value !== 'string') {
      this.problems.push(`${key} must be a string`)
      return ''
    }
    if (value.length > maxLength) this.problems.push(`${key} exceeds ${maxLength} characters`)
    return value
  }

  color(key: string): string {
    const value = this.string(key, 16)
    if (!COLOR_PATTERN.test(value)) this.problems.push(`${key} must be a hex color`)
    return value
  }

  oneOf<T extends string>(key: string, options: readonly T[]): T {
    const value = this.map.get(key)
    const match = options.find((option) => option === value)
    if (match === undefined) {
      this.problems.push(`${key} must be one of ${options.join(', ')}`)
      return options[0] as T
    }
    return match
  }

  text(key: string): string {
    const value = this.map.get(key)
    if (!(value instanceof Y.Text)) {
      this.problems.push(`${key} must be a Y.Text`)
      return ''
    }
    const text = value.toString()
    if (text.length > CANVAS_LIMITS.maxContentLength) this.problems.push(`${key} exceeds ${CANVAS_LIMITS.maxContentLength} characters`)
    return text
  }
}

/** Parses one `canvasNodes` entry with full runtime validation. Never throws. */
export function parseElement(key: string, value: unknown): ParseResult {
  if (!(value instanceof Y.Map)) return { ok: false, reason: 'element is not a Y.Map' }
  const r = new FieldReader(value as Y.Map<unknown>)
  const id = r.string('id', 64)
  if (id !== key) r.problems.push('id does not match its key')
  const kind = r.oneOf('kind', ['sticky', 'shape', 'connector', 'text'] as const)
  const base = {
    id,
    x: r.number('x'),
    y: r.number('y'),
    width: r.number('width', CANVAS_LIMITS.minSize, CANVAS_LIMITS.maxSize),
    height: r.number('height', CANVAS_LIMITS.minSize, CANVAS_LIMITS.maxSize),
    zIndex: r.string('zIndex', CANVAS_LIMITS.maxZIndexLength),
    content: r.text('content'),
    updatedAt: r.number('updatedAt', 0, Number.MAX_SAFE_INTEGER),
    updatedBy: r.string('updatedBy', 128),
  }
  if (!ZINDEX_PATTERN.test(base.zIndex)) r.problems.push('zIndex is not a fractional index key')

  let element: CanvasElement
  switch (kind) {
    case 'sticky':
      element = { ...base, kind, color: r.oneOf('color', STICKY_COLORS) }
      break
    case 'shape':
      element = { ...base, kind, shape: r.oneOf('shape', SHAPE_VARIANTS), fill: r.color('fill'), stroke: r.color('stroke') }
      break
    case 'text':
      element = {
        ...base,
        kind,
        fontSize: r.number('fontSize', CANVAS_LIMITS.minFontSize, CANVAS_LIMITS.maxFontSize),
        color: r.color('color'),
      }
      break
    case 'connector':
      element = { ...base, kind, sourceId: r.string('sourceId', 64), targetId: r.string('targetId', 64), stroke: r.color('stroke') }
      break
  }
  if (r.problems.length > 0) return { ok: false, reason: r.problems.join('; ') }
  return { ok: true, element }
}

/** Deterministic total order: fractional key first, element id as tie-breaker for concurrent equal keys. */
export function compareZOrder(a: Pick<CanvasElement, 'zIndex' | 'id'>, b: Pick<CanvasElement, 'zIndex' | 'id'>): number {
  if (a.zIndex !== b.zIndex) return a.zIndex < b.zIndex ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

export interface CanvasSnapshot {
  /** Valid elements in paint order (back to front). */
  readonly elements: readonly CanvasElement[]
  readonly byId: Readonly<Record<string, CanvasElement>>
  /** Ids of entries that failed validation and are therefore not rendered. */
  readonly invalidIds: readonly string[]
}

export function readCanvas(root: WorkspaceRoot): CanvasSnapshot {
  const elements: CanvasElement[] = []
  const invalidIds: string[] = []
  root.canvasNodes.forEach((value: unknown, key: string) => {
    const parsed = parseElement(key, value)
    if (parsed.ok) elements.push(parsed.element)
    else invalidIds.push(key)
  })
  elements.sort(compareZOrder)
  const byId: Record<string, CanvasElement> = {}
  for (const element of elements) byId[element.id] = element
  return { elements, byId, invalidIds }
}

export function isNodeElement(element: CanvasElement): element is NodeElement {
  return element.kind !== 'connector'
}

// ─── Mutations ───────────────────────────────────────────────────────────────

function getElementMap(root: WorkspaceRoot, id: string): CanvasElementYMap | null {
  const value: unknown = root.canvasNodes.get(id)
  return value instanceof Y.Map ? (value as CanvasElementYMap) : null
}

function zIndexKeys(root: WorkspaceRoot): string[] {
  const keys: string[] = []
  root.canvasNodes.forEach((value: unknown) => {
    if (value instanceof Y.Map) {
      const z: unknown = value.get('zIndex')
      if (typeof z === 'string' && ZINDEX_PATTERN.test(z)) keys.push(z)
    }
  })
  return keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function nextTopZIndex(root: WorkspaceRoot): string {
  const keys = zIndexKeys(root)
  return generateKeyBetween(keys[keys.length - 1] ?? null, null)
}

export function createElement(root: WorkspaceRoot, input: AnyNewElement, actor: string): string {
  const id = input.id ?? nanoid(12)
  const zIndex = input.zIndex ?? nextTopZIndex(root)
  const { content, ...props } = input
  const entries: Array<[string, CanvasFieldValue]> = []
  for (const [key, value] of Object.entries(props)) {
    if (key === 'id' || key === 'zIndex') continue
    if (typeof value === 'string' || typeof value === 'number') entries.push([key, value])
  }
  entries.push(['id', id], ['zIndex', zIndex], ['content', new Y.Text(content)], ['updatedAt', Date.now()], ['updatedBy', actor])
  root.canvasNodes.set(id, new Y.Map<CanvasFieldValue>(entries))
  return id
}

export function createConnector(root: WorkspaceRoot, sourceId: string, targetId: string, actor: string): string {
  const source = parseElement(sourceId, root.canvasNodes.get(sourceId))
  const target = parseElement(targetId, root.canvasNodes.get(targetId))
  if (!source.ok || !target.ok) throw new Error('Connector endpoints must exist')
  const a = source.element
  const b = target.element
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return createElement(
    root,
    {
      kind: 'connector',
      sourceId,
      targetId,
      stroke: '#475569',
      content: '',
      x,
      y,
      width: Math.max(CANVAS_LIMITS.minSize, Math.max(a.x + a.width, b.x + b.width) - x),
      height: Math.max(CANVAS_LIMITS.minSize, Math.max(a.y + a.height, b.y + b.height) - y),
    },
    actor,
  )
}

/** Field-level patch: only touched keys are written, so concurrent edits of other fields survive. */
export function updateElement(root: WorkspaceRoot, id: string, patch: AnyElementPatch, actor: string): boolean {
  const map = getElementMap(root, id)
  if (map === null) return false
  let changed = false
  for (const [key, value] of Object.entries(patch)) {
    if (IMMUTABLE_FIELDS.has(key)) continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    if (map.get(key) === value) continue
    map.set(key, value)
    changed = true
  }
  if (changed) {
    map.set('updatedAt', Date.now())
    map.set('updatedBy', actor)
  }
  return changed
}

export function moveElements(root: WorkspaceRoot, positions: ReadonlyMap<string, { x: number; y: number }>, actor: string): void {
  for (const [id, pos] of positions) {
    updateElement(root, id, { x: Math.round(pos.x * 100) / 100, y: Math.round(pos.y * 100) / 100 }, actor)
  }
}

export function setElementContent(root: WorkspaceRoot, id: string, next: string, actor: string): boolean {
  const map = getElementMap(root, id)
  const text: unknown = map?.get('content')
  if (map == null || !(text instanceof Y.Text)) return false
  if (text.toString() === next) return false
  applyTextDiff(text, next.slice(0, CANVAS_LIMITS.maxContentLength))
  map.set('updatedAt', Date.now())
  map.set('updatedBy', actor)
  return true
}

/** Deletes elements plus every connector and embed that would dangle. Returns all removed ids. */
export function deleteElements(root: WorkspaceRoot, ids: readonly string[]): string[] {
  const doomed = new Set(ids.filter((id) => root.canvasNodes.has(id)))
  root.canvasNodes.forEach((value: unknown, key: string) => {
    if (!(value instanceof Y.Map) || value.get('kind') !== 'connector') return
    const source: unknown = value.get('sourceId')
    const target: unknown = value.get('targetId')
    if ((typeof source === 'string' && doomed.has(source)) || (typeof target === 'string' && doomed.has(target))) doomed.add(key)
  })
  for (const id of doomed) root.canvasNodes.delete(id)
  removeEmbedsForElements(root, doomed)
  return [...doomed]
}

export function bringToFront(root: WorkspaceRoot, ids: readonly string[], actor: string): void {
  const { elements } = readCanvas(root)
  const selected = elements.filter((e) => ids.includes(e.id))
  const rest = elements.filter((e) => !ids.includes(e.id))
  const top = rest[rest.length - 1]?.zIndex ?? null
  const keys = generateNKeysBetween(top, null, selected.length)
  selected.forEach((element, i) => updateElement(root, element.id, { zIndex: keys[i] ?? nextTopZIndex(root) }, actor))
}

export function sendToBack(root: WorkspaceRoot, ids: readonly string[], actor: string): void {
  const { elements } = readCanvas(root)
  const selected = elements.filter((e) => ids.includes(e.id))
  const rest = elements.filter((e) => !ids.includes(e.id))
  const bottom = rest[0]?.zIndex ?? null
  const keys = generateNKeysBetween(null, bottom, selected.length)
  selected.forEach((element, i) => {
    const key = keys[i]
    if (key !== undefined) updateElement(root, element.id, { zIndex: key }, actor)
  })
}

/** Moves one element a single layer up or down by taking a key between its new neighbours. */
export function shiftLayer(root: WorkspaceRoot, id: string, direction: 'up' | 'down', actor: string): void {
  const { elements } = readCanvas(root)
  const index = elements.findIndex((e) => e.id === id)
  if (index < 0) return
  let lower: CanvasElement | undefined
  let upper: CanvasElement | undefined
  if (direction === 'up') {
    lower = elements[index + 1]
    upper = elements[index + 2]
    if (lower === undefined) return
  } else {
    upper = elements[index - 1]
    lower = elements[index - 2]
    if (upper === undefined) return
  }
  const lowKey = lower?.zIndex ?? null
  const highKey = upper?.zIndex ?? null
  // Equal keys (concurrent reorders) are separated by the id tie-break; widen the range if needed.
  let key: string
  if (lowKey !== null && lowKey === highKey) {
    key = direction === 'up' ? generateKeyBetween(lowKey, null) : generateKeyBetween(null, lowKey)
  } else {
    key = generateKeyBetween(lowKey, highKey)
  }
  updateElement(root, id, { zIndex: key }, actor)
}

/** Ids of connectors attached to any of the given nodes. */
export function attachedConnectorIds(snapshot: CanvasSnapshot, nodeIds: ReadonlySet<string>): string[] {
  return snapshot.elements
    .filter((e) => e.kind === 'connector' && (nodeIds.has(e.sourceId) || nodeIds.has(e.targetId)))
    .map((e) => e.id)
}
