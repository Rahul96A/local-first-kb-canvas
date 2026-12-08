/**
 * WorkspaceIndexedDB against fake-indexeddb: incremental persistence, hydration, compaction into
 * checkpoints, and fallback to an older checkpoint when the newest one is corrupt.
 */
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { createElement, readCanvas } from '../src/crdt/canvasModel'
import { createWorkspaceDoc } from '../src/crdt/workspaceSchema'
import { WorkspaceIndexedDB } from '../src/storage/indexedDbPersistence'

let counter = 0
const freshId = (): string => `test-${Date.now().toString(36)}-${counter++}`

function addSticky(doc: ReturnType<typeof createWorkspaceDoc>, content: string): string {
  return doc.transact((root) =>
    createElement(root, { kind: 'sticky', x: 10, y: 20, width: 160, height: 120, color: 'yellow', content }, 'tester'),
  )
}

test('persists incremental updates and hydrates them into a new document', async () => {
  const workspaceId = freshId()
  const store = await WorkspaceIndexedDB.open(workspaceId, { flushDelayMs: 1, compactThreshold: 1000 })
  const doc = createWorkspaceDoc(new Y.Doc())
  store.bind(doc.ydoc)
  const ids = [addSticky(doc, 'one'), addSticky(doc, 'two'), addSticky(doc, 'three')]
  await store.flush()
  const stats = await store.stats()
  assert.ok(stats.updates >= 1)
  assert.equal(stats.checkpoints, 0)
  await store.close()

  const reopened = await WorkspaceIndexedDB.open(workspaceId)
  const restored = createWorkspaceDoc(new Y.Doc())
  const report = await reopened.hydrate(restored.ydoc)
  assert.equal(report.checkpointLoaded, false)
  assert.ok(report.updatesApplied >= 1)
  const canvas = readCanvas(restored.root)
  assert.deepEqual(ids.map((id) => canvas.byId[id]?.content), ['one', 'two', 'three'])
  await reopened.close()
})

test('compaction folds the log into a checkpoint; later updates replay on top of it', async () => {
  const workspaceId = freshId()
  const store = await WorkspaceIndexedDB.open(workspaceId, { flushDelayMs: 1, compactThreshold: 1000 })
  const doc = createWorkspaceDoc(new Y.Doc())
  store.bind(doc.ydoc)
  for (let i = 0; i < 20; i++) {
    addSticky(doc, `note ${i}`)
    await store.flush()
  }
  await store.compact(doc.ydoc)
  let stats = await store.stats()
  assert.equal(stats.updates, 0)
  assert.equal(stats.checkpoints, 1)
  assert.ok(stats.latestCheckpointBytes > 0)

  const tailId = addSticky(doc, 'after checkpoint')
  await store.flush()
  stats = await store.stats()
  assert.equal(stats.updates, 1)
  await store.close()

  const reopened = await WorkspaceIndexedDB.open(workspaceId)
  const restored = createWorkspaceDoc(new Y.Doc())
  const report = await reopened.hydrate(restored.ydoc)
  assert.equal(report.checkpointLoaded, true)
  assert.equal(report.updatesApplied, 1)
  assert.equal(readCanvas(restored.root).elements.length, 21)
  assert.equal(readCanvas(restored.root).byId[tailId]?.content, 'after checkpoint')
  await reopened.close()
})

test('automatic compaction triggers at the threshold and keeps a bounded number of checkpoints', async () => {
  const workspaceId = freshId()
  const store = await WorkspaceIndexedDB.open(workspaceId, { flushDelayMs: 1, compactThreshold: 3 })
  const doc = createWorkspaceDoc(new Y.Doc())
  store.bind(doc.ydoc)
  for (let i = 0; i < 20; i++) {
    addSticky(doc, `n${i}`)
    await store.flush()
  }
  const stats = await store.stats()
  assert.ok(stats.checkpoints >= 1 && stats.checkpoints <= 3, `checkpoints: ${stats.checkpoints}`)
  assert.ok(stats.updates < 3)
  await store.close()

  const reopened = await WorkspaceIndexedDB.open(workspaceId)
  const restored = createWorkspaceDoc(new Y.Doc())
  await reopened.hydrate(restored.ydoc)
  assert.equal(readCanvas(restored.root).elements.length, 20)
  await reopened.close()
})

test('falls back to an older checkpoint when the newest one is corrupt', async () => {
  const workspaceId = freshId()
  const store = await WorkspaceIndexedDB.open(workspaceId, { flushDelayMs: 1, compactThreshold: 1000 })
  const doc = createWorkspaceDoc(new Y.Doc())
  store.bind(doc.ydoc)
  const firstId = addSticky(doc, 'safe')
  await store.flush()
  await store.compact(doc.ydoc)
  await store.close()

  // Write a corrupt newer checkpoint directly, the way a crashed or buggy writer might.
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(`lfkb-workspace:${workspaceId}`)
    request.onerror = () => reject(request.error ?? new Error('open failed'))
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(['checkpoints'], 'readwrite')
      tx.objectStore('checkpoints').add({
        recordVersion: 2,
        crdtSchemaVersion: 1,
        state: new Uint8Array([255, 1, 2, 3, 4, 5]),
        stateVector: new Uint8Array([0]),
        upToSeq: 0,
        createdAt: Date.now(),
        byteLength: 6,
      })
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => reject(tx.error ?? new Error('write failed'))
    }
  })

  const originalWarn = console.warn
  console.warn = () => {}
  try {
    const reopened = await WorkspaceIndexedDB.open(workspaceId)
    const restored = createWorkspaceDoc(new Y.Doc())
    const report = await reopened.hydrate(restored.ydoc)
    assert.equal(report.checkpointLoaded, true)
    assert.equal(readCanvas(restored.root).byId[firstId]?.content, 'safe')
    await reopened.close()
  } finally {
    console.warn = originalWarn
  }
})

test('hydration of a large document stays fast', async () => {
  const workspaceId = freshId()
  const store = await WorkspaceIndexedDB.open(workspaceId, { flushDelayMs: 1, compactThreshold: 1000 })
  const doc = createWorkspaceDoc(new Y.Doc())
  store.bind(doc.ydoc)
  doc.transact((root) => {
    for (let i = 0; i < 500; i++) {
      createElement(root, { kind: 'shape', shape: 'rect', x: i * 5, y: i * 3, width: 120, height: 80, fill: '#fff', stroke: '#000', content: `shape ${i}` }, 'tester')
    }
  })
  await store.flush()
  await store.compact(doc.ydoc)
  await store.close()

  const reopened = await WorkspaceIndexedDB.open(workspaceId)
  const restored = createWorkspaceDoc(new Y.Doc())
  const report = await reopened.hydrate(restored.ydoc)
  assert.equal(readCanvas(restored.root).elements.length, 500)
  // Generous bound for CI machines running fake-indexeddb; real browsers are well under 50 ms.
  assert.ok(report.durationMs < 250, `hydration took ${report.durationMs.toFixed(1)} ms`)
  await reopened.close()
})
