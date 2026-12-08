import type { CanvasElement, NodeElement } from '../../types/crdt'

export interface Point {
  readonly x: number
  readonly y: number
}

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface Viewport {
  /** Screen-space translation of the world origin. */
  readonly x: number
  readonly y: number
  readonly zoom: number
}

export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 4

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
}

export function screenToWorld(point: Point, viewport: Viewport): Point {
  return { x: (point.x - viewport.x) / viewport.zoom, y: (point.y - viewport.y) / viewport.zoom }
}

export function worldToScreen(point: Point, viewport: Viewport): Point {
  return { x: point.x * viewport.zoom + viewport.x, y: point.y * viewport.zoom + viewport.y }
}

/** Zooms by `factor` keeping the world point under `anchor` (screen space) fixed. */
export function zoomAt(viewport: Viewport, anchor: Point, factor: number): Viewport {
  const zoom = clampZoom(viewport.zoom * factor)
  const world = screenToWorld(anchor, viewport)
  return { zoom, x: anchor.x - world.x * zoom, y: anchor.y - world.y * zoom }
}

export function rectOf(element: Pick<CanvasElement, 'x' | 'y' | 'width' | 'height'>): Rect {
  return { x: element.x, y: element.y, width: element.width, height: element.height }
}

export function normalizeRect(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.width)
    maxY = Math.max(maxY, r.y + r.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

export function centerOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

/** Point where the ray from the rect centre towards `toward` leaves the rect (plus a small gap). */
export function exitPoint(rect: Rect, toward: Point, gap = 4): Point {
  const c = centerOf(rect)
  const dx = toward.x - c.x
  const dy = toward.y - c.y
  if (dx === 0 && dy === 0) return c
  const hw = rect.width / 2 + gap
  const hh = rect.height / 2 + gap
  const scale = 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh)
  return { x: c.x + dx * scale, y: c.y + dy * scale }
}

export function connectorEndpoints(source: NodeElement, target: NodeElement): { from: Point; to: Point } {
  const a = rectOf(source)
  const b = rectOf(target)
  return { from: exitPoint(a, centerOf(b)), to: exitPoint(b, centerOf(a)) }
}

export type HandlePosition = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
export const HANDLE_POSITIONS: readonly HandlePosition[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

export function handlePoint(rect: Rect, handle: HandlePosition): Point {
  const xs = { w: rect.x, c: rect.x + rect.width / 2, e: rect.x + rect.width }
  const ys = { n: rect.y, c: rect.y + rect.height / 2, s: rect.y + rect.height }
  const x = handle.includes('w') ? xs.w : handle.includes('e') ? xs.e : xs.c
  const y = handle.includes('n') ? ys.n : handle.includes('s') ? ys.s : ys.c
  return { x, y }
}

/** New bounding box after dragging `handle` by (dx, dy); never smaller than `min`. */
export function resizeRect(rect: Rect, handle: HandlePosition, dx: number, dy: number, min = 16): Rect {
  let { x, y, width, height } = rect
  if (handle.includes('e')) width = Math.max(min, rect.width + dx)
  if (handle.includes('s')) height = Math.max(min, rect.height + dy)
  if (handle.includes('w')) {
    width = Math.max(min, rect.width - dx)
    x = rect.x + rect.width - width
  }
  if (handle.includes('n')) {
    height = Math.max(min, rect.height - dy)
    y = rect.y + rect.height - height
  }
  return { x, y, width, height }
}

/** Maps a rect from one bounding box to another (used for group scaling). */
export function mapRect(r: Rect, from: Rect, to: Rect): Rect {
  const sx = from.width === 0 ? 1 : to.width / from.width
  const sy = from.height === 0 ? 1 : to.height / from.height
  return {
    x: to.x + (r.x - from.x) * sx,
    y: to.y + (r.y - from.y) * sy,
    width: Math.max(8, r.width * sx),
    height: Math.max(8, r.height * sy),
  }
}

export function fitViewport(bounds: Rect | null, screen: { width: number; height: number }, padding = 48): Viewport {
  if (bounds === null || bounds.width === 0 || bounds.height === 0) return { x: screen.width / 2, y: screen.height / 2, zoom: 1 }
  const zoom = clampZoom(
    Math.min((screen.width - padding * 2) / bounds.width, (screen.height - padding * 2) / bounds.height, 1.5),
  )
  return {
    zoom,
    x: (screen.width - bounds.width * zoom) / 2 - bounds.x * zoom,
    y: (screen.height - bounds.height * zoom) / 2 - bounds.y * zoom,
  }
}
