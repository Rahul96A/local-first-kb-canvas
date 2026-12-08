/**
 * Optimistic Action & Rollback Manager.
 *
 * Every local user action runs in Yjs transactions tagged with an `OptimisticOrigin`
 * (`origin.tag === 'local-optimistic'`). A `Y.UndoManager` tracks those origins by constructor, and
 * each action is forced into its own stack item (`stopCapturing` at action boundaries), so:
 *
 *  - Ctrl+Z / Ctrl+Y work per action (a whole drag is one undo step);
 *  - any *specific* action can be reverted later, even if it is not on top of the stack, by
 *    replaying only its stack item through a throw-away UndoManager. Yjs' undo of a stack item only
 *    touches the items that action created or deleted, so concurrent peer edits survive.
 *
 * Reconciliation: the server answers each update with ACK or REJECT (+ the ids of the affected
 * items and the violated invariants). A REJECT is mapped back to the pending actions whose items
 * overlap; the ones that touched the offending entities are reverted. The resulting compensating
 * update flows back to the server, which then releases the quarantine (see server/room.ts).
 */
import * as Y from 'yjs'
import type { Violation } from '../types/crdt'
import type { ReconcileMessage, RejectReason } from '../sync/protocol'
import {
  EMPTY_SUMMARY,
  isEmptySummary,
  mergeSummaries,
  summariesOverlap,
  summarizeTransaction,
  type UpdateSummary,
} from './updateSummary'
import { newViolations, validateWorkspace, violationKeySet } from './validation'
import type { WorkspaceDoc, WorkspaceRoot } from './workspaceSchema'

export const LOCAL_OPTIMISTIC = 'local-optimistic'

export type OptimisticActionType =
  | 'create-element'
  | 'move-elements'
  | 'resize-element'
  | 'update-element'
  | 'edit-content'
  | 'delete-elements'
  | 'reorder'
  | 'connect'
  | 'link-block'
  | 'unlink-block'
  | 'delete-block'
  | 'move-block'
  | 'insert-block'
  | 'meta'

type SystemActionType = 'undo' | 'redo'
export type ActionType = OptimisticActionType | SystemActionType

/** Transaction origin for optimistic local actions. Tracked by the UndoManager via its constructor. */
export class OptimisticOrigin {
  readonly tag = LOCAL_OPTIMISTIC
  constructor(
    readonly actionId: string,
    readonly actionType: OptimisticActionType,
  ) {}
}

export type ActionStatus = 'open' | 'pending' | 'confirmed' | 'rolled-back' | 'undone'

type StackItem = Y.UndoManager['undoStack'][number]

interface ActionRecord {
  readonly id: string
  readonly type: ActionType
  readonly label: string
  readonly entityIds: Set<string>
  readonly createdAt: number
  status: ActionStatus
  summary: UpdateSummary
  stackItem: StackItem | null
  baselineViolations: ReadonlySet<string>
}

export interface ActionInfo {
  readonly id: string
  readonly type: ActionType
  readonly label: string
  readonly status: ActionStatus
  readonly entityIds: readonly string[]
}

export type RollbackOutcome = 'reverted' | 'server-compensated' | 'awaiting-server' | 'revert-unavailable'

export interface RollbackEvent {
  readonly actionId: string | null
  readonly label: string
  readonly reason: RejectReason | 'local-validation'
  readonly outcome: RollbackOutcome
  readonly violations: readonly Violation[]
}

export interface RollbackState {
  readonly pending: number
  readonly reconciling: number
  readonly canUndo: boolean
  readonly canRedo: boolean
}

export interface ActionOptions {
  readonly label?: string
  readonly entityIds?: Iterable<string>
}

export interface CommitResult {
  readonly ok: boolean
  readonly violations: readonly Violation[]
}

export interface RollbackManagerOptions {
  /** Maximum undo depth; older actions can no longer be reverted locally (server compensates). */
  readonly maxStackSize?: number
  /** Run schema validation when an action commits and revert it locally on new violations. */
  readonly validateOnCommit?: boolean
  readonly readOnly?: boolean
}

