// Custom gateway detection and dynamic `/v1/models` catalog parsing.
// Ships with zero hard-coded model lists; falls back to the engine's reported
// `usage.context.window` until `/v1/models` returns. Nothing here touches `$`.

import type { ModelMeta } from '../types'

const OFFICIAL_ANTHROPIC_HOST = 'api.anthropic.com'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const positiveFinite = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * True when `ANTHROPIC_BASE_URL` points at a custom gateway that should
 * activate `statusline-pool`:
 * - When `allowedHosts` (`STATUSLINE_POOL_HOSTS`, comma/whitespace-separated
 *   hostnames or hostname substrings) is non-empty, the URL's hostname must
 *   match at least one entry.
 * - Otherwise, any valid `http:` / `https:` URL whose hostname is not
 *   `api.anthropic.com` activates the plugin.
 */
export function isCustomGateway(baseUrl: string | undefined, allowedHosts?: string | undefined): boolean {
  const raw = (baseUrl ?? '').trim()
  if (!raw) return false
  let host: string
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    host = parsed.hostname.toLowerCase()
  } catch {
    return false
  }
  if (!host) return false

  const patterns = (allowedHosts ?? '')
    .split(/[,\s]+/)
    .map(p => p.trim().toLowerCase())
    .filter(Boolean)

  if (patterns.length > 0) {
    return patterns.some(p => host.includes(p))
  }
  return host !== OFFICIAL_ANTHROPIC_HOST
}

/** Request descriptor for `<baseUrl>/v1/models`, or null outside an active gateway / without a token. */
export function modelsRequestOf(
  baseUrl: string | undefined,
  authToken: string | undefined,
  apiKey?: string | undefined,
  allowedHosts?: string | undefined,
): { url: string; headers: Record<string, string> } | null {
  if (!isCustomGateway(baseUrl, allowedHosts)) return null
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '')
  const url = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`
  const token = (authToken ?? '').trim() || (apiKey ?? '').trim()
  if (!token) return null
  return {
    url,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  }
}

/** Parse a `/v1/models` JSON response into a map keyed by model id, or null if unusable. */
export function parseModelsResponse(payload: unknown): Record<string, ModelMeta> | null {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : isRecord(payload) && Array.isArray(payload.models)
        ? payload.models
        : null
  if (!list) return null

  const out: Record<string, ModelMeta> = {}
  let count = 0
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) continue
    const contextWindow =
      positiveFinite(item.context_window) ??
      positiveFinite(item.contextWindow) ??
      positiveFinite(item.max_context_tokens) ??
      positiveFinite(item.context_length) ??
      positiveFinite(item.input_token_limit)
    if (contextWindow === undefined) continue
    const maxOutputTokens =
      positiveFinite(item.max_output_tokens) ??
      positiveFinite(item.maxOutputTokens) ??
      positiveFinite(item.max_tokens) ??
      positiveFinite(item.output_token_limit)
    const ownedBy =
      typeof item.owned_by === 'string' && item.owned_by.trim()
        ? item.owned_by.trim()
        : typeof item.ownedBy === 'string' && item.ownedBy.trim()
          ? item.ownedBy.trim()
          : undefined
    out[id] = {
      id,
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(ownedBy !== undefined ? { ownedBy } : {}),
    }
    count++
  }
  return count > 0 ? out : null
}

function lookupInMap(modelId: string, map: Readonly<Record<string, ModelMeta>> | null | undefined): ModelMeta | undefined {
  if (!map) return undefined
  const raw = modelId.trim()
  if (!raw) return undefined
  if (map[raw]) return map[raw]

  const noBracket = raw.replace(/\[[^\]]*\]$/, '')
  if (map[noBracket]) return map[noBracket]

  const lower = noBracket.toLowerCase()
  const withPool = lower.startsWith('pool/') ? lower : `pool/${lower}`
  const withoutPool = lower.replace(/^pool\//, '')

  for (const [key, meta] of Object.entries(map)) {
    const k = key.trim().toLowerCase()
    if (k === lower || k === withPool || k.replace(/^pool\//, '') === withoutPool) return meta
  }
  return undefined
}

/** Resolve metadata for `modelId` from the dynamically fetched `/v1/models` catalog. */
export function resolveModelMeta(
  modelId: string | undefined,
  catalog?: Readonly<Record<string, ModelMeta>> | null,
): ModelMeta | undefined {
  if (!modelId) return undefined
  return lookupInMap(modelId, catalog)
}

/** Resolve the effective context window: dynamic `/v1/models` catalog -> engine usage window. */
export function resolveContextWindow(
  modelId: string | undefined,
  usageWindow: number | undefined,
  catalog?: Readonly<Record<string, ModelMeta>> | null,
): number | undefined {
  const meta = resolveModelMeta(modelId, catalog)
  if (meta && meta.contextWindow > 0) return meta.contextWindow
  return typeof usageWindow === 'number' && Number.isFinite(usageWindow) && usageWindow > 0 ? usageWindow : undefined
}
