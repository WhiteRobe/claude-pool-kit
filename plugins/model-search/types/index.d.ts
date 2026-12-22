/** Metadata for one model entry shown in the /model fuzzy search pane. */
export type ModelInfo = {
  /** Full model identifier passed to `/model <id>`, e.g. `pool/alice:glm-5.4`. */
  id: string
  /** Maximum input context window in tokens, when known. */
  contextWindow?: number
  /** Maximum output tokens per response, when known. */
  maxOutputTokens?: number
  /** Owner / member label reported by the gateway or inferred from the id. */
  ownedBy?: string
}

/** Remote refresh state of the model catalog. */
export type ModelsStatus = 'idle' | 'loading' | 'error'

/** Snapshot of available models and the last refresh status. */
export type ModelCatalog = {
  models: ModelInfo[]
  status: ModelsStatus
  error?: string
}

/** Where the pane's own selection sits, so the arrows never depend on the focus ring. */
export type Selection = {
  /** Index of the selected match in the filtered list, 0-based. */
  index: number
  /** Index of the first drawn match, 0-based. */
  start: number
}

/** Snapshot of the remotely published rate card and its load state. */
export type RemoteRatesState = {
  status: 'idle' | 'loading' | 'ok' | 'error'
  source?: string
  updatedAt?: string
  fetchedAt?: number
  rates: Record<string, number>
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'model-search': {
      query: Shaped<string>
      catalog: Shaped<ModelCatalog>
      selection: Shaped<Selection>
      'remote-rates': Shaped<RemoteRatesState>
    }
  }
}
