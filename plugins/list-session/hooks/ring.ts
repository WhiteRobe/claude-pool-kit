import type { Session } from '../types'

/** How a row Button's key starts; what follows is `:<generation>:<session id>`. */
export const ROW = 'row:'
/**
 * A row Button's key. The generation counts the times the plugin has drawn
 * the rows in another order, so that the drawing which does is the one that
 * brings the new keys, and nothing can be asked of the rows before it.
 */
export const rowKey = (generation: number, id: string): string => `${ROW}${generation}:${id}`

/** The session a focused element is a row of; empty for the controls and the engine's own stops. */
export const rowId = (element?: string): string => {
  if (!element?.startsWith(ROW)) return ''
  const rest = element.slice(ROW.length)
  return rest.slice(rest.indexOf(':') + 1)
}

/** One step of the arrow keys: the session the ring is on and the one it goes to. */
export type Step = { from: string; to: string }

/**
 * Where the ring's session sits among `sessions`: 0 until the ring has landed
 * on a row, the first row holding it from the start.
 */
export const ringAt = (sessions: readonly Session[], ringId: string): number =>
  Math.max(0, sessions.findIndex(s => s.id === ringId))

/** The session an arrow takes the ring to: one row that way, or the one it is on at the end of the list. */
export const stepped = (sessions: readonly Session[], ringId: string, by: number): Step => {
  const at = ringAt(sessions, ringId)
  const to = Math.min(sessions.length - 1, Math.max(0, at + Math.sign(by)))
  return { from: sessions[at]!.id, to: sessions[to]!.id }
}

/**
 * Where the ring goes when the session it is on is gone: `order` the rows as
 * they were ordered, `left` every session there still is. Onto the row that
 * took its place: the next one left, else the one before, else the first.
 */
export const seatAfter = (order: readonly string[], left: readonly string[], was: string): string => {
  const staying = new Set(left)
  const at = order.indexOf(was)
  const near =
    at < 0 ? undefined : order.slice(at + 1).find(id => staying.has(id)) ?? order.slice(0, at).reverse().find(id => staying.has(id))
  return near ?? left[0] ?? ''
}
