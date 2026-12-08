/**
 * Block-based rich-text editor bound to the workspace's `docBlocks` Y.XmlFragment.
 *
 * - Text editing goes through y-prosemirror (character-level CRDT merge, its own undo stack).
 * - Block-level operations (delete / move / send-to-canvas) are optimistic actions on the
 *   Y.XmlFragment itself, so they participate in server reconciliation and rollback.
 * - Remote carets + selections come from Yjs awareness via CollaborationCaret.
 */
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Placeholder } from '@tiptap/extensions'
import { nanoid } from 'nanoid'
import { useCallback, useEffect, useMemo, type ReactNode } from 'react'
import * as Y from 'yjs'
import { createElement, isNodeElement, readCanvas } from '../crdt/canvasModel'
import { addEmbed } from '../crdt/metaModel'
import { selectHeadings, selectMeta } from '../crdt/selectors'
import { useYjsSelector } from '../crdt/useYjsSelector'
import { usePresence } from '../session/useWorkspaceSession'
import { BlockId } from './editor/BlockIdExtension'
import { CanvasEmbed } from './editor/CanvasEmbedExtension'
import { useWorkspaceUi } from './SessionContext'

const OBSERVE_META = { observe: ['workspaceMeta'] } as const
const OBSERVE_DOC = { observe: ['docBlocks'] } as const

interface ToolbarState {
  readonly block: 'paragraph' | 'h1' | 'h2' | 'h3' | 'other'
  readonly bold: boolean
  readonly italic: boolean
  readonly strike: boolean
  readonly code: boolean
  readonly bulletList: boolean
  readonly orderedList: boolean
  readonly blockquote: boolean
  readonly codeBlock: boolean
  readonly blockIndex: number
  readonly blockCount: number
  readonly headingId: string | null
  readonly headingText: string
}

function readToolbarState(editor: Editor): ToolbarState {
  const { $from } = editor.state.selection
  const blockIndex = $from.depth > 0 ? $from.index(0) : -1
  const top = blockIndex >= 0 && blockIndex < editor.state.doc.childCount ? editor.state.doc.child(blockIndex) : null
  const headingAttr: unknown = top?.type.name === 'heading' ? top.attrs.blockId : null
  return {
    block: editor.isActive('heading', { level: 1 })
      ? 'h1'
      : editor.isActive('heading', { level: 2 })
        ? 'h2'
        : editor.isActive('heading', { level: 3 })
          ? 'h3'
          : editor.isActive('paragraph')
            ? 'paragraph'
            : 'other',
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    strike: editor.isActive('strike'),
    code: editor.isActive('code'),
    bulletList: editor.isActive('bulletList'),
    orderedList: editor.isActive('orderedList'),
    blockquote: editor.isActive('blockquote'),
    codeBlock: editor.isActive('codeBlock'),
    blockIndex,
    blockCount: editor.state.doc.childCount,
    headingId: typeof headingAttr === 'string' ? headingAttr : null,
    headingText: top?.type.name === 'heading' ? top.textContent : '',
  }
}

function ToolButton({ active = false, disabled = false, label, onClick, children }: { active?: boolean; disabled?: boolean; label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`h-8 min-w-8 rounded-md px-2 text-sm disabled:opacity-40 ${active ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'}`}
    >
      {children}
    </button>
  )
}

