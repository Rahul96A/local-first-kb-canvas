import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { setMetaField } from '../crdt/metaModel'
import type { ActionHandle, RollbackEvent } from '../crdt/optimisticRollback'
import { selectMeta } from '../crdt/selectors'
import { useYjsSelector } from '../crdt/useYjsSelector'
import { setLocalPresence } from '../session/presence'
import { usePresence, useRollbackState, useSyncStatus } from '../session/useWorkspaceSession'
import type { WorkspaceSession } from '../session/WorkspaceSession'
import type { WorkspaceMode } from '../types/crdt'
import { CanvasBoard } from './CanvasBoard'
import { DocumentEditor } from './DocumentEditor'
import { ModeSwitcher, modeForShortcut } from './ModeSwitcher'
import { PresenceBar } from './PresenceBar'
import { WorkspaceUiContext, type RevealRequest, type ToastTone, type WorkspaceUiContextValue } from './SessionContext'
import { SyncIndicator } from './SyncIndicator'
import { ToastStack, useToasts } from './Toasts'

const OBSERVE_META = { observe: ['workspaceMeta'] } as const

function describeRollback(event: RollbackEvent): { message: string; tone: ToastTone } {
  const detail = event.violations[0]?.message
  switch (event.outcome) {
    case 'reverted':
      return event.reason === 'local-validation'
        ? { message: `Blocked “${event.label}”: ${detail ?? 'it would break the board'}`, tone: 'warning' }
        : { message: `Rolled back “${event.label}” after the server rejected it${detail !== undefined ? `: ${detail}` : ''}. Your other changes were kept.`, tone: 'warning' }
    case 'server-compensated':
      return { message: `The server reverted “${event.label}”.`, tone: 'warning' }
    case 'awaiting-server':
      return {
        message: event.reason === 'permission' ? 'You have read-only access; your local changes are being reverted.' : `Some unsynced changes were rejected${detail !== undefined ? `: ${detail}` : ''}. Reverting…`,
        tone: event.reason === 'permission' ? 'error' : 'warning',
      }
    case 'revert-unavailable':
      return { message: `“${event.label}” was rejected; the server will revert it.`, tone: 'warning' }
  }
}

export function Workspace({
  session,
  onNewWorkspace,
  onSignOut,
}: {
  session: WorkspaceSession
  onNewWorkspace: () => void
  /** Present when signed in with an access code. */
  onSignOut?: () => void
}) {
  const meta = useYjsSelector(session.doc, selectMeta, OBSERVE_META)
  const sync = useSyncStatus(session)
  const rollbackState = useRollbackState(session)
  const peers = usePresence(session)
  const { toasts, push, dismiss } = useToasts()
  const [mode, setModeState] = useState<WorkspaceMode>(() => meta.mode)
  const [blockReveal, setBlockReveal] = useState<RevealRequest<string> | null>(null)
  const [elementReveal, setElementReveal] = useState<RevealRequest<readonly string[]> | null>(null)
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const titleAction = useRef<ActionHandle | null>(null)
  const nonce = useRef(0)

  useEffect(() => session.rollback.onRollback((event) => {
    const { message, tone } = describeRollback(event)
    push(message, tone)
  }), [session, push])

  const setMode = useCallback(
    (next: WorkspaceMode) => {
      setModeState(next)
      setLocalPresence(session.awareness, 'mode', next)
      // Persist as the workspace's default view (a shared preference, last writer wins).
      if (session.canEdit && meta.mode !== next) {
        session.rollback.run('meta', { label: 'Change default view' }, (root) => setMetaField(root, 'mode', next))
      }
    },
    [meta.mode, session],
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!event.altKey) return
      const next = modeForShortcut(event.key)
      if (next !== null) {
        event.preventDefault()
        setMode(next)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setMode])

  const context = useMemo<WorkspaceUiContextValue>(
    () => ({
      session,
      mode,
      setMode,
      blockReveal,
      elementReveal,
      revealBlock: (blockId) => {
        if (mode === 'canvas') setMode('split')
        setBlockReveal({ target: blockId, nonce: ++nonce.current })
      },
      revealElements: (ids) => {
        if (mode === 'document') setMode('split')
        setElementReveal({ target: ids, nonce: ++nonce.current })
      },
      notify: push,
    }),
    [session, mode, setMode, blockReveal, elementReveal, push],
  )

  const commitTitle = (): void => {
    titleAction.current?.commit()
    titleAction.current = null
    setTitleDraft(null)
  }

  return (
    <WorkspaceUiContext.Provider value={context}>
      <div className="flex h-full flex-col">
        <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-sm font-bold text-white" aria-hidden>
              ⧉
            </span>
            <input
              className="min-w-0 max-w-md flex-1 rounded-md px-2 py-1 text-base font-semibold text-slate-900 outline-none hover:bg-slate-50 focus:bg-slate-50"
              value={titleDraft ?? meta.title}
              readOnly={!session.canEdit}
              maxLength={200}
              aria-label="Workspace title"
              onFocus={() => {
                if (session.canEdit) titleAction.current = session.rollback.begin('meta', { label: 'Rename workspace' })
              }}
              onChange={(e) => {
                const value = e.target.value
                setTitleDraft(value)
                titleAction.current?.apply((root) => setMetaField(root, 'title', value))
              }}
              onBlur={commitTitle}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
          </div>
          <ModeSwitcher mode={mode} onChange={setMode} />
          <div className="flex items-center gap-1">
            <button
              type="button"
              title="Undo (Ctrl+Z on the canvas)"
              disabled={!rollbackState.canUndo}
              onClick={() => session.rollback.undo()}
              className="h-8 w-8 rounded-md text-slate-600 hover:bg-slate-100 disabled:opacity-30"
            >
              ↶
            </button>
            <button
              type="button"
              title="Redo (Ctrl+Shift+Z on the canvas)"
              disabled={!rollbackState.canRedo}
              onClick={() => session.rollback.redo()}
              className="h-8 w-8 rounded-md text-slate-600 hover:bg-slate-100 disabled:opacity-30"
            >
              ↷
            </button>
          </div>
          <SyncIndicator
            snapshot={sync}
            hydration={session.hydration}
            storageError={session.storageError}
            onToggleOffline={() => session.connection.setManualOffline(!sync.manualOffline)}
          />
          <PresenceBar me={session.currentUser} peers={peers} />
          <button type="button" onClick={onNewWorkspace} className="rounded-md border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50" title="Create a new empty workspace">
            New
          </button>
          {onSignOut !== undefined && (
            <button
              type="button"
              onClick={onSignOut}
              className="rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-50 hover:text-slate-700"
              title="Sign out of this browser (local copies of workspaces stay on this device)"
            >
              Sign out
            </button>
          )}
        </header>
        <main className="min-h-0 flex-1">
          {mode === 'document' && <DocumentEditor />}
          {mode === 'canvas' && <CanvasBoard />}
          {mode === 'split' && (
            <div className="grid h-full grid-cols-1 lg:grid-cols-2">
              <div className="min-h-0 border-r border-slate-200">
                <DocumentEditor />
              </div>
              <div className="min-h-[50vh] lg:min-h-0">
                <CanvasBoard />
              </div>
            </div>
          )}
        </main>
      </div>
      <ToastStack toasts={toasts} onDismiss={dismiss} />
    </WorkspaceUiContext.Provider>
  )
}
