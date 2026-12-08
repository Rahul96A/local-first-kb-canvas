import { createContext, useContext } from 'react'
import type { WorkspaceSession } from '../session/WorkspaceSession'
import type { WorkspaceMode } from '../types/crdt'

/** A one-shot navigation request; `nonce` makes repeated requests for the same target distinct. */
export interface RevealRequest<T> {
  readonly target: T
  readonly nonce: number
}

export type ToastTone = 'info' | 'warning' | 'error'

export interface WorkspaceUiContextValue {
  readonly session: WorkspaceSession
  readonly mode: WorkspaceMode
  setMode(mode: WorkspaceMode): void
  /** Bring the document into view and scroll to a heading block. */
  revealBlock(blockId: string): void
  /** Bring the canvas into view and select + centre the given elements. */
  revealElements(elementIds: readonly string[]): void
  readonly blockReveal: RevealRequest<string> | null
  readonly elementReveal: RevealRequest<readonly string[]> | null
  notify(message: string, tone?: ToastTone): void
}

export const WorkspaceUiContext = createContext<WorkspaceUiContextValue | null>(null)

export function useWorkspaceUi(): WorkspaceUiContextValue {
  const value = useContext(WorkspaceUiContext)
  if (value === null) throw new Error('useWorkspaceUi must be used inside <WorkspaceUiContext.Provider>')
  return value
}
