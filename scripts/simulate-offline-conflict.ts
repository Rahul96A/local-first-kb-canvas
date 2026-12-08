/**
 * `npm run simulate` — narrates the two-offline-clients scenario against a real in-process server.
 */
import { runOfflineConflictScenario } from './offlineConflictScenario'

const check = (label: string, ok: boolean): boolean => {
  console.log(`  ${ok ? '✔' : '✘'} ${label}`)
  return ok
}

console.log('\nSimulating two offline clients with conflicting edits\n')
const result = await runOfflineConflictScenario((line) => console.log(`• ${line}`), process.argv.includes('--verbose'))

console.log('\nMerged result')
console.log(`  sticky     x=${result.sticky.x} y=${result.sticky.y} color=${result.sticky.color} text="${result.sticky.content}"`)
console.log(`  layers     Alice sees [${result.layerOrderA.join(', ')}]  Bob sees [${result.layerOrderB.join(', ')}]`)
console.log(`  paragraph  "${result.paragraph}"`)

console.log('\nChecks')
const checks = [
  check("Alice's move and Bob's text/colour edit both survived (field-level merge)", result.sticky.x === 520 && result.sticky.y === 340 && result.sticky.content === 'Rewritten by Bob' && result.sticky.color === 'pink'),
  check('Concurrent bring-to-front produced the same layer order everywhere', result.layerOrderA.join() === result.layerOrderB.join()),
  check('Both paragraph edits merged', result.paragraph === 'Bob: Shared paragraph — appended by Alice'),
  check('Dangling connector rejected by the server and rolled back on Bob', !result.connectorSurvived && result.rollbackLabels.includes('Connect note → N')),
  check('Deleted node stayed deleted', !result.deletedNodeSurvived),
  check('No schema violations on any replica', result.violations === 0),
  check('No pending optimistic actions left', result.pendingAfter.a === 0 && result.pendingAfter.b === 0),
  check('Server state converged with the clients', result.serverConverged),
]

if (checks.every(Boolean)) {
  console.log('\nAll checks passed.\n')
  process.exit(0)
} else {
  console.log('\nServer log:')
  for (const line of result.serverLog) console.log(`  ${line}`)
  process.exit(1)
}
