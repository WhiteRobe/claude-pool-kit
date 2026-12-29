import type { ModelInfo } from '../types'
import { groupByProvider, modelProvider, plainModelId, shortModelName } from './models'

const isSep = (ch: string) => ch === '/' || ch === ':' || ch === '-' || ch === '.' || ch === '_' || ch === ' '
const isDigit = (ch: string) => ch >= '0' && ch <= '9'
const isAlpha = (ch: string) => ch >= 'a' && ch <= 'z'

function isWordBoundary(target: string, index: number): boolean {
  if (index === 0) return true
  const prev = target[index - 1]!
  const curr = target[index]!
  if (isSep(prev)) return true
  // Transition between letter and digit (e.g. `v4`, `m4`, `5.4`) counts as a soft boundary.
  if ((isAlpha(prev) && isDigit(curr)) || (isDigit(prev) && isAlpha(curr))) return true
  return false
}

/**
 * Optimal subsequence score using DP so short abbreviations (`g4n`, `d21t`, `ds4`, `62a`)
 * pick word-boundary and consecutive matches rather than the earliest greedy letter.
 * Returns null if `token` is not a subsequence of `target`.
 */
function scoreSubsequence(token: string, target: string): number | null {
  const m = token.length
  const n = target.length
  if (m === 0) return 0
  if (m > n) return null

  // Quick existence check before allocating DP tables.
  let qi = 0
  for (let ti = 0; ti < n && qi < m; ti++) {
    if (target[ti] === token[qi]) qi++
  }
  if (qi < m) return null

  const NEG = -1e9
  // prevBest[j] = best score matching token[0..i-1] with token[i-1] aligned at target[j].
  let prev = new Array<number>(n).fill(NEG)

  for (let j = 0; j < n; j++) {
    if (target[j] === token[0]) {
      const boundary = isWordBoundary(target, j) ? 140 : 0
      prev[j] = 100 + boundary - j * 5
    }
  }

  for (let i = 1; i < m; i++) {
    const curr = new Array<number>(n).fill(NEG)
    const ch = token[i]!
    for (let j = i; j < n; j++) {
      if (target[j] !== ch) continue
      const boundary = isWordBoundary(target, j) ? 120 : 0
      let best = NEG
      for (let k = i - 1; k < j; k++) {
        const pk = prev[k]!
        if (pk <= NEG / 2) continue
        const gap = j - k - 1
        let transition: number
        if (gap === 0) {
          transition = 90 // consecutive match bonus
        } else if (gap === 1 && isSep(target[k + 1]!)) {
          transition = 45 // adjacent across a single separator (e.g. `5.4` -> `54`, `6.2-a` -> `62a`)
        } else {
          transition = -Math.min(gap * 4, 60)
        }
        const cand = pk + 40 + boundary + transition
        if (cand > best) best = cand
      }
      curr[j] = best
    }
    prev = curr
  }

  let maxScore = NEG
  for (let j = m - 1; j < n; j++) {
    if (prev[j]! > maxScore) maxScore = prev[j]!
  }
  if (maxScore <= NEG / 2) return null

  // Compact substring bonus: stripping separators matches `glm54`, `62a`, `m4`, etc.
  const compactTarget = target.replace(/[/:._\- ]+/g, '')
  const compactToken = token.replace(/[/:._\- ]+/g, '')
  let compactBonus = 0
  if (compactToken.length >= 2) {
    const idx = compactTarget.indexOf(compactToken)
    if (idx !== -1) {
      compactBonus = 800 - idx * 6
    }
  }

  return maxScore + compactBonus - target.length * 1.5
}

/**
 * Score a single lowercase query token against a lowercase target string.
 * Returns null when it does not match.
 */
