import { nanoid } from 'nanoid'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { SignIn } from './components/SignIn'
import { Workspace } from './components/Workspace'
import { loadIdentity } from './session/identity'
import { useWorkspaceSession } from './session/useWorkspaceSession'
import { AUTH_REQUIRED_EVENT, clearSession, fetchAuthConfig, loadSession, type StoredSession } from './sync/auth'
import type { PresenceUser } from './types/crdt'

const DEFAULT_WORKSPACE = 'welcome'
const WORKSPACE_PATTERN = /^#\/w\/([A-Za-z0-9._-]{1,128})$/

function workspaceFromHash(): string {
  return WORKSPACE_PATTERN.exec(window.location.hash)?.[1] ?? DEFAULT_WORKSPACE
}

function endpoints(): { syncUrl: string; httpBaseUrl: string } {
  const env = import.meta.env
  const httpBaseUrl = typeof env.VITE_HTTP_URL === 'string' && env.VITE_HTTP_URL !== '' ? env.VITE_HTTP_URL : window.location.origin
  const defaultWs = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/sync`
  const syncUrl = typeof env.VITE_SYNC_URL === 'string' && env.VITE_SYNC_URL !== '' ? env.VITE_SYNC_URL : defaultWs
  return { syncUrl, httpBaseUrl }
}

type AuthState =
  | { readonly phase: 'checking' }
  | { readonly phase: 'sign-in'; readonly viewerAccess: boolean }
  /** `session` is null in dev mode (or when the server is unreachable and nobody signed in yet). */
  | { readonly phase: 'ready'; readonly session: StoredSession | null }

const Centered = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full items-center justify-center text-sm text-slate-500">{children}</div>
)

export function App() {
  const identity = useMemo(() => loadIdentity(window.location.search), [])
  const { syncUrl, httpBaseUrl } = useMemo(endpoints, [])
  const [auth, setAuth] = useState<AuthState>(() => {
    const stored = loadSession(identity.id)
    // Local-first: a stored session opens the workspace immediately, even offline.
    return stored !== null ? { phase: 'ready', session: stored } : { phase: 'checking' }
  })

  useEffect(() => {
    if (auth.phase !== 'checking') return
    let cancelled = false
    void fetchAuthConfig(httpBaseUrl).then((config) => {
      if (cancelled) return
      if (config?.authMode === 'access-code') setAuth({ phase: 'sign-in', viewerAccess: config.viewerAccess })
      // Dev mode, or server unreachable: open locally; the server will ask for sign-in if needed.
      else setAuth({ phase: 'ready', session: null })
    })
    return () => {
      cancelled = true
    }
  }, [auth.phase, httpBaseUrl])

  useEffect(() => {
    const onAuthRequired = (): void => {
      void fetchAuthConfig(httpBaseUrl).then((config) => setAuth({ phase: 'sign-in', viewerAccess: config?.viewerAccess ?? false }))
    }
    window.addEventListener(AUTH_REQUIRED_EVENT, onAuthRequired)
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onAuthRequired)
  }, [httpBaseUrl])

  const signOut = useCallback(() => {
    clearSession(identity.id)
    setAuth({ phase: 'checking' })
  }, [identity.id])

  if (auth.phase === 'checking') {
    return (
      <Centered>
        <span className="mr-2 h-3 w-3 animate-ping rounded-full bg-indigo-500" /> Connecting…
      </Centered>
    )
  }
  if (auth.phase === 'sign-in') {
    return (
      <SignIn
        httpBaseUrl={httpBaseUrl}
        identityId={identity.id}
        defaultName={identity.name}
        viewerAccess={auth.viewerAccess}
        onSignedIn={(session) => setAuth({ phase: 'ready', session })}
      />
    )
  }

  const claims = auth.session?.claims
  const user: PresenceUser =
    claims === undefined
      ? identity
      : {
          id: claims.sub,
          name: claims.name,
          color: identity.color,
          role: claims.role === 'viewer' || identity.role === 'viewer' ? 'viewer' : 'editor',
        }
  return (
    <AuthenticatedApp
      user={user}
      syncUrl={syncUrl}
      httpBaseUrl={httpBaseUrl}
      {...(auth.session !== null ? { onSignOut: signOut } : {})}
    />
  )
}

function AuthenticatedApp({
  user,
  syncUrl,
  httpBaseUrl,
  onSignOut,
}: {
  user: PresenceUser
  syncUrl: string
  httpBaseUrl: string
  onSignOut?: () => void
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaceFromHash)

  useEffect(() => {
    const onHash = (): void => setWorkspaceId(workspaceFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const state = useWorkspaceSession({ workspaceId, user, syncUrl, httpBaseUrl, initialMode: 'split' })

  if (state.phase === 'loading') {
    return (
      <Centered>
        <span className="mr-2 h-3 w-3 animate-ping rounded-full bg-indigo-500" /> Opening workspace from local storage…
      </Centered>
    )
  }
  if (state.phase === 'error') {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          <p className="font-semibold">Could not open the workspace</p>
          <p className="mt-1">{state.message}</p>
        </div>
      </div>
    )
  }
  return (
    <Workspace
      key={workspaceId}
      session={state.session}
      onNewWorkspace={() => (window.location.hash = `#/w/${nanoid(10)}`)}
      {...(onSignOut !== undefined ? { onSignOut } : {})}
    />
  )
}
