/**
 * Gives every heading a stable `blockId` attribute (stored in the Y.XmlFragment as an element
 * attribute) so canvas elements can link to document sections across edits and reorderings.
 *
 * Ids are only assigned for *local* transactions; changes arriving from peers already carry ids, and
 * reacting to them would make two clients race to assign ids to the same heading.
 */
import { Extension } from '@tiptap/core'
import { isChangeOrigin } from '@tiptap/extension-collaboration'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { nanoid } from 'nanoid'

export const BlockId = Extension.create({
  name: 'blockId',

  addGlobalAttributes() {
    return [
      {
        types: ['heading'],
        attributes: {
          blockId: {
            default: null,
            parseHTML: (element: HTMLElement) => element.getAttribute('data-block-id'),
            renderHTML: (attributes: Record<string, unknown>) =>
              typeof attributes.blockId === 'string' ? { 'data-block-id': attributes.blockId } : {},
          },
        },
      },
    ]
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockId'),
        appendTransaction: (transactions, _oldState, newState) => {
          if (!transactions.some((tr) => tr.docChanged && !isChangeOrigin(tr))) return null
          const seen = new Set<string>()
          let tr: Transaction | null = null
          newState.doc.forEach((node, offset) => {
            if (node.type.name !== 'heading') return
            const current: unknown = node.attrs.blockId
            if (typeof current === 'string' && current.length > 0 && !seen.has(current)) {
              seen.add(current)
              return
            }
            // Missing, or duplicated by splitting a heading: assign a fresh id.
            const next = nanoid(10)
            seen.add(next)
            tr ??= newState.tr
            tr.setNodeMarkup(offset, undefined, { ...node.attrs, blockId: next })
          })
          return tr
        },
      }),
    ]
  },
})
