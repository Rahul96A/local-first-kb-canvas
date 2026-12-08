/**
 * Infinite collaborative whiteboard rendered with SVG.
 *
 * - Pan: drag with the hand tool, middle mouse, or hold Space; scroll wheel pans, Ctrl/⌘ + wheel zooms.
 * - Create stickies, shapes, text and connectors; drag to move; marquee and Shift-click to
 *   multi-select; bounding-box handles resize single elements and scale whole selections.
 * - Every gesture is ONE optimistic action (drag = many transactions, one undo step), so it can
 *   be undone with Ctrl+Z or rolled back individually if the server rejects it.
 * - Remote pointers, names and selection outlines come from Yjs awareness.
 */
import { nanoid } from 'nanoid'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import {
  bringToFront,
  createConnector,
  createElement,
  deleteElements,
  isNodeElement,
  moveElements,
  sendToBack,
  setElementContent,
  shiftLayer,
  updateElement,
  type CanvasSnapshot,
} from '../crdt/canvasModel'
import { addEmbed, removeEmbed } from '../crdt/metaModel'
import type { ActionHandle } from '../crdt/optimisticRollback'
import { selectCanvas, selectHeadings, selectMeta } from '../crdt/selectors'
import { useYjsSelector } from '../crdt/useYjsSelector'
import { setLocalPresence } from '../session/presence'
import { usePresence } from '../session/useWorkspaceSession'
import { STICKY_COLORS, type AnyNewElement, type CanvasElement, type NodeElement, type StickyColor } from '../types/crdt'
import { CanvasDefs, renderElements, STICKY_FILL } from './canvas/ElementView'
import {
  HANDLE_POSITIONS,
  boundsOf,
  fitViewport,
  handlePoint,
  mapRect,
  normalizeRect,
  rectOf,
  rectsIntersect,
  resizeRect,
  screenToWorld,
  worldToScreen,
  zoomAt,
  type HandlePosition,
  type Point,
  type Rect,
  type Viewport,
} from './canvas/geometry'
import { useWorkspaceUi } from './SessionContext'

type Tool = 'select' | 'hand' | 'sticky' | 'rect' | 'ellipse' | 'diamond' | 'text' | 'connector'

type Gesture =
  | { readonly kind: 'pan'; readonly start: Point; readonly origin: Viewport }
  | { readonly kind: 'drag'; readonly start: Point; readonly origins: ReadonlyMap<string, Point>; readonly action: ActionHandle; moved: boolean }
  | { readonly kind: 'marquee'; readonly start: Point; current: Point; readonly base: ReadonlySet<string> }
  | {
      readonly kind: 'resize'
      readonly start: Point
      readonly handle: HandlePosition
      readonly bounds: Rect
      readonly rects: ReadonlyMap<string, Rect>
      readonly action: ActionHandle
      moved: boolean
    }
  | { readonly kind: 'connect'; readonly sourceId: string; current: Point }

type GestureOverlay = { readonly kind: 'marquee'; readonly rect: Rect } | { readonly kind: 'connect'; readonly from: Point; readonly to: Point } | null

const OBSERVE_CANVAS = { observe: ['canvasNodes'] } as const
const OBSERVE_META = { observe: ['workspaceMeta'] } as const
const OBSERVE_DOC = { observe: ['docBlocks'] } as const

const TOOLS: ReadonlyArray<{ tool: Tool; label: string; icon: string; key: string }> = [
  { tool: 'select', label: 'Select', icon: '↖', key: 'v' },
  { tool: 'hand', label: 'Pan', icon: '✋', key: 'h' },
  { tool: 'sticky', label: 'Sticky note', icon: '🗒', key: 's' },
  { tool: 'rect', label: 'Rectangle', icon: '▭', key: 'r' },
  { tool: 'ellipse', label: 'Ellipse', icon: '◯', key: 'o' },
  { tool: 'diamond', label: 'Diamond', icon: '◇', key: 'd' },
  { tool: 'text', label: 'Text', icon: 'T', key: 't' },
  { tool: 'connector', label: 'Connector (drag from one node to another)', icon: '↗', key: 'c' },
]

const SHAPE_FILLS = ['#dbeafe', '#dcfce7', '#fee2e2', '#fef3c7', '#ede9fe', '#ffffff'] as const
const SHAPE_STROKES: Readonly<Record<(typeof SHAPE_FILLS)[number], string>> = {
  '#dbeafe': '#2563eb',
  '#dcfce7': '#16a34a',
  '#fee2e2': '#dc2626',
  '#fef3c7': '#d97706',
  '#ede9fe': '#7c3aed',
  '#ffffff': '#334155',
}

