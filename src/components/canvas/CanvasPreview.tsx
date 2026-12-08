import { memo, useMemo } from 'react'
import { isNodeElement, type CanvasSnapshot } from '../../crdt/canvasModel'
import { CanvasDefs, renderElements } from './ElementView'
import { boundsOf, rectOf } from './geometry'

/** Read-only, auto-fitted rendering of the live canvas (used for embeds inside the document). */
export const CanvasPreview = memo(function CanvasPreview({ canvas, height = 260 }: { canvas: CanvasSnapshot; height?: number }) {
  const bounds = useMemo(() => boundsOf(canvas.elements.filter(isNodeElement).map(rectOf)), [canvas])
  if (bounds === null) {
    return (
      <div className="flex items-center justify-center rounded-lg bg-slate-50 text-sm text-slate-400" style={{ height }}>
        The canvas is empty
      </div>
    )
  }
  const pad = 40
  const viewBox = `${bounds.x - pad} ${bounds.y - pad} ${bounds.width + pad * 2} ${bounds.height + pad * 2 + 30}`
  return (
    <svg viewBox={viewBox} className="pointer-events-none w-full rounded-lg bg-slate-50" style={{ height }} preserveAspectRatio="xMidYMid meet" aria-label="Canvas preview">
      <CanvasDefs />
      {renderElements(canvas.elements, canvas.byId)}
    </svg>
  )
})
