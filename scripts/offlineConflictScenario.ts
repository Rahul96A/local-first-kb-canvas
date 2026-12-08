/**
 * Two clients go offline, make conflicting edits, and reconnect one after the other.
 *
 *  1. Same sticky note: A moves it, B rewrites its text and recolours it → field-level merge.
 *  2. Layer order: A and B both "bring to front" different shapes from the same starting order →
 *     identical fractional keys, deterministic id tie-break, same order on every replica.
 *  3. Same paragraph: A appends, B prepends → character-level merge in the Y.XmlFragment.
 *  4. Invariant conflict: A deletes node N, B draws a connector to N. A syncs first; B's update is
 *     rejected by the server (dangling connector), B reverts ONLY that action, everything else of
 *     B's offline session is kept.
 */
import * as Y from 'yjs'
import {
  bringToFront,
  createConnector,
  createElement,
  deleteElements,
  moveElements,
  setElementContent,
  updateElement,
} from '../src/crdt/canvasModel'
import {
  converged,
  createClient,
  firstParagraphText,
  startServer,
  violationsOf,
  waitFor,
  type HarnessClient,
  type HarnessServer,
} from './harness'

export interface ScenarioResult {
  readonly sticky: { x: number; y: number; content: string; color: string }
  readonly layerOrderA: readonly string[]
  readonly layerOrderB: readonly string[]
  readonly paragraph: string
  readonly connectorSurvived: boolean
  readonly deletedNodeSurvived: boolean
  readonly violations: number
  readonly rollbackLabels: readonly string[]
  readonly pendingAfter: { a: number; b: number }
  readonly serverConverged: boolean
  readonly serverLog: readonly string[]
}

export type ScenarioLogger = (line: string) => void