export function scoreToken(rawToken: string, rawTarget: string): number | null {
  const token = rawToken.toLowerCase()
  const target = rawTarget.toLowerCase()
  if (!token) return 0
  if (token === target) return 10_000
  if (target.startsWith(token)) return 5_500 - target.length * 2

  // Evaluate all substring occurrences and keep the strongest boundary match.
  let bestSubstring = -1e9
  let pos = target.indexOf(token)
  while (pos !== -1) {
    const startBonus = isWordBoundary(target, pos) ? 600 : 0
    const endPos = pos + token.length
    const endBonus = endPos === target.length || isSep(target[endPos]!) ? 200 : 0
    const cand = 3_000 + startBonus + endBonus - pos * 8 - target.length * 2
    if (cand > bestSubstring) bestSubstring = cand
    pos = target.indexOf(token, pos + 1)
  }
  if (bestSubstring > -1e8) return bestSubstring

  return scoreSubsequence(token, target)
}

/**
 * Score a single token against a `ModelInfo`.
 * Prefers matching `shortModelName(id)` (without namespace / member prefix),
 * falling back to the full `id` only for exact or contiguous substring matches so
 * typing a namespace fragment does not match every namespaced model.
 */
function scoreModelToken(token: string, model: ModelInfo): number | null {
  const full = model.id.toLowerCase()
  const short = shortModelName(model.id).toLowerCase()

  if (token === full) return 10_500
  if (token === short) return 10_200

  const shortScore = scoreToken(token, short)
  const fullSubstringIdx = full.indexOf(token)

  if (shortScore !== null) {
    // Prefer matching the core model name over the namespace prefix.
    const boosted = shortScore + 50
    if (fullSubstringIdx !== -1) {
      const fullSub = 2_800 - fullSubstringIdx * 8 - full.length * 2
      return Math.max(boosted, fullSub)
    }
    return boosted
  }

  // `[provider]` is what the row shows, so typing it finds the row.
  if (modelProvider(model).toLowerCase().includes(token)) return 2_700 - full.length * 2

  // Only allow full-id fallback on contiguous substrings (e.g. `pool`, `pool/alice`).
  if (fullSubstringIdx !== -1) {
    const startBonus = isWordBoundary(full, fullSubstringIdx) ? 400 : 0
    return 2_600 + startBonus - fullSubstringIdx * 8 - full.length * 2
  }

  return null
}

/** Find an exact (case-insensitive) model by full id. */
export function findExactModel(
  models: readonly ModelInfo[],
  query: string,
): ModelInfo | undefined {
  const needle = query.trim().toLowerCase()
  if (!needle) return undefined
  return models.find(m => m.id.toLowerCase() === needle)
}

/**
 * Fuzzy-search models with case-insensitive, whitespace-tokenized AND matching.
 * - Empty query: returns all models, pinning `currentModel` first if present.
 * - Non-empty query: returns matched models sorted by descending relevance score.
 */
export function fuzzySearchModels(
  models: readonly ModelInfo[],
  query: string,
  currentModel?: string,
): ModelInfo[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  const currentLower = currentModel ? plainModelId(currentModel) : undefined

  if (tokens.length === 0) {
    const list = groupByProvider(models)
    if (!currentLower) return list
    const idx = list.findIndex(m => m.id.toLowerCase() === currentLower)
    if (idx > 0) {
      const [curr] = list.splice(idx, 1)
      list.unshift(curr!)
    }
    return list
  }

  const scored: { model: ModelInfo; score: number; index: number }[] = []

  for (let i = 0; i < models.length; i++) {
    const model = models[i]!
    let total = 0
    let matched = true
    for (const token of tokens) {
      const s = scoreModelToken(token, model)
      if (s === null) {
        matched = false
        break
      }
      total += s
    }
    if (matched) {
      scored.push({ model, score: total, index: i })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    // Tie-breaker: prefer current model, then original catalog order.
    const aCurr = currentLower && a.model.id.toLowerCase() === currentLower ? 1 : 0
    const bCurr = currentLower && b.model.id.toLowerCase() === currentLower ? 1 : 0
    if (bCurr !== aCurr) return bCurr - aCurr
    return a.index - b.index
  })

  return scored.map(entry => entry.model)
}
