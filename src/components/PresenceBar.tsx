import type { PresenceUser, RemotePresence } from '../types/crdt'

const MODE_LABEL = { document: 'in the document', canvas: 'on the canvas', split: 'in split view' } as const

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
}

export function PresenceBar({ me, peers }: { me: PresenceUser; peers: readonly RemotePresence[] }) {
  // One avatar per user even if they have several tabs open.
  const unique = [...new Map(peers.map((p) => [p.user.id, p])).values()].filter((p) => p.user.id !== me.id)
  return (
    <div className="flex items-center -space-x-2" aria-label="People here">
      {unique.slice(0, 6).map((peer) => (
        <span
          key={peer.user.id}
          title={`${peer.user.name}${peer.user.role === 'viewer' ? ' (viewer)' : ''} — ${MODE_LABEL[peer.mode]}`}
          className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-white text-xs font-semibold text-white"
          style={{ background: peer.user.color }}
        >
          {initials(peer.user.name)}
        </span>
      ))}
      {unique.length > 6 && (
        <span className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-white bg-slate-300 text-xs font-semibold text-slate-700">+{unique.length - 6}</span>
      )}
      <span
        title={`${me.name} (you${me.role === 'viewer' ? ', read-only' : ''})`}
        className="ml-3 flex h-8 items-center gap-2 rounded-full border border-slate-200 bg-white pl-1 pr-3 text-xs font-medium text-slate-700"
      >
        <span className="flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-semibold text-white" style={{ background: me.color }}>
          {initials(me.name)}
        </span>
        {me.name}
        {me.role === 'viewer' && <span className="rounded bg-slate-100 px-1 text-[10px] uppercase text-slate-500">viewer</span>}
      </span>
    </div>
  )
}
