import { useCallback, useEffect, useRef, useState } from 'react'
import type { ToastTone } from './SessionContext'

export interface Toast {
  readonly id: number
  readonly message: string
  readonly tone: ToastTone
}

const TONES: Readonly<Record<ToastTone, string>> = {
  info: 'border-slate-200 bg-white text-slate-700',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-rose-200 bg-rose-50 text-rose-800',
}

export function useToasts(): { toasts: readonly Toast[]; push: (message: string, tone?: ToastTone) => void; dismiss: (id: number) => void } {
  const [toasts, setToasts] = useState<readonly Toast[]>([])
  const nextId = useRef(1)
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>())

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer !== undefined) clearTimeout(timer)
    timers.current.delete(id)
  }, [])

  const push = useCallback(
    (message: string, tone: ToastTone = 'info') => {
      const id = nextId.current++
      setToasts((list) => [...list.slice(-4), { id, message, tone }])
      timers.current.set(id, setTimeout(() => dismiss(id), tone === 'info' ? 3500 : 7000))
    },
    [dismiss],
  )

  useEffect(() => {
    const map = timers.current
    return () => {
      for (const timer of map.values()) clearTimeout(timer)
      map.clear()
    }
  }, [])

  return { toasts, push, dismiss }
}

export function ToastStack({ toasts, onDismiss }: { toasts: readonly Toast[]; onDismiss: (id: number) => void }) {
  return (
    <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} role="status" className={`pointer-events-auto flex items-start gap-3 rounded-xl border px-4 py-2.5 text-sm shadow-lg ${TONES[toast.tone]}`}>
          <span className="flex-1">{toast.message}</span>
          <button type="button" aria-label="Dismiss" className="text-current opacity-50 hover:opacity-100" onClick={() => onDismiss(toast.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}
