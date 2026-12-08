/**
 * End-to-end: two clients edit offline, reconnect, and converge through the real sync server.
 * The same scenario backs `npm run simulate`, which prints a narrated walkthrough.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runOfflineConflictScenario } from '../scripts/offlineConflictScenario'

test('two offline clients with conflicting edits merge on reconnect', { timeout: 30_000 }, async () => {
  const result = await runOfflineConflictScenario()

  // Field-level merge on the same sticky: Alice's move + Bob's text and colour all survive.
  assert.deepEqual(result.sticky, { x: 520, y: 340, content: 'Rewritten by Bob', color: 'pink' })

  // Concurrent "bring to front" produced identical fractional keys; the id tie-break orders them
  // the same way on every replica.
  assert.deepEqual(result.layerOrderA, result.layerOrderB)
  assert.equal(result.layerOrderA.length, 2)

  // Character-level merge inside the same paragraph.
  assert.equal(result.paragraph, 'Bob: Shared paragraph — appended by Alice')

  // Invariant conflict: Alice deleted N, Bob connected to N → only Bob's connector is rolled back.
  assert.equal(result.deletedNodeSurvived, false)
  assert.equal(result.connectorSurvived, false)
  assert.deepEqual(result.rollbackLabels, ['Connect note → N'])
  assert.equal(result.violations, 0)

  assert.deepEqual(result.pendingAfter, { a: 0, b: 0 })
  assert.equal(result.serverConverged, true)
  assert.ok(result.serverLog.some((line) => line.includes('REJECT invariant')))
  assert.ok(result.serverLog.some((line) => line.includes('client reverted')))
})
