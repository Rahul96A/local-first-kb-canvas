/**
 * Schema invariants shared by the client (pre-commit checks) and the sync server (reconciliation).
 * Pure functions over a workspace root: no DOM, no Node APIs.
 */
import * as Y from 'yjs'
import type { Violation } from '../types/crdt'
import { CANVAS_LIMITS, parseElement } from './canvasModel'
import { isEmbedKey, metaGuards, parseEmbed } from './metaModel'
import { createWorkspaceDoc, type WorkspaceRoot } from './workspaceSchema'

const FIXED_META_KEYS = new Set(Object.keys(metaGuards))

export function validateWorkspace(root: WorkspaceRoot): Violation[] {
  const violations: Violation[] = []
  const kinds = new Map<string, string>()

  if (root.canvasNodes.size > CANVAS_LIMITS.maxElements) {
    violations.push({ code: 'element-limit', entityIds: [], message: `Canvas exceeds ${CANVAS_LIMITS.maxElements} elements` })
  }

  const connectors: Array<{ id: string; sourceId: string; targetId: string }> = []
  root.canvasNodes.forEach((value: unknown, key: string) => {
    const parsed = parseElement(key, value)
    if (!parsed.ok) {
      violations.push({ code: 'invalid-element', entityIds: [key], message: `Element ${key}: ${parsed.reason}` })
      return
    }
    kinds.set(key, parsed.element.kind)
    if (parsed.element.kind === 'connector') {
      connectors.push({ id: key, sourceId: parsed.element.sourceId, targetId: parsed.element.targetId })
    }
  })

  for (const connector of connectors) {
    for (const endpoint of [connector.sourceId, connector.targetId]) {
      const kind = kinds.get(endpoint)
      if (kind === undefined) {
        violations.push({
          code: 'dangling-connector',
          entityIds: [connector.id, endpoint],
          message: `Connector ${connector.id} references missing element ${endpoint}`,
        })
      } else if (kind === 'connector') {
        violations.push({
          code: 'dangling-connector',
          entityIds: [connector.id, endpoint],
          message: `Connector ${connector.id} cannot attach to another connector`,
        })
      }
    }
    if (connector.sourceId === connector.targetId) {
      violations.push({ code: 'dangling-connector', entityIds: [connector.id], message: `Connector ${connector.id} is a self-loop` })
    }
  }

  root.workspaceMeta.forEach((value: unknown, key: string) => {
    if (FIXED_META_KEYS.has(key)) {
      const guard = metaGuards[key as keyof typeof metaGuards]
      if (!guard(value)) violations.push({ code: 'invalid-meta', entityIds: [key], message: `workspaceMeta.${key} is invalid` })
      return
    }
    if (isEmbedKey(key)) {
      const embed = parseEmbed(key, value)
      if (embed === null) {
        violations.push({ code: 'invalid-meta', entityIds: [key], message: `Link record ${key} is malformed` })
      } else if (!kinds.has(embed.elementId)) {
        violations.push({
          code: 'dangling-embed',
          entityIds: [embed.id, embed.elementId],
          message: `Link ${embed.id} references missing element ${embed.elementId}`,
        })
      }
      return
    }
    violations.push({ code: 'invalid-meta', entityIds: [key], message: `Unknown workspaceMeta key "${key}"` })
  })

  return violations
}

export function validateYDoc(ydoc: Y.Doc): Violation[] {
  return validateWorkspace(createWorkspaceDoc(ydoc).root)
}

export function violationKey(violation: Violation): string {
  return `${violation.code}:${violation.entityIds.join(',')}`
}

/** Violations in `after` that were not already present in `baseline` (pre-existing problems never block edits). */
export function newViolations(baseline: ReadonlySet<string>, after: readonly Violation[]): Violation[] {
  return after.filter((v) => !baseline.has(violationKey(v)))
}

export function violationKeySet(violations: readonly Violation[]): Set<string> {
  return new Set(violations.map(violationKey))
}
