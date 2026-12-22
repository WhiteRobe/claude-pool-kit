/**
 * Remote rate-card delivery.
 *
 * The built-in table in `rates-bytedance.ts` is the offline fallback. The pane
 * also fetches a published JSON card (default: a share-u static URL that every
 * machine can reach anonymously), caches it under `~/.claude/cache`, and uses
 * it to override / extend the built-in entries. So publishing a new
 * `rates.json` updates every installed pane without touching plugin code.
 *
 * The remote card is deliberately best-effort: any network / parse / write
 * failure falls back to the on-disk cache and then the built-in table, and the
 * pane never shows an error because of it.
 */
import { tableProvider, type RateProvider, type RateTable } from './rates'

// Generic distribution: no operator-specific default. Configure
// modelRates.remoteUrl or MODEL_RATE_URL to fetch a remote card.
export const DEFAULT_REMOTE_RATES_URL = ''

/** Cache TTL: six hours. A pane opening more often revalidates in the background. */
export const DEFAULT_REMOTE_TTL_MS = 6 * 60 * 60 * 1000

export const REMOTE_CACHE_REL = '.claude/cache/model-search/rates.json'

export type RemoteRatesPayload = {
  schema?: string
  provider?: string
  label?: string
  updatedAt?: string
  rates?: Record<string, unknown>
}

export type RatesCache = {
  fetchedAt: number
  url: string
  updatedAt?: string
  rates: Record<string, number>
}

export type RemoteRatesState = {
  /** 'idle' before the first load, then the last outcome. */
  status: 'idle' | 'loading' | 'ok' | 'error'
  /** Source label / published `provider` field, for the footer. */
  source?: string
  updatedAt?: string
  fetchedAt?: number
  /** Parsed numeric table; empty until a cache/remote card is available. */
  rates: Record<string, number>
  error?: string
}

export const EMPTY_REMOTE_STATE: RemoteRatesState = { status: 'idle', rates: {} }

/** Validate and normalize a remote card body into a numeric table. */
export function parseRemoteRates(text: string): Record<string, number> | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const payload = raw as RemoteRatesPayload
  const table = payload?.rates
  if (!table || typeof table !== 'object') return undefined

  const out: Record<string, number> = {}
  for (const [name, value] of Object.entries(table)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      out[name] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Build a provider from a remote/cached table; id stays stable for config. */
export function remoteRatesProvider(
  rates: Record<string, number>,
  sourceLabel = 'remote',
): RateProvider | undefined {
  if (!rates || Object.keys(rates).length === 0) return undefined
  const table: RateTable = rates
  return tableProvider('remote-rates', sourceLabel, table)
}

export function cachePathFor(home: string | undefined): string | undefined {
  const h = home?.trim()
  if (!h) return undefined
  return `${h.replace(/\/+$/, '')}/${REMOTE_CACHE_REL}`
}

/** Whether a cache entry is fresh enough to skip the network. */
export function cacheIsFresh(cache: RatesCache | undefined, now: number, ttlMs: number): boolean {
  if (!cache || !Number.isFinite(cache.fetchedAt)) return false
  return now - cache.fetchedAt < ttlMs
}

export function parseCache(text: string): RatesCache | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const c = raw as Partial<RatesCache>
  if (!c || typeof c !== 'object' || !c.rates || typeof c.rates !== 'object') return undefined
  const rates: Record<string, number> = {}
  for (const [k, v] of Object.entries(c.rates)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) rates[k] = v
  }
  if (Object.keys(rates).length === 0) return undefined
  return {
    fetchedAt: typeof c.fetchedAt === 'number' ? c.fetchedAt : 0,
    url: typeof c.url === 'string' ? c.url : '',
    updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : undefined,
    rates,
  }
}

export function serializeCache(cache: RatesCache): string {
  return JSON.stringify(cache, null, 2)
}
