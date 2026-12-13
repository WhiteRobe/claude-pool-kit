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

declare module 'claude-code' {
  interface PluginState {
    'model-search': {
      query: Shaped<string>
      catalog: Shaped<ModelCatalog>
    }
  }
}
