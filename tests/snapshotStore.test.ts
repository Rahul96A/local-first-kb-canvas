/**
 * Snapshot store behind useYjsSelector: lazy recomputation, deep freezing, structural sharing of
 * unchanged subtrees, and restricted invalidation via `observe`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { createElement, updateElement } from '../src/crdt/canvasModel'
import { setMetaField } from '../src/crdt/metaModel'
import { selectCanvas } from '../src/crdt/selectors'
import { createYjsSnapshotStore } from '../src/crdt/snapshotStore'
import { createWorkspaceDoc } from '../src/crdt/workspaceSchema'

function setup() {
  const doc = createWorkspaceDoc(new Y.Doc())
  const [a, b] = doc.transact((root) => [
    createElement(root, { kind: 'sticky', x: 0, y: 0, width: 100, height: 100, color: 'yellow', content: 'a' }, 't'),
    createElement(root, { kind: 'sticky', x: 200, y: 0, width: 100, height: 100, color: 'yellow', content: 'b' }, 't'),
  ])
  if (a === undefined || b === undefined) throw new Error('setup failed')
  return { doc, a, b }
}

test('snapshots are frozen, cached between changes, and structurally shared', () => {
  const { doc, a, b } = setup()
  const store = createYjsSnapshotStore(doc, selectCanvas, { observe: ['canvasNodes'] })
  let notifications = 0
  const unsubscribe = store.subscribe(() => notifications++)

  const first = store.getSnapshot()
  assert.equal(store.getSnapshot(), first, 'no recompute without changes')
  assert.equal(store.computeCount(), 1)
  assert.ok(Object.isFrozen(first))
  assert.ok(Object.isFrozen(first.byId[a]))
  assert.throws(() => {
    ;(first.byId as Record<string, unknown>)[a] = null
  })

  doc.transact((root) => updateElement(root, b, { x: 250 }, 't'))
  assert.equal(notifications, 1)
  const second = store.getSnapshot()
  assert.notEqual(second, first)
  assert.equal(second.byId[a], first.byId[a], 'unchanged element keeps its identity')
  assert.notEqual(second.byId[b], first.byId[b])
  assert.equal(second.byId[b]?.x, 250)
  unsubscribe()
})

test('observe restricts invalidation to the selected root types', () => {
  const { doc, a } = setup()
  const store = createYjsSnapshotStore(doc, selectCanvas, { observe: ['canvasNodes'] })
  let notifications = 0
  const unsubscribe = store.subscribe(() => notifications++)
  const before = store.getSnapshot()

  doc.transact((root) => setMetaField(root, 'title', 'Renamed'))
  assert.equal(notifications, 0, 'meta changes do not notify a canvas selector')
  assert.equal(store.getSnapshot(), before)

  doc.transact((root) => updateElement(root, a, { color: 'pink' }, 't'))
  assert.equal(notifications, 1)
  unsubscribe()
})

test('a recomputation that yields equal data returns the previous snapshot object', () => {
  const { doc, a } = setup()
  const store = createYjsSnapshotStore(doc, (root) => ({ count: root.canvasNodes.size }))
  const unsubscribe = store.subscribe(() => {})
  const before = store.getSnapshot()
  doc.transact((root) => updateElement(root, a, { x: 42 }, 't'))
  const after = store.getSnapshot()
  assert.equal(store.computeCount(), 2)
  assert.equal(after, before, 'structural sharing keeps the reference, so React skips the render')
  unsubscribe()
})
