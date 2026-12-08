import type * as Y from 'yjs'
import type { CanvasElementYMap } from '../types/crdt'
import { TypedYDoc, yMap, yXmlFragment, type RootTypes, type SchemaDefinition } from './TypedYDoc'

/**
 * One Y.Doc per workspace:
 *  - `docBlocks`     structured rich-text blocks (bound to TipTap/ProseMirror)
 *  - `canvasNodes`   element id → nested Y.Map of element fields
 *  - `workspaceMeta` title, default mode, schema version and `embed:<id>` link records
 */
export const workspaceSchema = {
  docBlocks: yXmlFragment(),
  canvasNodes: yMap<CanvasElementYMap>(),
  workspaceMeta: yMap<unknown>(),
} as const satisfies SchemaDefinition

export type WorkspaceSchema = typeof workspaceSchema
export type WorkspaceDoc = TypedYDoc<WorkspaceSchema>
export type WorkspaceRoot = RootTypes<WorkspaceSchema>

export function createWorkspaceDoc(ydoc?: Y.Doc): WorkspaceDoc {
  return new TypedYDoc(workspaceSchema, ydoc)
}
