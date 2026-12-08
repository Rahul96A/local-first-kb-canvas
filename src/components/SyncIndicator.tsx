import { useEffect, useRef, useState } from 'react'
import type { HydrationReport } from '../storage/indexedDbPersistence'
import type { SyncSnapshot, SyncStatus } from '../sync/SyncConnection'

const LABELS: Readonly<Record<SyncStatus, { text: string; dot: string; tone: string }>> = {
  synced: { text: 'Synced', dot: 'bg-emerald-500', tone: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  reconciling: { text: 'Reconciling...', dot: 'bg-sky-500 animate-pulse', tone: 'text-sky-700 bg-sky-50 border-sky-200' },
  offline: { text: 'Offline - Saving Locally', dot: 'bg-amber-500', tone: 'text-amber-800 bg-amber-50 border-amber-200' },
  connecting: { text: 'Connecting…', dot: 'bg-slate-400 animate-pulse', tone: 'text-slate-600 bg-slate-50 border-slate-200' },
  unauthorized: { text: 'Access denied', dot: 'bg-rose-500', tone: 'text-rose-700 bg-rose-50 border-rose-200' },
}

/** Short reconciliation blips (one ACK round-trip) are not worth flashing the badge for. */
function useDebouncedStatus(status: SyncStatus, delayMs = 350): SyncStatus {
  const [shown, setShown] = useState(status)
  useEffect(() => {
    if (status !== 'reconciling') {
      setShown(status)
      return
    }
    const timer = setTimeout(() => setShown('reconciling'), delayMs)
    return () => clearTimeout(timer)
  }, [status, delayMs])
  return shown
}

export function SyncIndicator({
  snapshot,
  hydration,
  storageError,
  onToggleOffline,
}: {
  snapshot: SyncSnapshot
  hydration: HydrationReport | null
  storageError: string | null
  onToggleOffline: () => void
}) {
  const status = useDebouncedStatus(snapshot.status)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const label = LABELS[status]

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent): void => {
      if (event.target instanceof Node && ref.current?.contains(event.target) !== true) setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${label.tone}`}
        aria-live="polite"
        data-testid="sync-status"
        data-status={snapshot.status}
      >
        <span className={`h-2 w-2 rounded-full ${label.dot}`} />
        {label.text}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-72 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-600 shadow-lg">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-slate-400">Network</dt>
            <dd>{snapshot.manualOffline ? 'Simulated offline' : snapshot.browserOnline ? 'Online' : 'Browser offline'}</dd>
            <dt className="text-slate-400">Server</dt>
            <dd>{snapshot.connected ? (snapshot.serverSynced ? 'Connected, in sync' : 'Connected, syncing') : `Disconnected (${snapshot.reconnectAttempts} retries)`}</dd>
            <dt className="text-slate-400">Unconfirmed</dt>
            <dd>{snapshot.pendingActions} action(s)</dd>
            <dt className="text-slate-400">Rejections</dt>
            <dd>{snapshot.openRejections} open</dd>
            <dt className="text-slate-400">Local store</dt>
            <dd>
              {storageError !== null
                ? `Unavailable: ${storageError}`
                : hydration !== null
                  ? `Hydrated in ${hydration.durationMs.toFixed(1)} ms (${hydration.checkpointLoaded ? 'checkpoint + ' : ''}${hydration.updatesApplied} update(s), ${(hydration.bytes / 1024).toFixed(1)} KB)`
                  : 'Loading'}
            </dd>
            {snapshot.lastError !== null && (
              <>
                <dt className="text-slate-400">Last error</dt>
                <dd className="text-rose-600">{snapshot.lastError}</dd>
              </>
            )}
          </dl>
          <button
            type="button"
            onClick={onToggleOffline}
            className="mt-3 w-full rounded-lg border border-slate-200 px-2 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
          >
            {snapshot.manualOffline ? 'Reconnect' : 'Simulate going offline'}
          </button>
        </div>
      )}
    </div>
  )
}
