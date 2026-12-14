import type { Selection } from '../types'

/**
 * Selection and windowing for the `/model` pane.
 *
 * The pane owns its selection instead of leaning on the engine's focus ring:
 * the ring stays on the search `Input` (so typing always filters) and the
 * arrows, which the engine hands to the plugin as `ui.focus` / `ui.scroll`,
 * move the selection drawn here.
 *
 * Everything in this module is pure so it can be unit tested.
 */

export type { Selection }

export const EMPTY_SELECTION: Selection = { index: 0, start: 0 }

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi)

/**
 * Clamp a selection into a list of `total` matches drawn `windowSize` at a
 * time, moving the window just far enough to keep the selected row in it.
 */
export function normalizeSelection(
  selection: Selection,
  total: number,
  windowSize: number,
): Selection {
  if (total <= 0) return EMPTY_SELECTION
  const size = Math.max(1, Math.floor(windowSize) || 1)
  const index = clamp(Math.floor(selection.index) || 0, 0, total - 1)
  const maxStart = Math.max(0, total - size)
  let start = clamp(Math.floor(selection.start) || 0, 0, maxStart)
  if (index < start) start = index
  else if (index >= start + size) start = Math.min(maxStart, index - size + 1)
  return { index, start }
}

/** Move the selection `by` rows (negative toward the top), keeping it in the window. */
export function moveSelection(
  selection: Selection,
  by: number,
  total: number,
  windowSize: number,
): Selection {
  if (total <= 0) return EMPTY_SELECTION
  const step = Number.isFinite(by) ? Math.trunc(by) : 0
  return normalizeSelection({ index: selection.index + step, start: selection.start }, total, windowSize)
}

/**
 * Which way a ring move went, told from the row the engine proposed while the
 * ring sat on the search `Input`: it offers the first drawn row for a forward
 * move (Down / Tab) and the last drawn row, or one of its own stops, for a
 * backward one (Up / Shift+Tab).
 *
 * `0` means the offer says nothing about direction: a click on a middle row or
 * on the field itself, which must leave the selection alone.
 */
export function directionForProposal(proposedIndex: number, drawnCount: number): 1 | -1 | 0 {
  if (drawnCount <= 0 || proposedIndex < 0) return 0
  if (drawnCount === 1) return 1
  if (proposedIndex === 0) return 1
  if (proposedIndex === drawnCount - 1) return -1
  return 0
}

/** Cells a string takes on a terminal: wide CJK glyphs count two, combining marks none. */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20) continue
    // Combining marks and zero-width joiners take no cell.
    if (
      (code >= 0x0300 && code <= 0x036f) ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0xfeff
    ) {
      continue
    }
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff) ||
      (code >= 0x20000 && code <= 0x3fffd)
    width += wide ? 2 : 1
  }
  return width
}

/** Cut `text` to `max` cells, ending in an ellipsis when it was cut. */
export function truncateToWidth(text: string, max: number): string {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  let out = ''
  let width = 0
  for (const ch of text) {
    const w = displayWidth(ch)
    if (width + w > max - 1) break
    out += ch
    width += w
  }
  return `${out}…`
}

/** One piece of a model row: its text and how it is styled. */
export type RowPart = {
  text: string
  /** Dropped, last first, when the row would not fit on one line. */
  droppable?: boolean
  color?: 'claude' | 'success'
  dim?: boolean
  weight?: 'regular' | 'semibold'
}

/**
 * Keep a model row on one terminal line: drop the optional tail (tag, then
 * limits) and, if it still does not fit, cut the last part that is left.
 * Wrapped rows double the pane's height, which is what made the engine take
 * the arrow keys for scrolling.
 */
export function fitRowParts(parts: readonly RowPart[], max: number): RowPart[] {
  const kept = parts.map(part => ({ ...part }))
  const width = (list: readonly RowPart[]) => list.reduce((sum, part) => sum + displayWidth(part.text), 0)

  while (width(kept) > max) {
    const last = kept[kept.length - 1]
    if (!last || !last.droppable) break
    kept.pop()
  }

  if (width(kept) <= max) return kept

  const lastIndex = kept.length - 1
  if (lastIndex < 0) return kept
  const head = width(kept.slice(0, lastIndex))
  kept[lastIndex] = { ...kept[lastIndex]!, text: truncateToWidth(kept[lastIndex]!.text, max - head) }
  return kept
}
