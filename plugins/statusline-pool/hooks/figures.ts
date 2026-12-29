// The status line's figures as plain functions: colors, bars, labels and
// per-model generation speed. Nothing here touches `$`.

import type { TurnStepChunk } from 'claude-code'

import type { Step } from '../types'

// ─── Colors ──────────────────────────────────────────────────────────────────

export const GRAY = '#8c8c8c'
export const WHITE = '#dcdcdc'
export const LBLUE = '#64b4ff'
export const TRACK = '#484854' // the unfilled part of a bar
export const RED = '#c83737' // the gradient's end: nothing left

type Rgb = readonly [number, number, number]

// Low usage is a near-white cool gray (unobtrusive); rising usage deepens
// through amber and orange to red (alarming).
const GRADIENT: readonly (readonly [number, Rgb])[] = [
  [0.0, [200, 205, 215]],
  [0.45, [175, 170, 150]],
  [0.7, [205, 150, 70]],
  [0.88, [210, 105, 50]],
  [1.0, [200, 55, 55]],
]

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const hex = (rgb: readonly number[]) => '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('')

export function colorForPct(pct: number): string {
  const p = clamp(pct, 0, 100) / 100
  for (let i = 0; i < GRADIENT.length - 1; i++) {
    const [s0, c0] = GRADIENT[i]!
    const [s1, c1] = GRADIENT[i + 1]!
    if (p <= s1) {
      const t = s1 > s0 ? (p - s0) / (s1 - s0) : 0
      return hex(c0.map((c, k) => c + (c1[k]! - c) * t))
    }
  }
  return hex(GRADIENT[GRADIENT.length - 1]![1])
}

// ─── Bars and labels ─────────────────────────────────────────────────────────

/**
 * A bar of `width` cells, rounded to whole cells: solid █, then a dotted ░
 * track. The percentage beside the bar is exact.
 */
export function bar(pct: number, width: number): { filled: string; track: string } {
  const full = Math.round((clamp(pct, 0, 100) / 100) * width)
  return { filled: '█'.repeat(full), track: '░'.repeat(width - full) }
}

/**
 * Compact token count: 92345 -> '92k', 131072 -> '128k', 128000 -> '128k',
 * 1048576 -> '1.0M', 1500000 -> '1.5M'.
 */
export function fmtK(n: number): string {
  const binary = n % 1_024 === 0 && n % 1_000 !== 0
  if (binary) {
    if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)}M`
    return `${Math.round(n / 1_024)}k`
  }
  const k = Math.round(n / 1_000)
  if (k >= 1_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${k}k`
  return String(Math.round(n))
}

const WIDE =
  /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation}/u
const ZERO = /[\p{Mn}\p{Me}\u{200B}-\u{200D}\u{2060}\u{FE00}-\u{FE0F}\u{FEFF}]/u
export const columns = (text: string) =>
  [...text].reduce((n, ch) => n + (ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1), 0)

/** Columns a model name may take on the status line. */
export const MODEL_COLUMNS = 24

/** `text` cut to `max` columns, an ellipsis taking the last one when it is cut. */
export function cut(text: string, max: number): string {
  if (columns(text) <= max) return text
  let kept = ''
  for (const ch of text) {
    if (columns(kept + ch) > max - 1) break
    kept += ch
  }
  return `${kept}…`
}

/** Normalize a model id for matching across `session.model()` and `usage.model`. */
export function normalizeModelId(id: string): string {
  return id.trim().replace(/\[[^\]]*\]$/, '').replace(/^pool\//i, '').toLowerCase()
}

/**
 * Strip an optional `pool/` prefix; format standard Claude ids cleanly;
 * truncate to MODEL_COLUMNS (24) in `short` mode.
 */
export function modelLabel(id: string, short = false): string {
  const stripped = id.trim().replace(/^pool\//i, '')
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(stripped)
  const family = m?.[1]
  if (!m || !family) {
    if (!short) return stripped
    // `openrouter/openai/gpt-6-sol`: the provider and the model matter in 24 columns, the vendor between them does not.
    const parts = stripped.replace(/\[[^\]]*\]$/, '').split('/')
    return cut(parts.length > 2 ? `${parts[0]}/${parts[parts.length - 1]}` : parts.join('/'), MODEL_COLUMNS)
  }
  const name = `${family[0]!.toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  return m[4] ? `${name}${short ? ' 1M' : ' (1M context)'}` : name
}

/** When a window resets, local time: 'HH:MM' within a day of `now`, 'MM-DD' past it; '' when unknown. */
export function resetText(at: number | null, now: number): string {
  if (at === null) return ''
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return at - now < 24 * 3_600_000 ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ─── Generation speed ────────────────────────────────────────────────────────

export const SPEED_WINDOW = 10

/**
 * True for a chunk of generated content: the only kind a token's arrival can
 * be read from. An `engine` chunk (the envelope, a block's start and end, a
 * retry marker) says nothing about when the model began to answer, and
 * neither does the `stop`.
 */
export function isContent(chunk: TurnStepChunk): boolean {
  return chunk.kind === 'text' || chunk.kind === 'thinking' || chunk.kind === 'tool' || chunk.kind === 'input'
}

/**
 * Output tokens per second and median TTFT in seconds over the newest requests
 * for `currentModel` (or the latest step's model when omitted), or null when
 * none is timed for that model.
 */
export function speedOf(steps: readonly Step[], currentModel?: string): { tps: number; ttft: number } | null {
  let target: string | undefined
  if (currentModel && currentModel.trim()) {
    target = normalizeModelId(currentModel)
  } else {
    const last = steps[steps.length - 1]
    if (!last) return null
    target = normalizeModelId(last.model)
  }
  const recent = steps.filter(s => normalizeModelId(s.model) === target).slice(-SPEED_WINDOW)
  const gen = recent.reduce((n, s) => n + s.gen, 0)
  if (gen <= 0) return null
  const out = recent.reduce((n, s) => n + s.out, 0)
  const ttfts = recent.map(s => s.ttft).sort((a, b) => a - b)
  const mid = Math.floor(ttfts.length / 2)
  const ttft = ttfts.length % 2 ? ttfts[mid]! : (ttfts[mid - 1]! + ttfts[mid]!) / 2
  return { tps: (out / gen) * 1000, ttft: ttft / 1000 }
}