export function DocumentEditor() {
  const { session, blockReveal, revealElements, notify } = useWorkspaceUi()
  const canEdit = session.canEdit
  const user = session.currentUser
  const meta = useYjsSelector(session.doc, selectMeta, OBSERVE_META)
  const headings = useYjsSelector(session.doc, selectHeadings, OBSERVE_DOC)
  const peers = usePresence(session)

  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ fragment: session.doc.root.docBlocks }),
        CollaborationCaret.configure({
          provider: { awareness: session.awareness },
          user: { id: user.id, name: user.name, color: user.color, role: user.role },
        }),
        Placeholder.configure({
          placeholder: canEdit ? 'Start writing… use the toolbar for headings, lists and live canvas embeds.' : 'This document is empty.',
        }),
        BlockId,
        CanvasEmbed,
      ],
      editable: canEdit,
      editorProps: {
        attributes: {
          class: 'doc-editor min-h-[60vh] outline-none',
          'aria-label': 'Document',
        },
      },
    },
    [session],
  )

  const toolbar = useEditorState({ editor, selector: ({ editor: e }) => (e === null ? null : readToolbarState(e)) })

  // Scroll to a heading when asked (e.g. from a canvas link badge).
  useEffect(() => {
    if (editor === null || blockReveal === null) return
    const target = editor.view.dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockReveal.target)}"]`)
    if (target === null) {
      notify('That document section no longer exists.', 'warning')
      return
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.add('block-flash')
    const timer = setTimeout(() => target.classList.remove('block-flash'), 1600)
    let pos: number | null = null
    editor.state.doc.forEach((node, offset) => {
      if (node.attrs.blockId === blockReveal.target) pos = offset + 1
    })
    if (pos !== null) editor.commands.setTextSelection(pos)
    return () => clearTimeout(timer)
  }, [blockReveal, editor, notify])

  const linkedCount = useMemo(() => {
    const counts = new Map<string, string[]>()
    for (const embed of meta.linkedEmbeds) counts.set(embed.blockId, [...(counts.get(embed.blockId) ?? []), embed.elementId])
    return counts
  }, [meta.linkedEmbeds])

  /** Runs a block-level change on the Y.XmlFragment after checking it mirrors the editor's top level. */
  const runBlockAction = useCallback(
    (type: 'delete-block' | 'move-block', label: string, fn: (fragment: Y.XmlFragment, index: number) => void) => {
      if (editor === null || toolbar === null || !canEdit) return
      const index = toolbar.blockIndex
      if (index < 0 || session.doc.root.docBlocks.length !== editor.state.doc.childCount) {
        notify('The document is still syncing; try again in a moment.', 'warning')
        return
      }
      session.rollback.run(type, { label, entityIds: toolbar.headingId !== null ? [toolbar.headingId] : [] }, (root) => fn(root.docBlocks, index))
    },
    [canEdit, editor, notify, session, toolbar],
  )

  const moveBlock = (direction: -1 | 1): void =>
    runBlockAction('move-block', direction < 0 ? 'Move block up' : 'Move block down', (fragment, index) => {
      const target = index + direction
      const node = fragment.get(index)
      if (target < 0 || target >= fragment.length || !(node instanceof Y.XmlElement || node instanceof Y.XmlText)) return
      const copy = node.clone()
      fragment.delete(index, 1)
      fragment.insert(target, [copy])
    })

  const deleteBlock = (): void => runBlockAction('delete-block', 'Delete block', (fragment, index) => fragment.delete(index, 1))

  /** Creates a sticky note on the canvas linked to the current heading. */
  const sendHeadingToCanvas = (): void => {
    if (toolbar === null || toolbar.headingId === null || !canEdit) return
    const blockId = toolbar.headingId
    const id = nanoid(12)
    const nodes = readCanvas(session.doc.root).elements.filter(isNodeElement)
    const right = nodes.reduce((max, n) => Math.max(max, n.x + n.width), 0)
    const top = nodes.length === 0 ? 0 : Math.min(...nodes.map((n) => n.y))
    const { commit } = session.rollback.run('link-block', { label: 'Send section to canvas', entityIds: [id, blockId] }, (root) => {
      createElement(root, { id, kind: 'sticky', x: right + 60, y: top, width: 220, height: 140, color: 'blue', content: toolbar.headingText || 'Section' }, user.id)
      addEmbed(root, id, blockId, user.id)
    })
    if (commit.ok) {
      notify('Created a linked sticky note on the canvas.')
      revealElements([id])
    }
  }

  const docPeers = peers.filter((p) => p.inDocument)
  const currentLinks = toolbar?.headingId != null ? (linkedCount.get(toolbar.headingId) ?? []) : []

  return (
    <div className="flex h-full flex-col bg-white">
      {canEdit && editor !== null && toolbar !== null && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-slate-200 bg-white/95 px-3 py-1.5 backdrop-blur">
          <select
            className="mr-1 h-8 rounded-md border border-slate-200 bg-white px-1 text-sm"
            value={toolbar.block}
            aria-label="Block type"
            onChange={(e) => {
              const chain = editor.chain().focus()
              const value = e.target.value
              if (value === 'paragraph') chain.setParagraph().run()
              else if (value === 'h1') chain.setHeading({ level: 1 }).run()
              else if (value === 'h2') chain.setHeading({ level: 2 }).run()
              else if (value === 'h3') chain.setHeading({ level: 3 }).run()
            }}
          >
            <option value="paragraph">Paragraph</option>
            <option value="h1">Heading 1</option>
            <option value="h2">Heading 2</option>
            <option value="h3">Heading 3</option>
            {toolbar.block === 'other' && <option value="other">Other</option>}
          </select>
          <ToolButton label="Bold" active={toolbar.bold} onClick={() => editor.chain().focus().toggleBold().run()}>
            <b>B</b>
          </ToolButton>
          <ToolButton label="Italic" active={toolbar.italic} onClick={() => editor.chain().focus().toggleItalic().run()}>
            <i>I</i>
          </ToolButton>
          <ToolButton label="Strikethrough" active={toolbar.strike} onClick={() => editor.chain().focus().toggleStrike().run()}>
            <s>S</s>
          </ToolButton>
          <ToolButton label="Inline code" active={toolbar.code} onClick={() => editor.chain().focus().toggleCode().run()}>
            {'</>'}
          </ToolButton>
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <ToolButton label="Bullet list" active={toolbar.bulletList} onClick={() => editor.chain().focus().toggleBulletList().run()}>
            •
          </ToolButton>
          <ToolButton label="Numbered list" active={toolbar.orderedList} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            1.
          </ToolButton>
          <ToolButton label="Quote" active={toolbar.blockquote} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
            ❝
          </ToolButton>
          <ToolButton label="Code block" active={toolbar.codeBlock} onClick={() => editor.chain().focus().toggleCodeBlock().run()}>
            {'{ }'}
          </ToolButton>
          <ToolButton label="Divider" onClick={() => editor.chain().focus().setHorizontalRule().run()}>
            ―
          </ToolButton>
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <ToolButton label="Embed the live canvas" onClick={() => editor.chain().focus().insertCanvasEmbed().run()}>
            ⧉ Canvas
          </ToolButton>
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <ToolButton label="Move block up" disabled={toolbar.blockIndex <= 0} onClick={() => moveBlock(-1)}>
            ↑
          </ToolButton>
          <ToolButton label="Move block down" disabled={toolbar.blockIndex < 0 || toolbar.blockIndex >= toolbar.blockCount - 1} onClick={() => moveBlock(1)}>
            ↓
          </ToolButton>
          <ToolButton label="Delete block" disabled={toolbar.blockIndex < 0} onClick={deleteBlock}>
            🗑
          </ToolButton>
          {toolbar.headingId !== null && (
            <>
              <span className="mx-1 h-5 w-px bg-slate-200" />
              <ToolButton label="Create a linked sticky note on the canvas" onClick={sendHeadingToCanvas}>
                → Canvas
              </ToolButton>
              {currentLinks.length > 0 && (
                <ToolButton label="Show linked canvas elements" onClick={() => revealElements(currentLinks)}>
                  {currentLinks.length} linked
                </ToolButton>
              )}
            </>
          )}
          <div className="ml-auto flex items-center gap-1 pl-2">
            {docPeers.map((peer) => (
              <span key={peer.clientId} className="rounded-full px-2 py-0.5 text-xs font-medium text-white" style={{ background: peer.user.color }} title={`${peer.user.name} is editing the document`}>
                {peer.user.name}
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-8 py-10">
          {headings.length > 0 && (
            <nav className="mb-6 flex flex-wrap gap-2 text-xs" aria-label="Sections">
              {headings.map((h) => (
                <button
                  key={h.blockId}
                  type="button"
                  className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600 hover:bg-slate-200"
                  onClick={() => document.querySelector(`[data-block-id="${CSS.escape(h.blockId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  {h.text}
                  {(linkedCount.get(h.blockId)?.length ?? 0) > 0 && <span className="ml-1 text-indigo-600">⧉{linkedCount.get(h.blockId)?.length}</span>}
                </button>
              ))}
            </nav>
          )}
          <EditorContent editor={editor} />
        </div>
      </div>
    </div>
  )
}