let actionCounter = 0
const nextActionId = (): string => `${Date.now().toString(36)}-${(actionCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

export class ActionHandle {
  constructor(
    private readonly manager: OptimisticRollbackManager,
    readonly id: string,
    readonly origin: OptimisticOrigin,
  ) {}

  /** Applies a mutation as part of this action. May be called many times (e.g. during a drag). */
  apply<R>(fn: (root: WorkspaceRoot, tr: Y.Transaction) => R): R {
    return this.manager.applyToAction(this, fn)
  }

  addEntities(ids: Iterable<string>): void {
    this.manager.addEntities(this.id, ids)
  }

  commit(): CommitResult {
    return this.manager.commitAction(this.id)
  }

  /** Discards the action, reverting whatever it applied so far. */
  cancel(): void {
    this.manager.cancelAction(this.id)
  }
}

export class OptimisticRollbackManager {
  readonly undoManager: Y.UndoManager
  private readonly doc: WorkspaceDoc
  private readonly records = new Map<string, ActionRecord>()
  private readonly options: Required<RollbackManagerOptions>
  private readonly stateListeners = new Set<() => void>()
  private readonly rollbackListeners = new Set<(event: RollbackEvent) => void>()
  private readonly openRejections = new Map<string, UpdateSummary>()
  private systemAction: ActionRecord | null = null
  private state: RollbackState = { pending: 0, reconciling: 0, canUndo: false, canRedo: false }
  private readonly disposers: Array<() => void> = []

  constructor(doc: WorkspaceDoc, options: RollbackManagerOptions = {}) {
    this.doc = doc
    this.options = {
      maxStackSize: options.maxStackSize ?? 200,
      validateOnCommit: options.validateOnCommit ?? true,
      readOnly: options.readOnly ?? false,
    }
    this.undoManager = new Y.UndoManager(doc.rootTypes(), {
      trackedOrigins: new Set<unknown>([OptimisticOrigin]),
      // Actions are delimited explicitly with stopCapturing(); never merge by time across actions.
      captureTimeout: 24 * 60 * 60 * 1000,
    })

    const onAdded = (event: { stackItem: StackItem; origin: unknown; type: 'undo' | 'redo' }): void => {
      const record = this.recordForOrigin(event.origin)
      if (record !== null) {
        record.stackItem = event.stackItem
        event.stackItem.meta.set('actionId', record.id)
      }
      this.trimStack()
      this.refreshState()
    }
    const onPopped = (event: { stackItem: StackItem; type: 'undo' | 'redo' }): void => {
      const actionId: unknown = event.stackItem.meta.get('actionId')
      const record = typeof actionId === 'string' ? this.records.get(actionId) : undefined
      if (record !== undefined && record.stackItem === event.stackItem) {
        record.stackItem = null
        if (record.status !== 'rolled-back') record.status = event.type === 'undo' ? 'undone' : record.status
      }
      this.refreshState()
    }
    const onCleared = (): void => this.refreshState()
    this.undoManager.on('stack-item-added', onAdded)
    this.undoManager.on('stack-item-updated', onAdded)
    this.undoManager.on('stack-item-popped', onPopped)
    this.undoManager.on('stack-cleared', onCleared)
    this.disposers.push(() => {
      this.undoManager.off('stack-item-added', onAdded)
      this.undoManager.off('stack-item-updated', onAdded)
      this.undoManager.off('stack-item-popped', onPopped)
      this.undoManager.off('stack-cleared', onCleared)
    })

    // Record which Yjs items every action touched, for ACK/REJECT matching.
    this.disposers.push(
      doc.onAfterTransaction((tr) => {
        const record = this.recordForOrigin(tr.origin)
        if (record !== null) record.summary = mergeSummaries([record.summary, summarizeTransaction(tr)])
      }),
    )
  }

  // ─── Action lifecycle ──────────────────────────────────────────────────────

  begin(type: OptimisticActionType, options: ActionOptions = {}): ActionHandle {
    if (this.options.readOnly) throw new Error('Workspace is read-only')
    const id = nextActionId()
    const record: ActionRecord = {
      id,
      type,
      label: options.label ?? type,
      entityIds: new Set(options.entityIds ?? []),
      createdAt: Date.now(),
      status: 'open',
      summary: EMPTY_SUMMARY,
      stackItem: null,
      baselineViolations: this.options.validateOnCommit ? violationKeySet(validateWorkspace(this.doc.root)) : new Set(),
    }
    this.records.set(id, record)
    this.undoManager.stopCapturing()
    return new ActionHandle(this, id, new OptimisticOrigin(id, type))
  }

  /** One-shot action: begin → apply → commit. Returns the callback result and the commit verdict. */
  run<R>(type: OptimisticActionType, options: ActionOptions, fn: (root: WorkspaceRoot, tr: Y.Transaction) => R): { result: R; commit: CommitResult } {
    const action = this.begin(type, options)
    const result = action.apply(fn)
    return { result, commit: action.commit() }
  }

  /** @internal used by ActionHandle */
  applyToAction<R>(handle: ActionHandle, fn: (root: WorkspaceRoot, tr: Y.Transaction) => R): R {
    const record = this.records.get(handle.id)
    if (record === undefined || record.status !== 'open') throw new Error(`Action ${handle.id} is not open`)
    return this.doc.transact(fn, handle.origin)
  }

  /** @internal used by ActionHandle */
  addEntities(actionId: string, ids: Iterable<string>): void {
    const record = this.records.get(actionId)
    if (record !== undefined) for (const id of ids) record.entityIds.add(id)
  }

  /** @internal used by ActionHandle */
  commitAction(actionId: string): CommitResult {
    const record = this.records.get(actionId)
    if (record === undefined || record.status !== 'open') return { ok: false, violations: [] }
    this.undoManager.stopCapturing()
    record.status = isEmptySummary(record.summary) ? 'confirmed' : 'pending'

    if (this.options.validateOnCommit && record.status === 'pending') {
      const introduced = newViolations(record.baselineViolations, validateWorkspace(this.doc.root))
      if (introduced.length > 0) {
        const reverted = this.revertRecord(record)
        this.emitRollback({
          actionId: record.id,
          label: record.label,
          reason: 'local-validation',
          outcome: reverted ? 'reverted' : 'revert-unavailable',
          violations: introduced,
        })
        this.refreshState()
        return { ok: false, violations: introduced }
      }
    }
    this.pruneRecords()
    this.refreshState()
    return { ok: true, violations: [] }
  }

  /** @internal used by ActionHandle */
  cancelAction(actionId: string): void {
    const record = this.records.get(actionId)
    if (record === undefined || record.status !== 'open') return
    this.undoManager.stopCapturing()
    this.revertRecord(record)
    record.status = 'rolled-back'
    this.records.delete(actionId)
    this.refreshState()
  }

  // ─── Undo / redo (tracked as actions themselves so they can be rolled back too) ─

  undo(): boolean {
    return this.runSystemAction('undo', () => this.undoManager.undo() !== null)
  }

  redo(): boolean {
    return this.runSystemAction('redo', () => this.undoManager.redo() !== null)
  }

  private runSystemAction(type: SystemActionType, fn: () => boolean): boolean {
    if (this.options.readOnly) return false
    const record: ActionRecord = {
      id: nextActionId(),
      type,
      label: type === 'undo' ? 'Undo' : 'Redo',
      entityIds: new Set(),
      createdAt: Date.now(),
      status: 'open',
      summary: EMPTY_SUMMARY,
      stackItem: null,
      baselineViolations: new Set(),
    }
    this.records.set(record.id, record)
    this.systemAction = record
    let changed = false
    try {
      changed = fn()
    } finally {
      this.systemAction = null
    }
    if (!changed) {
      this.records.delete(record.id)
      return false
    }
    record.status = isEmptySummary(record.summary) ? 'confirmed' : 'pending'
    this.refreshState()
    return true
  }

  // ─── Reconciliation ────────────────────────────────────────────────────────

  handleReconcile(message: ReconcileMessage): RollbackEvent[] {
    switch (message.type) {
      case 'ack': {
        for (const record of this.records.values()) {
          if (record.status === 'pending' && summariesOverlap(record.summary, message.summary)) record.status = 'confirmed'
        }
        this.pruneRecords()
        this.refreshState()
        return []
      }
      case 'reject': {
        this.openRejections.set(message.rejectionId, message.summary)
        const candidates = [...this.records.values()].filter(
          (r) => r.status === 'pending' && summariesOverlap(r.summary, message.summary),
        )
        const events: RollbackEvent[] = []
        if (message.reason === 'permission') {
          // The server compensates permission rejections itself (nothing the client does can make the
          // write acceptable). Reverting locally too would produce a second, duplicate inverse, so the
          // actions only wait for RESOLVED/server-compensated, which drops them from the stacks.
          const event: RollbackEvent = {
            actionId: candidates[0]?.id ?? null,
            label: candidates.length === 1 && candidates[0] !== undefined ? candidates[0].label : 'Changes without write access',
            reason: message.reason,
            outcome: 'awaiting-server',
            violations: message.violations,
          }
          events.push(event)
          this.emitRollback(event)
          this.refreshState()
          return events
        }
        const offending = new Set(message.violations.flatMap((v) => v.entityIds))
        const targeted = candidates.filter((r) => [...r.entityIds].some((id) => offending.has(id)))
        const chosen = targeted.length === 0 ? candidates : targeted
        // Newest first, so later actions that built on earlier ones are unwound in order.
        for (const record of chosen.sort((a, b) => b.createdAt - a.createdAt)) {
          const reverted = this.revertRecord(record)
          const event: RollbackEvent = {
            actionId: record.id,
            label: record.label,
            reason: message.reason,
            outcome: reverted ? 'reverted' : 'revert-unavailable',
            violations: message.violations,
          }
          events.push(event)
          this.emitRollback(event)
        }
        if (chosen.length === 0) {
          const event: RollbackEvent = {
            actionId: null,
            label: 'Unsynced offline changes',
            reason: message.reason,
            outcome: 'awaiting-server',
            violations: message.violations,
          }
          events.push(event)
          this.emitRollback(event)
        }
        this.refreshState()
        return events
      }
      case 'resolved': {
        this.openRejections.delete(message.rejectionId)
        const events: RollbackEvent[] = []
        for (const record of this.records.values()) {
          if (record.status !== 'pending' || !summariesOverlap(record.summary, message.summary)) continue
          if (message.outcome === 'client-reverted') {
            record.status = 'confirmed'
          } else {
            // The server reverted every quarantined update; this action no longer exists anywhere.
            this.dropStackItem(record)
            record.status = 'rolled-back'
            const event: RollbackEvent = {
              actionId: record.id,
              label: record.label,
              reason: 'invariant',
              outcome: 'server-compensated',
              violations: [],
            }
            events.push(event)
            this.emitRollback(event)
          }
        }
        this.pruneRecords()
        this.refreshState()
        return events
      }
    }
  }

  /** Reverts one specific action, wherever it is in the undo/redo stacks. */
  revertAction(actionId: string): boolean {
    const record = this.records.get(actionId)
    if (record === undefined) return false
    const ok = this.revertRecord(record)
    this.refreshState()
    return ok
  }

  private revertRecord(record: ActionRecord): boolean {
    const item = record.stackItem
    record.status = 'rolled-back'
    if (item === null) return false
    this.dropStackItem(record)
    // Replay only this stack item through a disposable UndoManager. Its transaction origin is the
    // temporary manager, which the main manager does not track, so the revert itself is not undoable.
    const surgeon = new Y.UndoManager(this.doc.rootTypes(), { trackedOrigins: new Set<unknown>(), captureTimeout: 0 })
    try {
      surgeon.undoStack.push(item)
      return surgeon.undo() !== null
    } finally {
      surgeon.destroy()
    }
  }

  private dropStackItem(record: ActionRecord): void {
    const item = record.stackItem
    if (item === null) return
    for (const stack of [this.undoManager.undoStack, this.undoManager.redoStack]) {
      const index = stack.indexOf(item)
      if (index >= 0) stack.splice(index, 1)
    }
    record.stackItem = null
  }

  // ─── Bookkeeping ───────────────────────────────────────────────────────────

  private recordForOrigin(origin: unknown): ActionRecord | null {
    if (origin instanceof OptimisticOrigin) return this.records.get(origin.actionId) ?? null
    if (origin === this.undoManager && this.systemAction !== null) return this.systemAction
    return null
  }

  private trimStack(): void {
    const stack = this.undoManager.undoStack
    while (stack.length > this.options.maxStackSize) {
      const dropped = stack.shift()
      const actionId: unknown = dropped?.meta.get('actionId')
      const record = typeof actionId === 'string' ? this.records.get(actionId) : undefined
      if (record !== undefined) record.stackItem = null
    }
  }

  private pruneRecords(): void {
    const limit = this.options.maxStackSize * 2
    if (this.records.size <= limit) return
    for (const [id, record] of this.records) {
      if (this.records.size <= limit) break
      if (record.status === 'confirmed' || record.status === 'rolled-back' || record.status === 'undone') {
        if (record.stackItem === null) this.records.delete(id)
      }
    }
  }

  listActions(): ActionInfo[] {
    return [...this.records.values()].map((r) => ({
      id: r.id,
      type: r.type,
      label: r.label,
      status: r.status,
      entityIds: [...r.entityIds],
    }))
  }

  getState(): RollbackState {
    return this.state
  }

  private refreshState(): void {
    let pending = 0
    for (const record of this.records.values()) if (record.status === 'pending') pending++
    const next: RollbackState = {
      pending,
      reconciling: this.openRejections.size,
      canUndo: this.undoManager.canUndo(),
      canRedo: this.undoManager.canRedo(),
    }
    const prev = this.state
    if (
      prev.pending !== next.pending ||
      prev.reconciling !== next.reconciling ||
      prev.canUndo !== next.canUndo ||
      prev.canRedo !== next.canRedo
    ) {
      this.state = next
      for (const listener of [...this.stateListeners]) listener()
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  onRollback(listener: (event: RollbackEvent) => void): () => void {
    this.rollbackListeners.add(listener)
    return () => this.rollbackListeners.delete(listener)
  }

  private emitRollback(event: RollbackEvent): void {
    for (const listener of [...this.rollbackListeners]) listener(event)
  }

  destroy(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.undoManager.destroy()
    this.stateListeners.clear()
    this.rollbackListeners.clear()
  }
}
