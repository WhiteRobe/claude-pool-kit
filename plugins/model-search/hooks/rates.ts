/**
 * Pluggable model multiplier ("预估倍率") core.
 *
 * The pane never hard-codes billing numbers. A `RateProvider` maps a model id
 * to a deduction coefficient for one billing source (ByteDance / Coze today;
 * anything else tomorrow). Adding a billing source is a new
 * `rates-<vendor>.ts` plus one line in `rates-registry.ts` — rendering and
 * filtering stay untouched.
 *
 * Matching is intentionally exact-on-normalized-core-name: we never guess from
 * a fuzzy substring, so an unknown model renders `x?` instead of a wrong rate.
 */

/** One resolved multiplier for a model. */
export type ModelRate = {
  /** Deduction coefficient, e.g. `11.5` for GLM-5.4. */
  multiplier: number
  /** The table entry / canonical name that matched, for debugging. */
  matched: string
  /** Id of the provider that supplied the rate. */
  provider: string
}

/** A billing source. Implementations are pure and synchronous. */
export interface RateProvider {
  /** Stable id used in config / env, e.g. `bytedance`. */
  id: string
  /** Human-readable source name. */
  label: string
  /** Return a rate for a full model id, or `undefined` when this source does not know it. */
  resolve(modelId: string): Omit<ModelRate, 'provider'> | undefined
}

/** User-selected rate behaviour, parsed from settings + env. */
export type RateConfig = {
  /** Master switch; the pane hides the rate column when false. */
  enabled: boolean
  /** Restrict/order providers by id. Empty means every registered provider. */
  providerIds?: string[]
  /** Inline `core-model-name -> multiplier` overrides, checked first. */
  inline?: Record<string, number>
  /** Whether to fetch the published remote card (default true). */
  remoteEnabled: boolean
  /** Remote card URL; falls back to the share-u default. */
  remoteUrl?: string
}

export const DEFAULT_RATE_CONFIG: RateConfig = { enabled: true, remoteEnabled: true }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Extract the bare model name from any supported id shape:
 * `pool/dai:glm-5.4` -> `glm-5.4`, `dai:glm-5.4` -> `glm-5.4`,
 * `pool/gpt-6.1-sol` -> `gpt-6.1-sol`, `df-b` -> `df-b`.
 *
 * Provider keys are built from this so namespace/member prefixes cannot pollute
 * the lookup.
 */
export function coreModelName(id: string): string {
  let rest = id.trim()
  const slash = rest.indexOf('/')
  if (slash >= 0) rest = rest.slice(slash + 1)
  const colon = rest.indexOf(':')
  if (colon >= 0) rest = rest.slice(colon + 1)
  return rest || id.trim()
}

/**
 * Normalize a name for exact lookup: lowercase and drop every character that is
 * not a letter or digit. `GLM-5.4`, `glm_5_4` and `glm 54` all become `glm54`.
 */
export function rateKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** A table entry can carry explicit aliases for gateway-vs-vendor naming drift. */
export type RateTableEntry = {
  rate: number
  /** Canonical entry name shown in debug output; defaults to the table key. */
  name?: string
  aliases?: readonly string[]
}

export type RateTable = Record<string, number | RateTableEntry>

type ResolvedEntry = { multiplier: number; matched: string }

/** Build a `RateProvider` from a plain `name -> multiplier` table. */
export function tableProvider(id: string, label: string, table: RateTable): RateProvider {
  const entries = new Map<string, ResolvedEntry>()

  const put = (keyName: string, entry: ResolvedEntry) => {
    const key = rateKey(keyName)
    if (key && !entries.has(key)) entries.set(key, entry)
  }

  for (const [name, def] of Object.entries(table)) {
    const rate = typeof def === 'number' ? def : def.rate
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) continue
    const matched = typeof def === 'number' ? name : (def.name ?? name)
    const record: ResolvedEntry = { multiplier: rate, matched }
    put(name, record)
    if (typeof def !== 'number') {
      for (const alias of def.aliases ?? []) put(alias, record)
    }
  }

  return {
    id,
    label,
    resolve(modelId) {
      const hit = entries.get(rateKey(coreModelName(modelId)))
      return hit ? { ...hit } : undefined
    },
  }
}

