/** One main-loop model request, timed on its stream. */
export type Step = {
  /** The session it was made in (`$.session.id()`): another session's do not count. */
  sessionId: string
  model: string
  /** Output tokens, thinking included. */
  out: number
  /** Milliseconds from sending the request to its first content chunk. */
  ttft: number
  /** Milliseconds from the first content chunk to the stop. */
  gen: number
}

/** A rate-limit window as a quota line draws it. */
export type QuotaWindow = {
  /** What the line calls it: `5H` or `7D`. */
  label: string
  /** The model family the window alone limits; null for an account-wide window. */
  model: string | null
  /** Percent used, 0 to 100. */
  pct: number
  /** When it resets (epoch ms); null when the reading does not say. */
  resetsAt: number | null
}

export type Account = {
  /** Non-secret stable identifier for pool matching (never holds the secret suffix). */
  id?: string
  name: string
  tier: string
  isCurrent: boolean
  /** Five-hour first, then weekly. A window the account does not report is absent, not zero. */
  windows: QuotaWindow[]
  /** What is left of a prepaid balance as the vendor writes it (`$10.57`); accounts billed by plan have none. */
  balance?: string
  /** When this account's reading was last fetched successfully (epoch ms). */
  checkedAt?: number
  /** Present when the account cannot be used now; null when recovery time is unknown. */
  heldUntil?: number | null
}

/** Provider family derived from the active model id. */
export type ProviderKind = 'zai' | 'minimax' | 'pool'

/** Metadata for one model discovered from `/v1/models`. */
export type ModelMeta = {
  id: string
  contextWindow: number
  maxOutputTokens?: number
  ownedBy?: string
}

/** Cached model catalog fetched from `<baseUrl>/v1/models`. */
export type ModelCatalog = {
  models: Record<string, ModelMeta>
  at: number
}

/** The last good quota reading for one provider and when it was taken (epoch ms). */
export type ProviderQuota = {
  accounts: Account[]
  at: number
}

/** Independent quota caches keyed by provider. */
export type PoolQuotas = {
  /** Every upstream the gateway itself reports for this key, by provider id. */
  gateway?: { providers: Record<string, Account[]>; at: number } | null
  zai?: ProviderQuota | null
  minimax?: ProviderQuota | null
}

declare module 'claude-code' {
  interface PluginState {
    'statusline-pool': {
      steps: Step[]
      catalog: ModelCatalog | null
      quotas: PoolQuotas
    }
  }
}
