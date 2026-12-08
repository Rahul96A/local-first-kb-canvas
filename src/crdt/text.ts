import type * as Y from 'yjs'

/**
 * Applies `next` to a Y.Text as a minimal single-region splice (common prefix/suffix diff).
 * Keeps concurrent edits elsewhere in the text intact, unlike `delete(0, len) + insert(0, next)`.
 */
export function applyTextDiff(ytext: Y.Text, next: string): void {
  const prev = ytext.toString()
  if (prev === next) return

  let start = 0
  const minLen = Math.min(prev.length, next.length)
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) start++
  // Never split a UTF-16 surrogate pair at the start of the changed region.
  if (start > 0 && isHighSurrogate(prev.charCodeAt(start - 1))) start--

  let prevEnd = prev.length
  let nextEnd = next.length
  while (prevEnd > start && nextEnd > start && prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)) {
    prevEnd--
    nextEnd--
  }
  // …nor at its end.
  if (prevEnd < prev.length && isLowSurrogate(prev.charCodeAt(prevEnd))) {
    prevEnd++
    nextEnd++
  }

  if (prevEnd > start) ytext.delete(start, prevEnd - start)
  if (nextEnd > start) ytext.insert(start, next.slice(start, nextEnd))
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
