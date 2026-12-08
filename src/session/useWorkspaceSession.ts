import { useEffect, useState, useSyncExternalStore } from 'react'
import type { RemotePresence } from '../types/crdt'
import type { RollbackState } from '../crdt/optimisticRollback'
import type { SyncSnapshot } from '../sync/SyncConnection'
import { WorkspaceSession, type WorkspaceSessionConfig } from './WorkspaceSession'

export type SessionState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly session: WorkspaceSession }
  | { readonly phase: 'error'; readonly message: string }

/** Opens a session for the given config and tears it down when the workspace or user changes. */
export function useWorkspaceSession(config: WorkspaceSessionConfig): SessionState {
  const [state, setState] = useState<SessionState>({ phase: 'loading' })
  const { workspaceId, syncUrl, httpBaseUrl, initialMode } = config
  const { id: userId, role } = config.user

  useEffect(() => {
    let cancelled = false
    let opened: WorkspaceSession | null = null
    setState({ phase: 'loading' })
    WorkspaceSession.open({ workspaceId, user: config.user, syncUrl, httpBaseUrl, initialMode })
      .then((session) => {
        if (cancelled) {
          void session.destroy()
          return
        }
        opened = session
        setState({ phase: 'ready', session })
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
      if (opened !== null) void opened.destroy()
    }
    // The session is keyed by workspace + identity; name/color changes are pushed via updateUser.
  }, [workspaceId, userId, role, syncUrl, httpBaseUrl])

  return state
}

export function useSyncStatus(session: WorkspaceSession): SyncSnapshot {
  return useSyncExternalStore(session.connection.subscribe, session.connection.getSnapshot)
}

export function useRollbackState(session: WorkspaceSession): RollbackState {
  return useSyncExternalStore(session.rollback.subscribe, () => session.rollback.getState())
}

export function usePresence(session: WorkspaceSession): readonly RemotePresence[] {
  return useSyncExternalStore(session.presence.subscribe, session.presence.getSnapshot)
}
