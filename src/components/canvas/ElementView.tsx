import { memo, type ReactNode } from 'react'
import type { CanvasElement, ConnectorEdge, NodeElement, StickyColor } from '../../types/crdt'
import { connectorEndpoints } from './geometry'

export const STICKY_FILL: Readonly<Record<StickyColor, string>> = {
  yellow: '#fef08a',
  pink: '#fbcfe8',
  blue: '#bfdbfe',
  green: '#bbf7d0',
  purple: '#ddd6fe',
}

interface NodeViewProps {
  readonly element: NodeElement
  readonly hideText?: boolean
  readonly linkLabel?: string | null
  readonly onLinkClick?: ((elementId: string) => void) | undefined
}

function ContentText({ element, hidden }: { element: NodeElement; hidden: boolean }) {
  if (hidden) return null
  const fontSize = element.kind === 'text' ? element.fontSize : element.kind === 'sticky' ? 16 : 14
  const color = element.kind === 'text' ? element.color : '#0f172a'
  const align = element.kind === 'text' ? 'items-start justify-start text-left' : 'items-center justify-center text-center'
  return (
    <foreignObject x={element.x} y={element.y} width={element.width} height={element.height} pointerEvents="none">
      <div
        className={`flex h-full w-full overflow-hidden whitespace-pre-wrap break-words p-2 leading-snug ${align}`}
        style={{ fontSize, color }}
      >
        {element.content}
      </div>
    </foreignObject>
  )
}

function LinkBadge({ element, label, onClick }: { element: NodeElement; label: string; onClick?: ((id: string) => void) | undefined }) {
  const width = Math.min(Math.max(element.width, 80), 260)
  return (
    <foreignObject x={element.x} y={element.y + element.height + 6} width={width} height={26}>
      <button
        type="button"
        data-link-badge={element.id}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => onClick?.(element.id)}
        className="flex max-w-full items-center gap-1 truncate rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
        title="Jump to the linked document section"
      >
        <span aria-hidden>↳</span>
        <span className="truncate">{label}</span>
      </button>
    </foreignObject>
  )
}

export const NodeView = memo(function NodeView({ element, hideText = false, linkLabel = null, onLinkClick }: NodeViewProps) {
  let shape: ReactNode
  switch (element.kind) {
    case 'sticky':
      shape = (
        <rect
          x={element.x}
          y={element.y}
          width={element.width}
          height={element.height}
          rx={6}
          fill={STICKY_FILL[element.color]}
          stroke="rgba(15,23,42,0.12)"
          filter="url(#sticky-shadow)"
        />
      )
      break
    case 'shape':
      if (element.shape === 'ellipse') {
        shape = (
          <ellipse
            cx={element.x + element.width / 2}
            cy={element.y + element.height / 2}
            rx={element.width / 2}
            ry={element.height / 2}
            fill={element.fill}
            stroke={element.stroke}
            strokeWidth={2}
          />
        )
      } else if (element.shape === 'diamond') {
        const { x, y, width: w, height: h } = element
        shape = (
          <polygon
            points={`${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`}
            fill={element.fill}
            stroke={element.stroke}
            strokeWidth={2}
          />
        )
      } else {
        shape = <rect x={element.x} y={element.y} width={element.width} height={element.height} rx={8} fill={element.fill} stroke={element.stroke} strokeWidth={2} />
      }
      break
    case 'text':
      shape = <rect x={element.x} y={element.y} width={element.width} height={element.height} fill="transparent" />
      break
  }
  return (
    <g data-element-id={element.id} className="cursor-move">
      {shape}
      <ContentText element={element} hidden={hideText} />
      {linkLabel !== null && <LinkBadge element={element} label={linkLabel} onClick={onLinkClick} />}
    </g>
  )
})

interface ConnectorViewProps {
  readonly connector: ConnectorEdge
  readonly source: NodeElement | undefined
  readonly target: NodeElement | undefined
  readonly selected?: boolean
}

export const ConnectorView = memo(function ConnectorView({ connector, source, target, selected = false }: ConnectorViewProps) {
  if (source === undefined || target === undefined) return null
  const { from, to } = connectorEndpoints(source, target)
  return (
    <g data-element-id={connector.id} className="cursor-pointer">
      {/* Wide transparent stroke for easier hit-testing. */}
      <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="transparent" strokeWidth={14} />
      <line
        x1={from.x}
        y1={from.y}
        x2={to.x}
        y2={to.y}
        stroke={selected ? '#4f46e5' : connector.stroke}
        strokeWidth={selected ? 3 : 2}
        markerEnd="url(#arrow-head)"
      />
      {connector.content.length > 0 && (
        <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2 - 6} textAnchor="middle" fontSize={12} fill="#334155">
          {connector.content}
        </text>
      )}
    </g>
  )
})

/** Shared <defs> for boards and previews. */
export function CanvasDefs() {
  return (
    <defs>
      <marker id="arrow-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
        <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
      </marker>
      <filter id="sticky-shadow" x="-10%" y="-10%" width="130%" height="140%">
        <feDropShadow dx="0" dy="2" stdDeviation="2" floodColor="#0f172a" floodOpacity="0.15" />
      </filter>
    </defs>
  )
}

export function renderElements(
  elements: readonly CanvasElement[],
  byId: Readonly<Record<string, CanvasElement>>,
  options: {
    editingId?: string | null
    selected?: ReadonlySet<string>
    linkLabels?: ReadonlyMap<string, string>
    onLinkClick?: (elementId: string) => void
  } = {},
): ReactNode[] {
  const nodeOf = (id: string): NodeElement | undefined => {
    const el = byId[id]
    return el !== undefined && el.kind !== 'connector' ? el : undefined
  }
  return elements.map((element) =>
    element.kind === 'connector' ? (
      <ConnectorView
        key={element.id}
        connector={element}
        source={nodeOf(element.sourceId)}
        target={nodeOf(element.targetId)}
        selected={options.selected?.has(element.id) ?? false}
      />
    ) : (
      <NodeView
        key={element.id}
        element={element}
        hideText={options.editingId === element.id}
        linkLabel={options.linkLabels?.get(element.id) ?? null}
        onLinkClick={options.onLinkClick}
      />
    ),
  )
}
