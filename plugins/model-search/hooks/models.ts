import type { ModelInfo } from '../types'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const positiveNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined

const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

const VARIANT = /^(free|batch|flex|nitro|floor|extended|thinking|online|exacto|beta|latest|\d+(\.\d+)?[bk])$/i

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
  // `vendor/model:free` and `qwen3:8b` end in a variant, not in a member's model.
  if (colon > 0 && !rest.slice(0, colon).includes('/') && !VARIANT.test(rest.slice(colon + 1))) {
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

/** Provider name of an entry any member's key may be given: `pool/<model>`. */
export const SHARED_PROVIDER = '共享'
/** Provider name of a gateway routing group: `group/<id>`. */
export const GROUP_PROVIDER = '路由组'

/**
 * Who a row belongs to, drawn as `[provider] model`. Read from the id, which is
 * what the gateway routes on:
 *
 * - `pool/alice:glm-5.4`          -> `alice`
 * - `pool/gpt-6.2-astra`          -> `共享`
 * - `group/auto`                  -> `路由组`
 * - `openrouter/openai/gpt-6-sol` -> `openrouter`
 *
 * `owned_by` is only asked for an id with no prefix: for a pooled model a
 * gateway may report whichever node is listed first (`peer-…`), which says
 * nothing about who serves the request.
 */
export function modelProvider(model: ModelInfo): string {
  const { namespace, member } = parseModelId(model.id)
  if (member) return member
  const ns = namespace?.toLowerCase()
  if (ns === 'pool') return SHARED_PROVIDER
  if (ns === 'group') return GROUP_PROVIDER
  if (namespace) return namespace
  const owner = model.ownedBy?.trim()
  return owner && !/^peer-/i.test(owner) && owner.toLowerCase() !== 'pool' ? owner : SHARED_PROVIDER
}

/** A model id without the `[1m]` suffix Claude Code keeps to itself, for comparing with a catalog id. */
export const plainModelId = (id: string): string => id.trim().replace(/\[[^\]]*\]$/, '').toLowerCase()

/** Rows of one provider together, providers in the order the gateway first names them. */
export function groupByProvider(models: readonly ModelInfo[]): ModelInfo[] {
  const groups = new Map<string, ModelInfo[]>()
  for (const model of models) {
    const key = modelProvider(model)
    const list = groups.get(key)
    if (list) list.push(model)
    else groups.set(key, [model])
  }
  return [...groups.values()].flat()
}

/** Format a token count cleanly: e.g. 1048576 -> `1.0M`, 131072 -> `128k`, 800000 -> `800k`. */
export function formatTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return ''
  // 128000 divides by both; a round thousand is meant as one.
  const binary = n % 1024 === 0 && n % 1000 !== 0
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

// ─── One catalog per endpoint ────────────────────────────────────────────────

/** FNV-1a, enough to tell endpoints apart in a file name without writing the key down. */
function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

/**
 * Identity of a catalog: the address and the key. Two keys on one address may
 * see different models, so neither may borrow the other's list.
 */
export function endpointKey(endpoint: { url: string; headers: Record<string, string> }): string {
  return shortHash(`${endpoint.url}\n${endpoint.headers.Authorization ?? endpoint.headers['x-api-key'] ?? ''}`)
}

/** Where the last list an endpoint returned is kept, for when it cannot be reached. */
export function catalogCachePath(home: string | undefined, key: string): string | undefined {
  const base = home?.trim().replace(/\/+$/, '')
  return base ? `${base}/.claude/cache/model-search/catalog-${key}.json` : undefined
}

const hostOf = (url: string | undefined): string | undefined => {
  try {
    return new URL((url ?? '').trim()).host.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Whether a local settings file describes the endpoint this session talks to.
 * Its `env` names an address and a key; a file for another gateway must lend
 * neither its model list nor its rates. The scheme is not compared, since a
 * launcher may upgrade it. A file that names neither is taken as it is.
 */
export function settingsMatchEndpoint(
  text: string,
  baseUrl: string | undefined,
  token: string | undefined,
): boolean {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return false
  }
  const env = isRecord(raw) && isRecord(raw.env) ? raw.env : {}
  const fileUrl = nonEmptyString(env.ANTHROPIC_BASE_URL)
  const fileToken = nonEmptyString(env.ANTHROPIC_AUTH_TOKEN) ?? nonEmptyString(env.ANTHROPIC_API_KEY)
  if (fileUrl && hostOf(fileUrl) !== hostOf(baseUrl)) return false
  if (fileToken && token?.trim() && fileToken !== token.trim()) return false
  return true
}
