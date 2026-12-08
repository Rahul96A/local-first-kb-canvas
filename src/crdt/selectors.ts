/**
 * Stable (module-level) selectors for `useYjsSelector`. Keeping them outside components means the
 * snapshot store only recomputes after relevant Yjs transactions.
 */
import * as Y from 'yjs'
import { readCanvas, type CanvasSnapshot } from './canvasModel'
import { readMeta } from './metaModel'
import type { WorkspaceRoot } from './workspaceSchema'
import type { WorkspaceMetaSnapshot } from '../types/crdt'

export const selectCanvas = (root: WorkspaceRoot): CanvasSnapshot => readCanvas(root)

export const selectMeta = (root: WorkspaceRoot): WorkspaceMetaSnapshot => readMeta(root)

export interface HeadingInfo {
  readonly blockId: string
  readonly level: number
  readonly text: string
  /** Top-level block index inside `docBlocks`. */
  readonly index: number
}

function plainText(node: Y.XmlElement | Y.XmlText): string {
  if (node instanceof Y.XmlText) {
    const delta = node.toDelta() as Array<{ insert?: unknown }>
    return delta.map((op) => (typeof op.insert === 'string' ? op.insert : '')).join('')
  }
  return node
    .toArray()
    .map((child) => (child instanceof Y.XmlElement || child instanceof Y.XmlText ? plainText(child) : ''))
    .join('')
}

/** Headings with a stable `blockId`, in document order — the anchors canvas elements can link to. */
export const selectHeadings = (root: WorkspaceRoot): HeadingInfo[] => {
  const headings: HeadingInfo[] = []
  root.docBlocks.toArray().forEach((node, index) => {
    if (!(node instanceof Y.XmlElement) || node.nodeName !== 'heading') return
    const blockId: unknown = node.getAttribute('blockId')
    if (typeof blockId !== 'string' || blockId.length === 0) return
    const level: unknown = node.getAttribute('level')
    headings.push({ blockId, level: typeof level === 'number' ? level : Number(level) || 1, text: plainText(node).trim() || 'Untitled heading', index })
  })
  return headings
}
