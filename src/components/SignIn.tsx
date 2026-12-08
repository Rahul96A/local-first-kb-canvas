import { useState, type FormEvent } from 'react'
import { signIn, type StoredSession } from '../sync/auth'

interface SignInProps {
  readonly httpBaseUrl: string
  readonly identityId: string
  readonly defaultName: string
  readonly viewerAccess: boolean
  readonly onSignedIn: (session: StoredSession) => void
}

/** Access-code sign-in for hosted demos. */
export function SignIn({ httpBaseUrl, identityId, defaultName, viewerAccess, onSignedIn }: SignInProps) {
  const [name, setName] = useState(defaultName)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      onSignedIn(await signIn(httpBaseUrl, identityId, name.trim() || defaultName, code.trim()))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-in failed')
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full items-center justify-center bg-slate-50 p-6">
      <form
        onSubmit={(event) => void submit(event)}
        className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
        aria-labelledby="sign-in-title"
      >
        <div className="mb-5 flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-lg text-white" aria-hidden>
            ◰
          </span>
          <div>
            <h1 id="sign-in-title" className="text-base font-semibold text-slate-900">
              Knowledge Canvas
            </h1>
            <p className="text-xs text-slate-500">Enter the access code you were given.</p>
          </div>
        </div>

        <label className="mb-1 block text-xs font-medium text-slate-700" htmlFor="sign-in-name">
          Your name
        </label>
        <input
          id="sign-in-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={40}
          autoComplete="name"
          className="mb-4 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
        />

        <label className="mb-1 block text-xs font-medium text-slate-700" htmlFor="sign-in-code">
          Access code
        </label>
        <input
          id="sign-in-code"
          type="password"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="current-password"
          autoFocus
          required
          className="mb-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
        />
        {viewerAccess && <p className="mb-2 text-xs text-slate-500">A viewer code opens the workspace read-only.</p>}

        {error !== null && (
          <p role="alert" className="mb-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy || code.trim() === ''}
          className="mt-2 w-full rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}
