import type { ModelInfo } from '../types'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const positiveNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined

const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

/** Parsed parts of a model id that follows the gateway's naming convention. */
export type ModelIdParts = {
  /** Optional leading namespace, e.g. `pool` in `pool/alice:glm-5.4`. */
  namespace?: string
  /** Optional dedicated member prefix, e.g. `alice` in `pool/alice:glm-5.4`. */
  member?: string
  /** Bare model name, e.g. `glm-5.4`. */
  model: string
}

/**
 * Split a model id into optional namespace, optional dedicated member and the
 * bare model name. Both shapes are supported:
 *
 * - `<namespace>/<member>:<model>` -> `pool/alice:glm-5.4`
 * - `<member>:<model>`            -> `alice:glm-5.4`
 * - `<namespace>/<model>`         -> `pool/gpt-6.2-astra`
 * - `<model>`                     -> `gpt-6.2-astra`
 */
export function parseModelId(id: string): ModelIdParts {
  let rest = id.trim()
  let namespace: string | undefined
  const slash = rest.indexOf('/')
  if (slash > 0) {
    namespace = rest.slice(0, slash)
    rest = rest.slice(slash + 1)
  }

  let member: string | undefined
  const colon = rest.indexOf(':')
  if (colon > 0) {
    member = rest.slice(0, colon)
    rest = rest.slice(colon + 1)
  }

  return { namespace, member, model: rest || id.trim() }
}

/**
 * Compact display name: drop the namespace and the dedicated member prefix so
 * the list never repeats the full `pool/...` path. For example
 * `pool/alice:glm-5.4` becomes `glm-5.4` and the member is shown as `[alice]`.
 */
export function shortModelName(id: string): string {
  return parseModelId(id).model
}

/**
 * Dedicated member tag for a model, or `undefined` when it is shared.
 * `<prefix>/<member>:<model>` and `<member>:<model>` both yield `<member>`.
 */
export function modelTag(model: ModelInfo): string | undefined {
  const { namespace, member } = parseModelId(model.id)
  if (member) return member

  const owner = model.ownedBy?.trim()
  if (!owner) return undefined
  const lower = owner.toLowerCase()
  if (lower === 'pool' || lower === (namespace ?? '').toLowerCase()) return undefined
  return owner
}

/** Format a token count cleanly: e.g. 1048576 -> `1.0M`, 131072 -> `128k`, 800000 -> `800k`. */
export function formatTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return ''
  const binary = n % 1024 === 0
  if (n >= 1_000_000) {
    const base = binary ? 1_048_576 : 1_000_000
    return `${(n / base).toFixed(1)}M`
  }
  if (n >= 1_000) {
    const base = binary ? 1_024 : 1_000
    return `${Math.round(n / base)}k`
  }
  return String(n)
}

/** Format context window and max output tokens into a compact summary string. */
export function formatModelLimits(model: ModelInfo): string {
  const parts: string[] = []
  const ctx = formatTokens(model.contextWindow)
  const out = formatTokens(model.maxOutputTokens)
  if (ctx) parts.push(`${ctx} ctx`)
  if (out) parts.push(`${out} out`)
  return parts.join(' · ')
}

/** Build the gateway `/v1/models` endpoint and auth headers, or null when unconfigured. */
export function modelsEndpointOf(
  baseUrl: string | undefined,
  authToken: string | undefined,
  apiKey: string | undefined,
): { url: string; headers: Record<string, string> } | null {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) return null
  try {
    const parsed = new URL(base)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  } catch {
    return null
  }
  const url = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`
  const headers: Record<string, string> = { Accept: 'application/json' }
  const token = (authToken ?? '').trim()
  const key = (apiKey ?? '').trim()
  if (token) headers.Authorization = `Bearer ${token}`
  else if (key) headers['x-api-key'] = key
  return { url, headers }
}

/**
 * Parse a `/v1/models` JSON response into normalized `ModelInfo[]`.
 * Accepts a bare array or an object with a `data` / `models` array.
 * Returns null when the payload is invalid. An empty array is an authoritative empty catalog.
 */
export function parseModelsResponse(text: string): ModelInfo[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }

  let items: unknown[] | null = null
  if (Array.isArray(raw)) items = raw
  else if (isRecord(raw) && Array.isArray(raw.data)) items = raw.data
  else if (isRecord(raw) && Array.isArray(raw.models)) items = raw.models

  if (!items) return null

  const seen = new Set<string>()
  const parsed: ModelInfo[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    const id = nonEmptyString(item.id)
    if (!id) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const contextWindow =
      positiveNumber(item.context_window) ??
      positiveNumber(item.contextWindow) ??
      positiveNumber(item.context_length) ??
      positiveNumber(item.input_token_limit)
    const maxOutputTokens =
      positiveNumber(item.max_output_tokens) ??
      positiveNumber(item.maxOutputTokens) ??
      positiveNumber(item.max_tokens) ??
      positiveNumber(item.output_token_limit)
    const ownedBy =
      nonEmptyString(item.owned_by) ??
      nonEmptyString(item.ownedBy) ??
      nonEmptyString(item.provider) ??
      parseModelId(id).member

    parsed.push({ id, contextWindow, maxOutputTokens, ownedBy })
  }

  return items.length === 0 || parsed.length > 0 ? parsed : null
}

/**
 * Parse model ids listed under `modelPicker.options` in the local pool settings
 * file (by default `~/.claude/settings.pool.json`). This is both a local
 * configuration source and the offline fallback when the gateway is unreachable.
 */
export function parseSettingsPoolModels(text: string): ModelInfo[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(raw) || !isRecord(raw.modelPicker) || !Array.isArray(raw.modelPicker.options)) {
    return []
  }

  const seen = new Set<string>()
  const list: ModelInfo[] = []
  for (const opt of raw.modelPicker.options) {
    if (!isRecord(opt)) continue
    const id = nonEmptyString(opt.model) ?? nonEmptyString(opt.id)
    if (!id) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const contextWindow =
      positiveNumber(opt.context_window) ??
      positiveNumber(opt.contextWindow) ??
      positiveNumber(opt.input_token_limit)
    const maxOutputTokens =
      positiveNumber(opt.max_output_tokens) ??
      positiveNumber(opt.maxOutputTokens) ??
      positiveNumber(opt.output_token_limit)
    const ownedBy =
      nonEmptyString(opt.owned_by) ?? nonEmptyString(opt.ownedBy) ?? parseModelId(id).member

    list.push({ id, contextWindow, maxOutputTokens, ownedBy })
  }
  return list
}

/** Keep only primary IDs in their original order. Secondary supplies missing metadata. */
export function mergeModels(
  primary: readonly ModelInfo[],
  secondary: readonly ModelInfo[],
): ModelInfo[] {
  const byId = new Map<string, ModelInfo>()
  const order: string[] = []

  const add = (m: ModelInfo) => {
    const key = m.id.toLowerCase()
    const existing = byId.get(key)
    if (!existing) {
      byId.set(key, { ...m })
      order.push(key)
    } else {
      byId.set(key, {
        id: existing.id,
        contextWindow: existing.contextWindow ?? m.contextWindow,
        maxOutputTokens: existing.maxOutputTokens ?? m.maxOutputTokens,
        ownedBy: existing.ownedBy ?? m.ownedBy,
      })
    }
  }

  for (const m of primary) add(m)
  for (const m of secondary) {
    if (byId.has(m.id.toLowerCase())) add(m)
  }

  return order.map(k => byId.get(k)!)
}
