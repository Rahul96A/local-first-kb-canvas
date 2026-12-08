/**
 * `canvasEmbed` block: a live, read-only view of the infinite canvas inside the document.
 * The node itself only stores a caption; the preview re-renders from the shared Y.Doc.
 */
import { mergeAttributes, Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react'
import type { CanvasSnapshot } from '../../crdt/canvasModel'
import { selectCanvas } from '../../crdt/selectors'
import { useYjsSelector } from '../../crdt/useYjsSelector'
import { CanvasPreview } from '../canvas/CanvasPreview'
import { useWorkspaceUi } from '../SessionContext'

const OBSERVE_CANVAS = { observe: ['canvasNodes'] } as const

function CanvasEmbedView({ node, updateAttributes, selected, editor }: ReactNodeViewProps) {
  const { session, setMode, mode } = useWorkspaceUi()
  const canvas = useYjsSelector(session.doc, selectCanvas, OBSERVE_CANVAS) as CanvasSnapshot
  const caption: unknown = node.attrs.caption
  const nodes = canvas.elements.filter((e) => e.kind !== 'connector').length
  return (
    <NodeViewWrapper className={`my-4 rounded-xl border bg-white p-3 shadow-sm ${selected ? 'border-indigo-400 ring-2 ring-indigo-200' : 'border-slate-200'}`} data-drag-handle>
      <div className="mb-2 flex items-center justify-between gap-2" contentEditable={false}>
        <input
          className="min-w-0 flex-1 rounded px-1 text-sm font-semibold text-slate-700 outline-none focus:bg-slate-50"
          value={typeof caption === 'string' ? caption : 'Canvas'}
          readOnly={!editor.isEditable}
          onChange={(e) => updateAttributes({ caption: e.target.value })}
          aria-label="Embed caption"
        />
        <span className="text-xs text-slate-400">{nodes} element(s) · live</span>
        {mode !== 'split' && (
          <button type="button" className="rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100" onClick={() => setMode('split')}>
            Side by side
          </button>
        )}
        <button type="button" className="rounded-md bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-700" onClick={() => setMode('canvas')}>
          Open canvas
        </button>
      </div>
      <div contentEditable={false}>
        <CanvasPreview canvas={canvas} />
      </div>
    </NodeViewWrapper>
  )
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    canvasEmbed: {
      insertCanvasEmbed: () => ReturnType
    }
  }
}

export const CanvasEmbed = Node.create({
  name: 'canvasEmbed',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      caption: {
        default: 'Canvas',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-caption') ?? 'Canvas',
        renderHTML: (attributes: Record<string, unknown>) => ({ 'data-caption': typeof attributes.caption === 'string' ? attributes.caption : 'Canvas' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-canvas-embed]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-canvas-embed': '' })]
  },

  addCommands() {
    return {
      insertCanvasEmbed:
        () =>
        ({ commands }) =>
          commands.insertContent({ type: this.name }),
    }
  },

  addNodeView() {
    return ReactNodeViewRenderer(CanvasEmbedView)
  },
})