function newElementFor(tool: Tool, at: Point, id: string): AnyNewElement | null {
  switch (tool) {
    case 'sticky':
      return { id, kind: 'sticky', x: at.x - 100, y: at.y - 80, width: 200, height: 160, color: 'yellow', content: '' }
    case 'rect':
    case 'ellipse':
    case 'diamond':
      return { id, kind: 'shape', shape: tool, x: at.x - 80, y: at.y - 50, width: 160, height: 100, fill: '#dbeafe', stroke: '#2563eb', content: '' }
    case 'text':
      return { id, kind: 'text', x: at.x - 10, y: at.y - 16, width: 240, height: 48, fontSize: 20, color: '#0f172a', content: '' }
    default:
      return null
  }
}

function elementIdAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  return target.closest('[data-element-id]')?.getAttribute('data-element-id') ?? null
}

function handleAt(target: EventTarget | null): HandlePosition | null {
  if (!(target instanceof Element)) return null
  const value = target.closest('[data-handle]')?.getAttribute('data-handle')
  return HANDLE_POSITIONS.find((h) => h === value) ?? null
}

export function CanvasBoard() {
  const { session, revealBlock, elementReveal, notify } = useWorkspaceUi()
  const canEdit = session.canEdit
  const actor = session.currentUser.id
  const canvas = useYjsSelector(session.doc, selectCanvas, OBSERVE_CANVAS) as CanvasSnapshot
  const meta = useYjsSelector(session.doc, selectMeta, OBSERVE_META)
  const headings = useYjsSelector(session.doc, selectHeadings, OBSERVE_DOC)
  const peers = usePresence(session)

  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ width: 800, height: 600 })
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 })
  const [tool, setTool] = useState<Tool>(canEdit ? 'select' : 'hand')
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set())
  const [editingId, setEditingId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<GestureOverlay>(null)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const gestureRef = useRef<Gesture | null>(null)
  const editActionRef = useRef<ActionHandle | null>(null)
  const pointerFrame = useRef<number | null>(null)
  const pendingPointer = useRef<Point | null>(null)
  const fittedRef = useRef(false)

  // Latest values for event handlers without re-binding listeners.
  const canvasRef = useRef(canvas)
  canvasRef.current = canvas
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport

  const liveSelection = useMemo(() => new Set([...selection].filter((id) => canvas.byId[id] !== undefined)), [selection, canvas])
  const selectedNodes = useMemo(
    () => [...liveSelection].map((id) => canvas.byId[id]).filter((e): e is NodeElement => e !== undefined && isNodeElement(e)),
    [liveSelection, canvas],
  )
  const selectionBounds = useMemo(() => boundsOf(selectedNodes.map(rectOf)), [selectedNodes])

  const headingText = useMemo(() => new Map(headings.map((h) => [h.blockId, h.text])), [headings])
  const linkLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const embed of meta.linkedEmbeds) {
      if (!labels.has(embed.elementId)) labels.set(embed.elementId, headingText.get(embed.blockId) ?? 'Missing section')
    }
    return labels
  }, [meta.linkedEmbeds, headingText])
  const linksByElement = useMemo(() => {
    const map = new Map<string, string>()
    for (const embed of meta.linkedEmbeds) if (!map.has(embed.elementId)) map.set(embed.elementId, embed.blockId)
    return map
  }, [meta.linkedEmbeds])

  // ─── Layout & viewport ───────────────────────────────────────────────────

  useLayoutEffect(() => {
    const el = containerRef.current
    if (el === null) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(el)
    const rect = el.getBoundingClientRect()
    setSize({ width: rect.width, height: rect.height })
    return () => observer.disconnect()
  }, [])

  const fitToContent = useCallback(() => {
    const bounds = boundsOf(canvasRef.current.elements.filter(isNodeElement).map(rectOf))
    const el = containerRef.current
    if (el === null) return
    setViewport(fitViewport(bounds, { width: el.clientWidth, height: el.clientHeight }))
  }, [])

  useLayoutEffect(() => {
    if (fittedRef.current || size.width < 10) return
    fittedRef.current = true
    fitToContent()
  }, [size, fitToContent])

  // Wheel must be non-passive to prevent page zoom/scroll.
  useEffect(() => {
    const svg = svgRef.current
    if (svg === null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const rect = svg.getBoundingClientRect()
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      if (event.ctrlKey || event.metaKey) {
        setViewport((v) => zoomAt(v, anchor, Math.exp(-event.deltaY * 0.0025)))
      } else {
        setViewport((v) => ({ ...v, x: v.x - event.deltaX, y: v.y - event.deltaY }))
      }
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  // Requests from elsewhere (e.g. a document embed) to show specific elements.
  useEffect(() => {
    if (elementReveal === null) return
    const ids = elementReveal.target.filter((id) => canvasRef.current.byId[id] !== undefined)
    setSelection(new Set(ids))
    const bounds = boundsOf(ids.map((id) => canvasRef.current.byId[id]).filter((e): e is CanvasElement => e !== undefined).map(rectOf))
    const el = containerRef.current
    if (bounds !== null && el !== null) {
      setViewport((v) => {
        const zoom = Math.max(v.zoom, 0.8)
        return { zoom, x: el.clientWidth / 2 - (bounds.x + bounds.width / 2) * zoom, y: el.clientHeight / 2 - (bounds.y + bounds.height / 2) * zoom }
      })
    }
  }, [elementReveal])

  // Publish selection to peers.
  useEffect(() => {
    setLocalPresence(session.awareness, 'selection', [...liveSelection])
  }, [session, liveSelection])

  useEffect(
    () => () => {
      if (pointerFrame.current !== null) cancelAnimationFrame(pointerFrame.current)
      setLocalPresence(session.awareness, 'pointer', null)
      editActionRef.current?.commit()
    },
    [session],
  )

  // ─── Helpers ─────────────────────────────────────────────────────────────

  const toScreen = (event: { clientX: number; clientY: number }): Point => {
    const rect = svgRef.current?.getBoundingClientRect()
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) }
  }

  const publishPointer = (world: Point | null): void => {
    pendingPointer.current = world
    if (pointerFrame.current !== null) return
    pointerFrame.current = requestAnimationFrame(() => {
      pointerFrame.current = null
      setLocalPresence(session.awareness, 'pointer', pendingPointer.current)
    })
  }

  const stopEditing = useCallback(() => {
    editActionRef.current?.commit()
    editActionRef.current = null
    setEditingId(null)
  }, [])

  const startEditing = useCallback(
    (id: string) => {
      if (!canEdit) return
      const element = canvasRef.current.byId[id]
      if (element === undefined) return
      editActionRef.current?.commit()
      editActionRef.current = session.rollback.begin('edit-content', { label: 'Edit text', entityIds: [id] })
      setSelection(new Set([id]))
      setEditingId(id)
    },
    [canEdit, session],
  )

  /**
   * Starts editing after the current pointer event finishes: the browser's mousedown default action
   * moves focus to the board container, which would immediately blur a textarea mounted now.
   */
  const startEditingSoon = useCallback((id: string) => {
    setTimeout(() => startEditing(id), 0)
  }, [startEditing])

  const deleteSelection = useCallback(() => {
    if (!canEdit || liveSelection.size === 0) return
    const ids = [...liveSelection]
    session.rollback.run('delete-elements', { label: `Delete ${ids.length} element(s)`, entityIds: ids }, (root) => deleteElements(root, ids))
    setSelection(new Set())
  }, [canEdit, liveSelection, session])

  const reorder = useCallback(
    (kind: 'front' | 'back' | 'up' | 'down') => {
      if (!canEdit || liveSelection.size === 0) return
      const ids = [...liveSelection]
      session.rollback.run('reorder', { label: 'Reorder layers', entityIds: ids }, (root) => {
        if (kind === 'front') bringToFront(root, ids, actor)
        else if (kind === 'back') sendToBack(root, ids, actor)
        else for (const id of kind === 'up' ? [...ids].reverse() : ids) shiftLayer(root, id, kind, actor)
      })
    },
    [actor, canEdit, liveSelection, session],
  )

  const patchSelection = useCallback(
    (label: string, patchFor: (element: NodeElement) => Parameters<typeof updateElement>[2] | null) => {
      if (!canEdit) return
      session.rollback.run('update-element', { label, entityIds: selectedNodes.map((n) => n.id) }, (root) => {
        for (const node of selectedNodes) {
          const patch = patchFor(node)
          if (patch !== null) updateElement(root, node.id, patch, actor)
        }
      })
    },
    [actor, canEdit, selectedNodes, session],
  )

  const linkSelectionTo = useCallback(
    (blockId: string) => {
      if (!canEdit || selectedNodes.length === 0) return
      const ids = selectedNodes.map((n) => n.id)
      const { commit } = session.rollback.run('link-block', { label: 'Link to document section', entityIds: [...ids, blockId] }, (root) => {
        for (const id of ids) addEmbed(root, id, blockId, actor)
      })
      if (commit.ok) notify(`Linked ${ids.length} element(s) to “${headingText.get(blockId) ?? 'section'}”`)
    },
    [actor, canEdit, headingText, notify, selectedNodes, session],
  )

  const unlinkSelection = useCallback(() => {
    const ids = new Set(selectedNodes.map((n) => n.id))
    const embeds = meta.linkedEmbeds.filter((e) => ids.has(e.elementId))
    if (!canEdit || embeds.length === 0) return
    session.rollback.run('unlink-block', { label: 'Remove document link', entityIds: [...ids] }, (root) => {
      for (const embed of embeds) removeEmbed(root, embed.id)
    })
  }, [canEdit, meta.linkedEmbeds, selectedNodes, session])

  const onLinkClick = useCallback(
    (elementId: string) => {
      const blockId = linksByElement.get(elementId)
      if (blockId !== undefined) revealBlock(blockId)
    },
    [linksByElement, revealBlock],
  )

  // ─── Pointer handling ────────────────────────────────────────────────────

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>): void => {
    if (event.button === 2) return
    containerRef.current?.focus({ preventScroll: true })
    if (editingId !== null) stopEditing()
    const screen = toScreen(event)
    const world = screenToWorld(screen, viewportRef.current)
    const targetId = elementIdAt(event.target)
    const handle = handleAt(event.target)
    event.currentTarget.setPointerCapture(event.pointerId)

    if (event.button === 1 || tool === 'hand' || spaceHeld || !canEdit) {
      gestureRef.current = { kind: 'pan', start: screen, origin: viewportRef.current }
      return
    }

    if (tool === 'sticky' || tool === 'rect' || tool === 'ellipse' || tool === 'diamond' || tool === 'text') {
      const id = nanoid(12)
      const input = newElementFor(tool, world, id)
      if (input === null) return
      session.rollback.run('create-element', { label: `Add ${tool}`, entityIds: [id] }, (root) => createElement(root, input, actor))
      setTool('select')
      setSelection(new Set([id]))
      if (tool === 'sticky' || tool === 'text') startEditingSoon(id)
      return
    }

    if (tool === 'connector') {
      const source = targetId !== null ? canvasRef.current.byId[targetId] : undefined
      if (source !== undefined && isNodeElement(source)) {
        gestureRef.current = { kind: 'connect', sourceId: source.id, current: world }
        setOverlay({ kind: 'connect', from: { x: source.x + source.width / 2, y: source.y + source.height / 2 }, to: world })
      }
      return
    }

    // Select tool.
    if (handle !== null && selectionBounds !== null) {
      const rects = new Map(selectedNodes.map((n) => [n.id, rectOf(n)] as const))
      const action = session.rollback.begin('resize-element', { label: 'Resize', entityIds: rects.keys() })
      gestureRef.current = { kind: 'resize', start: world, handle, bounds: selectionBounds, rects, action, moved: false }
      return
    }

    if (targetId !== null) {
      let next: Set<string>
      if (event.shiftKey) {
        next = new Set(liveSelection)
        if (next.has(targetId)) next.delete(targetId)
        else next.add(targetId)
        setSelection(next)
        return
      }
      next = liveSelection.has(targetId) ? new Set(liveSelection) : new Set([targetId])
      setSelection(next)
      const origins = new Map<string, Point>()
      for (const id of next) {
        const el = canvasRef.current.byId[id]
        if (el !== undefined && isNodeElement(el)) origins.set(id, { x: el.x, y: el.y })
      }
      if (origins.size > 0) {
        const action = session.rollback.begin('move-elements', { label: `Move ${origins.size} element(s)`, entityIds: origins.keys() })
        gestureRef.current = { kind: 'drag', start: world, origins, action, moved: false }
      }
      return
    }

    const base = event.shiftKey ? new Set(liveSelection) : new Set<string>()
    if (!event.shiftKey) setSelection(base)
    gestureRef.current = { kind: 'marquee', start: world, current: world, base }
    setOverlay({ kind: 'marquee', rect: normalizeRect(world, world) })
  }

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const screen = toScreen(event)
    const world = screenToWorld(screen, viewportRef.current)
    publishPointer(world)
    const gesture = gestureRef.current
    if (gesture === null) return
    switch (gesture.kind) {
      case 'pan':
        setViewport({ ...gesture.origin, x: gesture.origin.x + screen.x - gesture.start.x, y: gesture.origin.y + screen.y - gesture.start.y })
        break
      case 'drag': {
        const dx = world.x - gesture.start.x
        const dy = world.y - gesture.start.y
        if (!gesture.moved && Math.hypot(dx, dy) * viewportRef.current.zoom < 3) return
        gesture.moved = true
        const positions = new Map([...gesture.origins].map(([id, p]) => [id, { x: p.x + dx, y: p.y + dy }] as const))
        gesture.action.apply((root) => moveElements(root, positions, actor))
        break
      }
      case 'resize': {
        gesture.moved = true
        const next = resizeRect(gesture.bounds, gesture.handle, world.x - gesture.start.x, world.y - gesture.start.y)
        gesture.action.apply((root) => {
          for (const [id, rect] of gesture.rects) {
            const r = gesture.rects.size === 1 ? next : mapRect(rect, gesture.bounds, next)
            updateElement(root, id, { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }, actor)
          }
        })
        break
      }
      case 'marquee': {
        gesture.current = world
        const rect = normalizeRect(gesture.start, world)
        setOverlay({ kind: 'marquee', rect })
        const hits = canvasRef.current.elements.filter((e) => isNodeElement(e) && rectsIntersect(rectOf(e), rect)).map((e) => e.id)
        setSelection(new Set([...gesture.base, ...hits]))
        break
      }
      case 'connect': {
        gesture.current = world
        const source = canvasRef.current.byId[gesture.sourceId]
        if (source !== undefined) setOverlay({ kind: 'connect', from: { x: source.x + source.width / 2, y: source.y + source.height / 2 }, to: world })
        break
      }
    }
  }

  const finishGesture = (event: ReactPointerEvent<SVGSVGElement>, cancelled: boolean): void => {
    const gesture = gestureRef.current
    gestureRef.current = null
    setOverlay(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (gesture === null) return
    if (gesture.kind === 'drag' || gesture.kind === 'resize') {
      if (gesture.moved && !cancelled) {
        const result = gesture.action.commit()
        if (!result.ok) notify(`Change reverted: ${result.violations[0]?.message ?? 'invalid'}`, 'warning')
      } else {
        gesture.action.cancel()
      }
    }
    if (gesture.kind === 'connect' && !cancelled) {
      const targetId = elementIdAt(document.elementFromPoint(event.clientX, event.clientY))
      const target = targetId !== null ? canvasRef.current.byId[targetId] : undefined
      if (target !== undefined && isNodeElement(target) && target.id !== gesture.sourceId) {
        const sourceId = gesture.sourceId
        const { result: connectorId } = session.rollback.run(
          'connect',
          { label: 'Connect elements', entityIds: [sourceId, target.id] },
          (root) => createConnector(root, sourceId, target.id, actor),
        )
        setSelection(new Set([connectorId]))
      }
      setTool('select')
    }
  }

  const onDoubleClick = (event: React.MouseEvent<SVGSVGElement>): void => {
    const id = elementIdAt(event.target)
    if (id === null) {
      if (!canEdit) return
      const world = screenToWorld(toScreen(event), viewportRef.current)
      const newId = nanoid(12)
      const input = newElementFor('sticky', world, newId)
      if (input !== null) {
        session.rollback.run('create-element', { label: 'Add sticky', entityIds: [newId] }, (root) => createElement(root, input, actor))
        startEditingSoon(newId)
      }
      return
    }
    const element = canvas.byId[id]
    if (element !== undefined && isNodeElement(element)) startEditingSoon(id)
  }

  // ─── Keyboard ────────────────────────────────────────────────────────────

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (editingId !== null || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
    const mod = event.ctrlKey || event.metaKey
    if (event.key === ' ') {
      setSpaceHeld(true)
      event.preventDefault()
      return
    }
    if (mod && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      if (event.shiftKey) session.rollback.redo()
      else session.rollback.undo()
      return
    }
    if (mod && event.key.toLowerCase() === 'y') {
      event.preventDefault()
      session.rollback.redo()
      return
    }
    if (mod && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      setSelection(new Set(canvas.elements.map((e) => e.id)))
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      deleteSelection()
      return
    }
    if (event.key === 'Escape') {
      setSelection(new Set())
      setTool('select')
      return
    }
    if (event.key === 'Enter' && selectedNodes.length === 1 && selectedNodes[0] !== undefined) {
      event.preventDefault()
      startEditing(selectedNodes[0].id)
      return
    }
    if (event.key === ']') return reorder(event.shiftKey ? 'front' : 'up')
    if (event.key === '[') return reorder(event.shiftKey ? 'back' : 'down')
    const arrows: Record<string, Point> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } }
    const arrow = arrows[event.key]
    if (arrow !== undefined && selectedNodes.length > 0 && canEdit) {
      event.preventDefault()
      const step = event.shiftKey ? 20 : 2
      const positions = new Map(selectedNodes.map((n) => [n.id, { x: n.x + arrow.x * step, y: n.y + arrow.y * step }] as const))
      session.rollback.run('move-elements', { label: 'Nudge', entityIds: positions.keys() }, (root) => moveElements(root, positions, actor))
      return
    }
    if (!mod) {
      const match = TOOLS.find((t) => t.key === event.key.toLowerCase())
      if (match !== undefined && (canEdit || match.tool === 'hand' || match.tool === 'select')) setTool(match.tool)
    }
  }

  // ─── Rendering ───────────────────────────────────────────────────────────

  const editing = editingId !== null ? canvas.byId[editingId] : undefined
  const editingNode = editing !== undefined && isNodeElement(editing) ? editing : null
  const showHandles = canEdit && tool === 'select' && selectionBounds !== null && editingId === null
  const handleSize = 9 / viewport.zoom
  const remoteOnCanvas = peers.filter((p) => p.mode !== 'document')
  const linkedSelected = selectedNodes.some((n) => linksByElement.has(n.id))
  const allSticky = selectedNodes.length > 0 && selectedNodes.every((n) => n.kind === 'sticky')
  const allShapes = selectedNodes.length > 0 && selectedNodes.every((n) => n.kind === 'shape')
  const allText = selectedNodes.length > 0 && selectedNodes.every((n) => n.kind === 'text')
  const cursor = gestureRef.current?.kind === 'pan' ? 'grabbing' : tool === 'hand' || spaceHeld || !canEdit ? 'grab' : tool === 'select' ? 'default' : 'crosshair'

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => e.key === ' ' && setSpaceHeld(false)}
      className="relative h-full w-full overflow-hidden bg-slate-100 outline-none"
      data-testid="canvas-board"
    >
      <svg
        ref={svgRef}
        className="absolute inset-0 h-full w-full touch-none select-none"
        style={{ cursor }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishGesture(e, false)}
        onPointerCancel={(e) => finishGesture(e, true)}
        onPointerLeave={() => publishPointer(null)}
        onDoubleClick={onDoubleClick}
        onContextMenu={(e) => e.preventDefault()}
      >
        <CanvasDefs />
        <defs>
          <pattern
            id="canvas-grid"
            width={24}
            height={24}
            patternUnits="userSpaceOnUse"
            patternTransform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}
          >
            <circle cx={1} cy={1} r={1} fill="#cbd5e1" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#canvas-grid)" />
        <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}>
          {renderElements(canvas.elements, canvas.byId, { editingId, selected: liveSelection, linkLabels, onLinkClick })}

          {/* Remote selections */}
          {remoteOnCanvas.flatMap((peer) =>
            peer.selection.map((id) => {
              const el = canvas.byId[id]
              if (el === undefined || !isNodeElement(el)) return null
              return (
                <rect
                  key={`${peer.clientId}-${id}`}
                  x={el.x - 4}
                  y={el.y - 4}
                  width={el.width + 8}
                  height={el.height + 8}
                  rx={6}
                  fill="none"
                  stroke={peer.user.color}
                  strokeWidth={2 / viewport.zoom}
                  strokeDasharray={`${6 / viewport.zoom} ${4 / viewport.zoom}`}
                  pointerEvents="none"
                />
              )
            }),
          )}

          {/* Local selection */}
          {[...liveSelection].map((id) => {
            const el = canvas.byId[id]
            if (el === undefined || !isNodeElement(el)) return null
            return (
              <rect key={`sel-${id}`} x={el.x - 2} y={el.y - 2} width={el.width + 4} height={el.height + 4} rx={4} fill="none" stroke="#4f46e5" strokeWidth={1.5 / viewport.zoom} pointerEvents="none" />
            )
          })}

          {showHandles && selectionBounds !== null && (
            <g>
              {selectedNodes.length > 1 && (
                <rect
                  x={selectionBounds.x - 6}
                  y={selectionBounds.y - 6}
                  width={selectionBounds.width + 12}
                  height={selectionBounds.height + 12}
                  fill="none"
                  stroke="#6366f1"
                  strokeDasharray={`${4 / viewport.zoom}`}
                  strokeWidth={1 / viewport.zoom}
                  pointerEvents="none"
                />
              )}
              {HANDLE_POSITIONS.map((handle) => {
                const p = handlePoint(selectionBounds, handle)
                return (
                  <rect
                    key={handle}
                    data-handle={handle}
                    x={p.x - handleSize / 2}
                    y={p.y - handleSize / 2}
                    width={handleSize}
                    height={handleSize}
                    fill="#ffffff"
                    stroke="#4f46e5"
                    strokeWidth={1.5 / viewport.zoom}
                    style={{ cursor: `${handle}-resize` }}
                  />
                )
              })}
            </g>
          )}

          {overlay?.kind === 'marquee' && (
            <rect
              x={overlay.rect.x}
              y={overlay.rect.y}
              width={overlay.rect.width}
              height={overlay.rect.height}
              fill="rgba(99,102,241,0.08)"
              stroke="#6366f1"
              strokeWidth={1 / viewport.zoom}
              pointerEvents="none"
            />
          )}
          {overlay?.kind === 'connect' && (
            <line
              x1={overlay.from.x}
              y1={overlay.from.y}
              x2={overlay.to.x}
              y2={overlay.to.y}
              stroke="#4f46e5"
              strokeWidth={2 / viewport.zoom}
              strokeDasharray={`${6 / viewport.zoom}`}
              markerEnd="url(#arrow-head)"
              pointerEvents="none"
            />
          )}
        </g>
      </svg>

      {/* Inline text editor */}
      {editingNode !== null && (
        <textarea
          autoFocus
          className="absolute resize-none overflow-hidden rounded border-2 border-indigo-400 bg-white/70 p-2 leading-snug outline-none"
          style={{
            left: worldToScreen(editingNode, viewport).x,
            top: worldToScreen(editingNode, viewport).y,
            width: editingNode.width * viewport.zoom,
            height: editingNode.height * viewport.zoom,
            fontSize: (editingNode.kind === 'text' ? editingNode.fontSize : editingNode.kind === 'sticky' ? 16 : 14) * viewport.zoom,
            textAlign: editingNode.kind === 'text' ? 'left' : 'center',
            background: editingNode.kind === 'sticky' ? STICKY_FILL[editingNode.color] : undefined,
          }}
          value={editingNode.content}
          placeholder="Type something…"
          onChange={(e) => {
            const value = e.target.value
            const id = editingNode.id
            editActionRef.current?.apply((root) => setElementContent(root, id, value, actor))
          }}
          onBlur={stopEditing}
          onKeyDown={(e) => {
            if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
              e.preventDefault()
              stopEditing()
              containerRef.current?.focus()
            }
          }}
        />
      )}

      {/* Remote pointers (screen space) */}
      {remoteOnCanvas.map((peer) => {
        if (peer.pointer === null) return null
        const p = worldToScreen(peer.pointer, viewport)
        if (p.x < -20 || p.y < -20 || p.x > size.width + 20 || p.y > size.height + 20) return null
        return (
          <div key={peer.clientId} className="pointer-events-none absolute left-0 top-0 transition-transform duration-75" style={{ transform: `translate(${p.x}px, ${p.y}px)` }}>
            <svg width="18" height="18" viewBox="0 0 18 18" className="drop-shadow">
              <path d="M1 1 L16 8 L9 10 L7 17 Z" fill={peer.user.color} stroke="white" strokeWidth="1.5" />
            </svg>
            <span className="ml-3 whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium text-white shadow" style={{ background: peer.user.color }}>
              {peer.user.name}
            </span>
          </div>
        )
      })}

      {/* Toolbar */}
      <div className="absolute left-3 top-3 flex flex-col gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
        {TOOLS.filter((t) => canEdit || t.tool === 'hand' || t.tool === 'select').map((t) => (
          <button
            key={t.tool}
            type="button"
            title={`${t.label} (${t.key.toUpperCase()})`}
            aria-label={t.label}
            aria-pressed={tool === t.tool}
            onClick={() => setTool(t.tool)}
            className={`flex h-9 w-9 items-center justify-center rounded-lg text-base ${tool === t.tool ? 'bg-indigo-600 text-white' : 'text-slate-700 hover:bg-slate-100'}`}
          >
            {t.icon}
          </button>
        ))}
      </div>

      {/* Selection actions */}
      {canEdit && liveSelection.size > 0 && editingId === null && (
        <div className="absolute left-1/2 top-3 flex -translate-x-1/2 flex-wrap items-center gap-1 rounded-xl border border-slate-200 bg-white px-2 py-1 text-sm shadow-sm">
          <span className="px-1 text-xs text-slate-500">{liveSelection.size} selected</span>
          {allSticky &&
            STICKY_COLORS.map((color: StickyColor) => (
              <button
                key={color}
                type="button"
                title={`Colour: ${color}`}
                aria-label={`Colour ${color}`}
                onClick={() => patchSelection('Recolour', (n) => (n.kind === 'sticky' ? { color } : null))}
                className="h-5 w-5 rounded-full border border-slate-300"
                style={{ background: STICKY_FILL[color] }}
              />
            ))}
          {allShapes &&
            SHAPE_FILLS.map((fill) => (
              <button
                key={fill}
                type="button"
                title="Fill colour"
                aria-label={`Fill ${fill}`}
                onClick={() => patchSelection('Recolour', (n) => (n.kind === 'shape' ? { fill, stroke: SHAPE_STROKES[fill] } : null))}
                className="h-5 w-5 rounded border border-slate-300"
                style={{ background: fill }}
              />
            ))}
          {allText && (
            <>
              <button type="button" className="rounded px-2 hover:bg-slate-100" onClick={() => patchSelection('Smaller text', (n) => (n.kind === 'text' ? { fontSize: Math.max(8, n.fontSize - 2) } : null))}>
                A−
              </button>
              <button type="button" className="rounded px-2 hover:bg-slate-100" onClick={() => patchSelection('Larger text', (n) => (n.kind === 'text' ? { fontSize: Math.min(200, n.fontSize + 2) } : null))}>
                A+
              </button>
            </>
          )}
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <button type="button" title="Bring to front (Shift+])" className="rounded px-2 hover:bg-slate-100" onClick={() => reorder('front')}>
            ⤒
          </button>
          <button type="button" title="Bring forward (])" className="rounded px-2 hover:bg-slate-100" onClick={() => reorder('up')}>
            ↑
          </button>
          <button type="button" title="Send backward ([)" className="rounded px-2 hover:bg-slate-100" onClick={() => reorder('down')}>
            ↓
          </button>
          <button type="button" title="Send to back (Shift+[)" className="rounded px-2 hover:bg-slate-100" onClick={() => reorder('back')}>
            ⤓
          </button>
          {selectedNodes.length > 0 && (
            <select
              className="max-w-44 rounded border border-slate-200 bg-white px-1 py-0.5 text-xs"
              value=""
              onChange={(e) => e.target.value !== '' && linkSelectionTo(e.target.value)}
              title="Link the selection to a heading in the document"
            >
              <option value="">{headings.length === 0 ? 'No headings to link' : 'Link to section…'}</option>
              {headings.map((h) => (
                <option key={h.blockId} value={h.blockId}>
                  {'  '.repeat(Math.max(0, h.level - 1))}
                  {h.text}
                </option>
              ))}
            </select>
          )}
          {linkedSelected && (
            <button type="button" className="rounded px-2 text-xs hover:bg-slate-100" onClick={unlinkSelection}>
              Unlink
            </button>
          )}
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <button type="button" title="Delete (Del)" className="rounded px-2 text-rose-600 hover:bg-rose-50" onClick={deleteSelection}>
            Delete
          </button>
        </div>
      )}

      {/* Zoom controls */}
      <div className="absolute bottom-3 right-3 flex items-center gap-1 rounded-xl border border-slate-200 bg-white p-1 text-sm shadow-sm">
        <button type="button" aria-label="Zoom out" className="h-8 w-8 rounded-lg hover:bg-slate-100" onClick={() => setViewport((v) => zoomAt(v, { x: size.width / 2, y: size.height / 2 }, 1 / 1.2))}>
          −
        </button>
        <button type="button" className="w-14 rounded-lg py-1 text-xs tabular-nums hover:bg-slate-100" title="Reset zoom" onClick={() => setViewport((v) => zoomAt(v, { x: size.width / 2, y: size.height / 2 }, 1 / v.zoom))}>
          {Math.round(viewport.zoom * 100)}%
        </button>
        <button type="button" aria-label="Zoom in" className="h-8 w-8 rounded-lg hover:bg-slate-100" onClick={() => setViewport((v) => zoomAt(v, { x: size.width / 2, y: size.height / 2 }, 1.2))}>
          +
        </button>
        <button type="button" className="rounded-lg px-2 py-1 text-xs hover:bg-slate-100" onClick={fitToContent}>
          Fit
        </button>
      </div>

      {canvas.elements.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p className="rounded-lg bg-white/80 px-4 py-2 text-sm text-slate-500 shadow-sm">
            {canEdit ? 'Pick a tool on the left and click anywhere — or double-click to drop a sticky note.' : 'This canvas is empty.'}
          </p>
        </div>
      )}
      {canvas.invalidIds.length > 0 && (
        <div className="absolute bottom-3 left-3 rounded-lg bg-amber-50 px-3 py-1 text-xs text-amber-800 shadow-sm">
          {canvas.invalidIds.length} element(s) hidden: they failed schema validation
        </div>
      )}
    </div>
  )
}
