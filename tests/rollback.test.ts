/**
 * OptimisticRollbackManager: selective revert of one action keeps later local actions and every
 * concurrent peer edit; local validation reverts an invalid action before it ever syncs.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { createConnector, createElement, readCanvas, updateElement } from '../src/crdt/canvasModel'
import { OptimisticRollbackManager, type RollbackEvent } from '../src/crdt/optimisticRollback'
import { summarizeUpdate } from '../src/crdt/updateSummary'
import { createWorkspaceDoc, type WorkspaceDoc } from '../src/crdt/workspaceSchema'

function linkDocs(a: WorkspaceDoc, b: WorkspaceDoc): () => void {
  const toB = (update: Uint8Array, origin: unknown): void => {
    if (origin !== 'peer') Y.applyUpdate(b.ydoc, update, 'peer')
  }
  const toA = (update: Uint8Array, origin: unknown): void => {
    if (origin !== 'peer') Y.applyUpdate(a.ydoc, update, 'peer')
  }
  a.ydoc.on('update', toB)
  b.ydoc.on('update', toA)
  return () => {
    a.ydoc.off('update', toB)
    b.ydoc.off('update', toA)
  }
}

function sticky(root: WorkspaceDoc['root'], content: string, actor: string): string {
  return createElement(root, { kind: 'sticky', x: 0, y: 0, width: 160, height: 120, color: 'yellow', content }, actor)
}

test('reverting one action preserves later local actions and peer edits', () => {
  const local = createWorkspaceDoc(new Y.Doc())
  const peer = createWorkspaceDoc(new Y.Doc())
  const unlink = linkDocs(local, peer)
  const rollback = new OptimisticRollbackManager(local)

  const first = rollback.run('create-element', {}, (root) => sticky(root, 'first', 'me'))
  const second = rollback.run('create-element', {}, (root) => sticky(root, 'second', 'me'))
  // The peer edits the first sticky concurrently (not tracked by our manager).
  peer.transact((root) => updateElement(root, first.result, { color: 'blue' }, 'peer'))
  const recolor = rollback.run('update-element', { entityIds: [second.result] }, (root) =>
    updateElement(root, second.result, { color: 'green' }, 'me'),
  )
  assert.ok(first.commit.ok && second.commit.ok && recolor.commit.ok)

  const firstAction = rollback.listActions().find((a) => a.label === 'create-element')
  assert.ok(firstAction)
  assert.equal(rollback.revertAction(firstAction.id), true)

  const canvas = readCanvas(local.root)
  assert.equal(canvas.byId[first.result], undefined, 'the reverted creation is gone')
  const secondEl = canvas.byId[second.result]
  assert.equal(secondEl?.kind === 'sticky' ? secondEl.color : null, 'green', 'later local action kept')
  assert.equal(readCanvas(peer.root).byId[first.result], undefined, 'revert propagates to the peer')

  // The reverted action is no longer on the undo stack: undo now targets the recolour.
  assert.equal(rollback.undo(), true)
  const afterUndo = readCanvas(local.root).byId[second.result]
  assert.equal(afterUndo?.kind === 'sticky' ? afterUndo.color : null, 'yellow')

  unlink()
  rollback.destroy()
})

test('selective revert keeps a peer edit made to a different field of the same element', () => {
  const local = createWorkspaceDoc(new Y.Doc())
  const peer = createWorkspaceDoc(new Y.Doc())
  const unlink = linkDocs(local, peer)
  const rollback = new OptimisticRollbackManager(local)

  const id = local.transact((root) => sticky(root, 'shared', 'seed'))
  const move = rollback.run('move-elements', { entityIds: [id] }, (root) => updateElement(root, id, { x: 300 }, 'me'))
  peer.transact((root) => updateElement(root, id, { color: 'pink' }, 'peer'))
  assert.ok(move.commit.ok)

  const action = rollback.listActions().find((a) => a.type === 'move-elements')
  assert.ok(action)
  rollback.revertAction(action.id)

  for (const doc of [local, peer]) {
    const el = readCanvas(doc.root).byId[id]
    assert.equal(el?.x, 0, 'move reverted')
    assert.equal(el?.kind === 'sticky' ? el.color : null, 'pink', 'peer colour survives')
  }
  unlink()
  rollback.destroy()
})

test('local validation rejects an action that introduces a new violation', () => {
  const doc = createWorkspaceDoc(new Y.Doc())
  const rollback = new OptimisticRollbackManager(doc)
  const events: RollbackEvent[] = []
  rollback.onRollback((e) => events.push(e))

  const a = doc.transact((root) => sticky(root, 'a', 'seed'))
  const b = doc.transact((root) => sticky(root, 'b', 'seed'))
  const { commit } = rollback.run('connect', { entityIds: [a, b] }, (root) => {
    const connector = createConnector(root, a, b, 'me')
    // Make the connector dangle within the same action.
    root.canvasNodes.delete(b)
    return connector
  })

  assert.equal(commit.ok, false)
  assert.ok(commit.violations.some((v) => v.code === 'dangling-connector'))
  assert.equal(events[0]?.outcome, 'reverted')
  const canvas = readCanvas(doc.root)
  assert.ok(canvas.byId[b], 'the deleted endpoint is restored by the revert')
  assert.equal(canvas.elements.filter((e) => e.kind === 'connector').length, 0)
  rollback.destroy()
})

test('REJECT for an invariant reverts only the offending action; permission REJECT waits for the server', () => {
  const doc = createWorkspaceDoc(new Y.Doc())
  const rollback = new OptimisticRollbackManager(doc, { validateOnCommit: false })
  const updates: Uint8Array[] = []
  doc.ydoc.on('update', (u: Uint8Array) => updates.push(u))

  const keep = rollback.run('create-element', { entityIds: ['keep'] }, (root) =>
    createElement(root, { id: 'keep', kind: 'sticky', x: 0, y: 0, width: 100, height: 100, color: 'yellow', content: '' }, 'me'),
  )
  const bad = rollback.run('create-element', { entityIds: ['bad'] }, (root) =>
    createElement(root, { id: 'bad', kind: 'sticky', x: 0, y: 0, width: 100, height: 100, color: 'yellow', content: '' }, 'me'),
  )
  assert.ok(keep.commit.ok && bad.commit.ok)
  const summary = summarizeUpdate(Y.mergeUpdates(updates))

  const events = rollback.handleReconcile({
    type: 'reject',
    rejectionId: 'r1',
    reason: 'invariant',
    violations: [{ code: 'invalid-element', entityIds: ['bad'], message: 'bad element' }],
    summary,
    timeoutMs: 1000,
  })
  assert.deepEqual(events.map((e) => e.outcome), ['reverted'])
  assert.ok(readCanvas(doc.root).byId.keep)
  assert.equal(readCanvas(doc.root).byId.bad, undefined)
  assert.equal(rollback.getState().reconciling, 1)

  rollback.handleReconcile({ type: 'resolved', rejectionId: 'r1', outcome: 'client-reverted', summary })
  assert.equal(rollback.getState().reconciling, 0)
  assert.equal(rollback.getState().pending, 0)

  // Permission rejection: nothing is reverted locally (the server compensates and broadcasts).
  const extra = rollback.run('create-element', { entityIds: ['extra'] }, (root) =>
    createElement(root, { id: 'extra', kind: 'sticky', x: 0, y: 0, width: 100, height: 100, color: 'yellow', content: '' }, 'me'),
  )
  assert.ok(extra.commit.ok)
  const extraSummary = summarizeUpdate(updates[updates.length - 1] as Uint8Array)
  const permissionEvents = rollback.handleReconcile({
    type: 'reject',
    rejectionId: 'r2',
    reason: 'permission',
    violations: [{ code: 'permission-denied', entityIds: [], message: 'read-only' }],
    summary: extraSummary,
    timeoutMs: 0,
  })
  assert.deepEqual(permissionEvents.map((e) => e.outcome), ['awaiting-server'])
  assert.ok(readCanvas(doc.root).byId.extra, 'not reverted locally')
  const resolvedEvents = rollback.handleReconcile({ type: 'resolved', rejectionId: 'r2', outcome: 'server-compensated', summary: extraSummary })
  assert.deepEqual(resolvedEvents.map((e) => e.outcome), ['server-compensated'])
  assert.equal(rollback.getState().pending, 0)
  rollback.destroy()
})
