/**
 * Sync server: SQLite persistence + compaction, auth, and permission enforcement for viewers.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { createElement, readCanvas } from '../src/crdt/canvasModel'
import { createWorkspaceDoc } from '../src/crdt/workspaceSchema'
import { SqlitePersistence } from '../server/persistence'
import { signToken, verifyToken } from '../server/auth'
import { converged, createClient, startServer, waitFor, TEST_SECRET } from '../scripts/harness'

test('SQLite persistence appends updates and compacts them into one state blob', () => {
  const persistence = new SqlitePersistence(':memory:')
  const doc = createWorkspaceDoc(new Y.Doc())
  doc.ydoc.on('update', (update: Uint8Array) => persistence.appendUpdate('room-a', update))
  for (let i = 0; i < 10; i++) {
    doc.transact((root) => createElement(root, { kind: 'text', x: i, y: i, width: 100, height: 40, fontSize: 16, color: '#111', content: `t${i}` }, 'srv'))
  }
  assert.equal(persistence.pendingUpdateCount('room-a'), 10)

  const result = persistence.compact('room-a', doc.ydoc)
  assert.equal(result.foldedUpdates, 10)
  assert.equal(persistence.pendingUpdateCount('room-a'), 0)

  const loaded = persistence.load('room-a')
  assert.ok(loaded)
  const restored = createWorkspaceDoc(new Y.Doc())
  Y.applyUpdate(restored.ydoc, loaded)
  assert.equal(readCanvas(restored.root).elements.length, 10)
  assert.equal(persistence.load('missing-room'), null)
  persistence.close()
})

test('room tokens are signed, scoped to a room, and expire', () => {
  const token = signToken({ sub: 'u1', name: 'Ann', room: 'r1', role: 'editor', exp: Date.now() + 60_000 }, TEST_SECRET)
  const verified = verifyToken(token, TEST_SECRET)
  assert.ok(verified.ok && verified.claims.room === 'r1')
  assert.equal(verifyToken(token, 'wrong-secret').ok, false)
  assert.equal(verifyToken(`${token}x`, TEST_SECRET).ok, false)
  const expired = signToken({ sub: 'u1', name: 'Ann', room: 'r1', role: 'editor', exp: Date.now() - 1 }, TEST_SECRET)
  assert.equal(verifyToken(expired, TEST_SECRET).ok, false)
})

test('connections without a valid token are refused', { timeout: 10_000 }, async () => {
  const server = await startServer()
  try {
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${server.syncUrl}/room-x?token=forged`)
      ws.on('close', (closeCode) => resolve(closeCode))
      ws.on('error', () => {})
    })
    assert.equal(code, 4401)
  } finally {
    await server.close()
  }
})

test('a viewer write is rejected and compensated; editors never see it', { timeout: 20_000 }, async () => {
  const server = await startServer()
  const room = `perm-${Date.now().toString(36)}`
  const editor = await createClient(server, room, 'Editor')
  const viewer = await createClient(server, room, 'Viewer', 'viewer')
  try {
    // The UI never lets a viewer write, but a modified client could: the server must hold the line.
    const id = viewer.doc.transact((root) =>
      createElement(root, { kind: 'sticky', x: 0, y: 0, width: 100, height: 100, color: 'yellow', content: 'sneaky' }, 'viewer'),
    )
    assert.ok(viewer.canvas().byId[id])
    await waitFor('server compensates the viewer write', () => viewer.canvas().byId[id] === undefined)
    assert.ok(viewer.rollbackEvents.some((e) => e.reason === 'permission'))
    assert.equal(editor.canvas().byId[id], undefined)
    assert.ok(server.logs.some((line) => line.includes('REJECT permission')))
    assert.ok(server.logs.some((line) => line.includes('server compensated')))

    // Editor writes still flow normally afterwards.
    const ok = editor.rollback.run('create-element', {}, (root) =>
      createElement(root, { kind: 'sticky', x: 5, y: 5, width: 100, height: 100, color: 'green', content: 'legit' }, editor.user.id),
    ).result
    await waitFor('viewer receives the editor write', () => viewer.canvas().byId[ok]?.content === 'legit')
    await waitFor('replicas converge', () => converged(editor.doc.ydoc, viewer.doc.ydoc))
  } finally {
    editor.destroy()
    viewer.destroy()
    await server.close()
  }
})

test('room state survives a server restart via SQLite', { timeout: 20_000 }, async () => {
  const persistence = new SqlitePersistence(':memory:')
  const room = `restart-${Date.now().toString(36)}`
  const first = await startServer({ persistence })
  const writer = await createClient(first, room, 'Writer')
  const id = writer.rollback.run('create-element', {}, (root) =>
    createElement(root, { kind: 'sticky', x: 1, y: 2, width: 100, height: 100, color: 'blue', content: 'durable' }, writer.user.id),
  ).result
  await waitFor('write acknowledged', () => writer.rollback.getState().pending === 0)
  writer.destroy()
  await first.close()

  const second = await startServer({ persistence })
  const reader = await createClient(second, room, 'Reader')
  try {
    await waitFor('reader loads persisted state', () => reader.canvas().byId[id]?.content === 'durable')
    const stats = persistence.stats(room)
    assert.ok(stats.stateBytes + stats.pendingBytes > 0)
  } finally {
    reader.destroy()
    await second.close()
    persistence.close()
  }
})