/**
 * Resolve the multiplier for one model id across a provider registry.
 *
 * Precedence: inline settings overrides -> configured providers (in order) ->
 * every registered provider (in registry order). Returns `undefined` when no
 * source knows the model; the renderer then draws `x?`.
 */
export function resolveRate(
  modelId: string,
  config: RateConfig | undefined,
  providers: readonly RateProvider[],
): ModelRate | undefined {
  if (config?.enabled === false) return undefined
  const key = rateKey(coreModelName(modelId))

  const inline = config?.inline
  if (inline) {
    for (const [name, rate] of Object.entries(inline)) {
      if (rateKey(name) === key && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
        return { multiplier: rate, matched: name, provider: 'custom' }
      }
    }
  }

  const wanted = config?.providerIds?.length ? config.providerIds : providers.map(p => p.id)
  for (const rawId of wanted) {
    const provider = providers.find(p => p.id === rawId.trim().toLowerCase())
    if (!provider) continue
    const hit = provider.resolve(modelId)
    if (hit) return { ...hit, provider: provider.id }
  }
  return undefined
}

/**
 * Format a coefficient for the row: keep up to two decimals but always at least
 * one, matching the source panel's one-decimal style (`11.5`, `45.0`, `0.6`).
 */
export function formatMultiplier(multiplier: number): string {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return '?'
  const rounded = Math.round(multiplier * 100) / 100
  // toFixed(2) then drop exactly one trailing zero: 45.00 -> 45.0, 11.50 -> 11.5.
  return rounded.toFixed(2).replace(/0$/, '')
}

/** The whole rate chip text: `x11.5` when known, `x?` when not. */
export function formatRate(rate: ModelRate | undefined): string {
  return rate ? `x${formatMultiplier(rate.multiplier)}` : 'x?'
}

/**
 * Parse the optional `modelRates` block of `settings.pool.json`.
 *
 * Shape:
 * ```json
 * "modelRates": {
 *   "enabled": true,
 *   "provider": "bytedance",        // or "providers": ["bytedance", "other"]
 *   "rates": { "glm-5.4": 11.5 }    // inline overrides / a whole custom table
 * }
 * ```
 * `envProvider` (e.g. `MODEL_RATE_PROVIDER`) wins over the settings provider.
 */
export function parseRateConfig(text: string | undefined, envProvider?: string): RateConfig {
  const config: RateConfig = { ...DEFAULT_RATE_CONFIG }

  let raw: unknown
  if (text) {
    try {
      raw = JSON.parse(text)
    } catch {
      raw = undefined
    }
  }

  const block = isRecord(raw) && isRecord(raw.modelRates) ? raw.modelRates : undefined
  if (block) {
    if (block.enabled === false) config.enabled = false
    if (block.remote === false || block.remoteEnabled === false) config.remoteEnabled = false
    if (typeof block.remoteUrl === 'string' && block.remoteUrl.trim()) {
      config.remoteUrl = block.remoteUrl.trim()
    } else if (typeof block.url === 'string' && block.url.trim()) {
      config.remoteUrl = block.url.trim()
    }

    if (typeof block.provider === 'string' && block.provider.trim()) {
      config.providerIds = [block.provider.trim()]
    } else if (Array.isArray(block.providers)) {
      const ids = block.providers.filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
      if (ids.length) config.providerIds = ids.map(s => s.trim())
    }

    if (isRecord(block.rates)) {
      const inline: Record<string, number> = {}
      for (const [name, value] of Object.entries(block.rates)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) inline[name] = value
      }
      if (Object.keys(inline).length) config.inline = inline
    }
  }

  const env = envProvider?.trim()
  if (env) config.providerIds = [env]

  return config
}