export async function runOfflineConflictScenario(log: ScenarioLogger = () => {}, verboseServer = false): Promise<ScenarioResult> {
  const room = `scenario-${Date.now().toString(36)}`
  const server: HarnessServer = await startServer({ verbose: verboseServer })
  let a: HarnessClient | null = null
  let b: HarnessClient | null = null
  try {
    a = await createClient(server, room, 'Alice')
    b = await createClient(server, room, 'Bob')
    const alice = a
    const bob = b
    log('Both clients connected and synced.')

    // ── Seed shared state online ───────────────────────────────────────────
    const ids = alice.rollback.run('create-element', { label: 'Seed board' }, (root) => {
      const sticky = createElement(root, { kind: 'sticky', x: 100, y: 100, width: 200, height: 160, color: 'yellow', content: 'Original note' }, alice.user.id)
      const r1 = createElement(root, { kind: 'shape', shape: 'rect', x: 400, y: 100, width: 120, height: 80, fill: '#dbeafe', stroke: '#2563eb', content: 'R1' }, alice.user.id)
      const r2 = createElement(root, { kind: 'shape', shape: 'ellipse', x: 400, y: 260, width: 120, height: 80, fill: '#dcfce7', stroke: '#16a34a', content: 'R2' }, alice.user.id)
      const node = createElement(root, { kind: 'shape', shape: 'diamond', x: 700, y: 100, width: 120, height: 120, fill: '#fee2e2', stroke: '#dc2626', content: 'N' }, alice.user.id)
      const paragraph = new Y.XmlElement('paragraph')
      paragraph.insert(0, [new Y.XmlText('Shared paragraph')])
      root.docBlocks.insert(0, [paragraph])
      return { sticky, r1, r2, node }
    }).result
    await waitFor('Bob receives the seeded board', () => bob.canvas().byId[ids.node] !== undefined && firstParagraphText(bob.doc) === 'Shared paragraph')
    await waitFor('seed acknowledged', () => alice.rollback.getState().pending === 0)
    log(`Seeded sticky ${ids.sticky}, shapes R1/R2, node N=${ids.node} and one paragraph.`)

    // ── Both go offline ────────────────────────────────────────────────────
    alice.goOffline()
    bob.goOffline()
    await waitFor('both offline', () => alice.connection.getSnapshot().status === 'offline' && bob.connection.getSnapshot().status === 'offline')
    log('Both clients are offline (status: "Offline - Saving Locally").')

    // Alice: move sticky, bring R1 to front, delete N, append to paragraph.
    alice.rollback.run('move-elements', { entityIds: [ids.sticky] }, (root) =>
      moveElements(root, new Map([[ids.sticky, { x: 520, y: 340 }]]), alice.user.id),
    )
    alice.rollback.run('reorder', { entityIds: [ids.r1] }, (root) => bringToFront(root, [ids.r1], alice.user.id))
    alice.rollback.run('delete-elements', { entityIds: [ids.node] }, (root) => deleteElements(root, [ids.node]))
    alice.doc.transact((root) => {
      const text = (root.docBlocks.get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(text.length, ' — appended by Alice')
    })
    log('Alice (offline): moved the sticky, brought R1 to front, deleted N, appended to the paragraph.')

    // Bob: edit sticky text + colour, bring R2 to front, connect sticky → N, prepend to paragraph.
    bob.rollback.run('edit-content', { entityIds: [ids.sticky] }, (root) => setElementContent(root, ids.sticky, 'Rewritten by Bob', bob.user.id))
    bob.rollback.run('update-element', { entityIds: [ids.sticky] }, (root) => updateElement(root, ids.sticky, { color: 'pink' }, bob.user.id))
    bob.rollback.run('reorder', { entityIds: [ids.r2] }, (root) => bringToFront(root, [ids.r2], bob.user.id))
    const connector = bob.rollback.run('connect', { label: 'Connect note → N', entityIds: [ids.sticky, ids.node] }, (root) => {
      const id = createConnector(root, ids.sticky, ids.node, bob.user.id)
      return id
    }).result
    bob.doc.transact((root) => {
      const text = (root.docBlocks.get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(0, 'Bob: ')
    })
    log(`Bob (offline): rewrote + recoloured the sticky, brought R2 to front, connected sticky → N (${connector}), prepended to the paragraph.`)

    // ── Reconnect: Alice first, then Bob ───────────────────────────────────
    alice.goOnline()
    await waitFor('Alice reconciled', () => alice.connection.getSnapshot().status === 'synced')
    log('Alice reconnected; her offline edits were accepted (ACK).')

    bob.goOnline()
    await waitFor('Bob rolled back the dangling connector', () => bob.rollbackEvents.some((e) => e.outcome === 'reverted'))
    log(`Server rejected Bob's sync (dangling connector); Bob reverted: ${bob.rollbackEvents.map((e) => `"${e.label}" (${e.outcome})`).join(', ')}.`)
    await waitFor('Bob synced', () => bob.connection.getSnapshot().status === 'synced')
    await waitFor('replicas converge', () => converged(alice.doc.ydoc, bob.doc.ydoc))
    const serverRoom = server.server.getRoom(room)
    const serverConverged = serverRoom !== undefined && converged(serverRoom.doc, alice.doc.ydoc)
    log('Both replicas converged.')

    const stickyA = alice.canvas().byId[ids.sticky]
    const sticky = stickyA?.kind === 'sticky' ? stickyA : null
    if (sticky === null) throw new Error('Sticky note disappeared')
    const order = (client: HarnessClient): string[] =>
      client.canvas().elements.filter((e) => e.id === ids.r1 || e.id === ids.r2).map((e) => (e.id === ids.r1 ? 'R1' : 'R2'))

    return {
      sticky: { x: sticky.x, y: sticky.y, content: sticky.content, color: sticky.color },
      layerOrderA: order(alice),
      layerOrderB: order(bob),
      paragraph: firstParagraphText(alice.doc),
      connectorSurvived: alice.canvas().byId[connector] !== undefined || bob.canvas().byId[connector] !== undefined,
      deletedNodeSurvived: alice.canvas().byId[ids.node] !== undefined,
      violations: violationsOf(alice.doc) + violationsOf(bob.doc),
      rollbackLabels: bob.rollbackEvents.map((e) => e.label),
      pendingAfter: { a: alice.rollback.getState().pending, b: bob.rollback.getState().pending },
      serverConverged,
      serverLog: [...server.logs],
    }
  } finally {
    a?.destroy()
    b?.destroy()
    await server.close()
  }
}
