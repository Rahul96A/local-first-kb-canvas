import { WORKSPACE_MODES, type WorkspaceMode } from '../types/crdt'

const LABELS: Readonly<Record<WorkspaceMode, { label: string; icon: string; shortcut: string }>> = {
  document: { label: 'Document', icon: '¶', shortcut: '1' },
  split: { label: 'Split', icon: '◫', shortcut: '2' },
  canvas: { label: 'Canvas', icon: '⬚', shortcut: '3' },
}

export function ModeSwitcher({ mode, onChange }: { mode: WorkspaceMode; onChange: (mode: WorkspaceMode) => void }) {
  return (
    <div role="tablist" aria-label="View mode" className="flex rounded-lg bg-slate-100 p-0.5">
      {WORKSPACE_MODES.map((m) => (
        <button
          key={m}
          role="tab"
          type="button"
          aria-selected={mode === m}
          title={`${LABELS[m].label} view (Alt+${LABELS[m].shortcut})`}
          onClick={() => onChange(m)}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium transition ${mode === m ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
        >
          <span aria-hidden>{LABELS[m].icon}</span>
          {LABELS[m].label}
        </button>
      ))}
    </div>
  )
}

export function modeForShortcut(key: string): WorkspaceMode | null {
  return WORKSPACE_MODES.find((m) => LABELS[m].shortcut === key) ?? null
}
