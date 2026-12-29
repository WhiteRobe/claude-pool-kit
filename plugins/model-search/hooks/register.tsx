import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ModelCatalog, ModelInfo } from '../types'
import { findExactModel, fuzzySearchModels } from './fuzzy'
import {
  catalogCachePath,
  endpointKey,
  formatModelLimits,
  mergeModels,
  modelProvider,
  modelsEndpointOf,
  parseModelsResponse,
  parseSettingsPoolModels,
  plainModelId,
  settingsMatchEndpoint,
  shortModelName,
} from './models'
import {
  EMPTY_SELECTION,
  directionForProposal,
  displayWidth,
  fitRowParts,
  moveSelection,
  normalizeSelection,
  rowNumber,
  truncateToWidth,
} from './selection'
import { formatRate, parseRateConfig, resolveRate, type RateConfig, type RateProvider } from './rates'
import { RATE_PROVIDERS } from './rates-registry'
import {
  DEFAULT_REMOTE_RATES_URL,
  DEFAULT_REMOTE_TTL_MS,
  EMPTY_REMOTE_STATE,
  cacheIsFresh,
  cachePathFor,
  parseCache,
  parseRemoteRates,
  remoteRatesProvider,
  serializeCache,
  type RatesCache,
  type RemoteRatesState,
} from './rates-remote'
import {
  applyPluginUpdate,
  checkPluginUpdate,
  describeOutcome,
  type ProcRunner,
  type UpdateOutcome,
} from './updater'

const PANE = 'model-search'
const PANE_TITLE = '模型模糊搜索'
const PANE_ROWS = 16
const REFRESH_TTL_MS = 60_000
const DEFAULT_SETTINGS_PATH = '.claude/settings.pool.json'
const MODEL_KEY_PREFIX = 'model:'
const MAX_PROVIDER_COLUMNS = 22
const MAX_NAME_COLUMNS = 40
const MIN_NAME_COLUMNS = 8
/** Two spaces and `x11.5`. */
const RATE_COLUMNS = 7
/**
 * Pink for a known multiplier chip. The engine silently drops unknown color
 * names like `pink`, so a hex value is required (verified in a real pty).
 */
const RATE_COLOR = '#ff79c6'

const EMPTY_CATALOG: ModelCatalog = {
  models: [],
  status: 'idle',
}

const queryAtom = atom({ plugin: 'model-search', key: 'query' } as const, '', {
  shape: 'query-1',
})

const catalogAtom = atom({ plugin: 'model-search', key: 'catalog' } as const, EMPTY_CATALOG, {
  shape: 'catalog-1',
})

const selectionAtom = atom(
  { plugin: 'model-search', key: 'selection' } as const,
  EMPTY_SELECTION,
  { shape: 'selection-1' },
)

const remoteRatesAtom = atom(
  { plugin: 'model-search', key: 'remote-rates' } as const,
  EMPTY_REMOTE_STATE,
  { shape: 'remote-rates-1' },
)

/** The endpoint `lastRemote` and `lastFetchedAt` belong to; another one starts over. */
let lastKey: string | undefined
let lastRemote: ModelInfo[] | undefined
let lastFetchedAt: number | undefined
let inFlight: Promise<void> | null = null
/** Rows the pane last drew, so a key press knows the window without a redraw. */
let lastWindowSize = PANE_ROWS - 6

/** In-memory remote card provider for the current session (cache/network). */
let remoteProvider: RateProvider | undefined
let remoteLoadInFlight: Promise<void> | null = null
let remoteFetchedAt: number | undefined

function pluginRootOf($: EngineInterface): string {
  // The hook loader only accepts the literal `$.plugin.root` spelling.
  try {
    return $.plugin.root
  } catch {
    return ''
  }
}

async function readCurrentModel($: EngineInterface): Promise<string | undefined> {
  try {
    const model = await $.session.model()
    return model && model.trim() ? model.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the local pool settings path. `CLAUDE_POOL_SETTINGS_PATH` wins when
 * set; otherwise `~/.claude/settings.pool.json` is used.
 */
async function resolveSettingsPath($: EngineInterface): Promise<string | undefined> {
  const configured = (await $.env.get('CLAUDE_POOL_SETTINGS_PATH'))?.trim()
  const home = (await $.env.get('HOME'))?.trim()
  if (configured) return home && configured.startsWith('~/') ? `${home}${configured.slice(1)}` : configured
  if (!home) return undefined
  return `${home}/${DEFAULT_SETTINGS_PATH}`
}

/**
 * The local settings file, when it is there and describes this session's
 * endpoint. `foreign` says it is there but belongs to another gateway.
 */
async function readLocalSettings($: EngineInterface): Promise<{ text?: string; foreign: boolean }> {
  try {
    const path = await resolveSettingsPath($)
    if (!path) return { foreign: false }
    const text = await $.fs.read(path)
    const token = (await $.env.get('ANTHROPIC_AUTH_TOKEN')) || (await $.env.get('ANTHROPIC_API_KEY'))
    return settingsMatchEndpoint(text, await $.env.get('ANTHROPIC_BASE_URL'), token)
      ? { text, foreign: false }
      : { foreign: true }
  } catch {
    return { foreign: false }
  }
}

/** `modelPicker.options` of this endpoint's settings file, as local config and offline source. */
async function readSettingsPoolModels($: EngineInterface): Promise<ModelInfo[]> {
  const { text } = await readLocalSettings($)
  return text ? parseSettingsPoolModels(text) : []
}

/**
 * The optional `modelRates` block of this endpoint's settings file, with
 * `MODEL_RATE_PROVIDER` overriding the source. Multipliers are one gateway's
 * billing, so a session on another gateway than the file's shows none.
 */
async function readRateConfig($: EngineInterface): Promise<RateConfig> {
  const envProvider = (await $.env.get('MODEL_RATE_PROVIDER'))?.trim()
  const { text, foreign } = await readLocalSettings($)
  const config = parseRateConfig(text, envProvider)
  return foreign ? { ...config, enabled: false } : config
}

/** The last list this endpoint returned, kept across sessions. */
async function readCatalogCache($: EngineInterface, key: string): Promise<ModelInfo[] | undefined> {
  try {
    const path = catalogCachePath(await $.env.get('HOME'), key)
    return path ? (parseModelsResponse(await $.fs.read(path)) ?? undefined) : undefined
  } catch {
    return undefined
  }
}

async function writeCatalogCache($: EngineInterface, key: string, text: string): Promise<void> {
  try {
    const path = catalogCachePath(await $.env.get('HOME'), key)
    if (path) await $.fs.write(path, text)
  } catch {
    // Only the next offline start misses it.
  }
}

/** Read the on-disk remote-rate cache, or undefined when absent/unreadable. */
async function readRatesCache($: EngineInterface): Promise<RatesCache | undefined> {
  try {
    const home = await $.env.get('HOME')
    const path = cachePathFor(home)
    if (!path) return undefined
    return parseCache(await $.fs.read(path))
  } catch {
    return undefined
  }
}

/**
 * Load the published rate card: disk cache first (instant), then the network
 * when the cache is stale. The fetched card overrides the built-in table via
 * the remote provider; failures keep whatever cache/built-in we have.
 */
async function loadRemoteRates($: EngineInterface, config: RateConfig, force = false): Promise<void> {
  if (config.enabled === false || config.remoteEnabled === false) {
    remoteProvider = undefined
    await update($, remoteRatesAtom, (): RemoteRatesState => ({ status: 'idle', rates: {} }))
    return
  }
  if (remoteLoadInFlight) return remoteLoadInFlight

  remoteLoadInFlight = (async () => {
    const envUrl = (await $.env.get('MODEL_RATE_URL'))?.trim()
    const url = config.remoteUrl?.trim() || envUrl || DEFAULT_REMOTE_RATES_URL
    if (!url) {
      await update($, remoteRatesAtom, (): RemoteRatesState => ({ status: 'idle', rates: {} }))
      return
    }
    const now = await $.clock.now()

    const cached = await readRatesCache($)
    if (cached) {
      remoteProvider = remoteRatesProvider(cached.rates, cached.url)
      await update($, remoteRatesAtom, (): RemoteRatesState => ({
        status: 'ok',
        source: cached.url,
        updatedAt: cached.updatedAt,
        fetchedAt: cached.fetchedAt,
        rates: cached.rates,
      }))
    }

    const freshEnough =
      !force && cacheIsFresh(cached, now, DEFAULT_REMOTE_TTL_MS) && remoteFetchedAt === undefined
    if (freshEnough) {
      remoteFetchedAt = cached?.fetchedAt ?? now
      return
    }
    if (!force && remoteFetchedAt !== undefined && now - remoteFetchedAt < DEFAULT_REMOTE_TTL_MS) {
      return
    }

    await update($, remoteRatesAtom, (prev): RemoteRatesState => ({ ...prev, status: 'loading' }))
    try {
      const res = await $.http.fetch(url, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const rates = parseRemoteRates(res.text)
      if (!rates) throw new Error('远程倍率表格式无效')

      const fetchedAt = await $.clock.now()
      remoteFetchedAt = fetchedAt
      remoteProvider = remoteRatesProvider(rates, url)
      const cache: RatesCache = { fetchedAt, url, rates }
      const home = await $.env.get('HOME')
      const cacheFile = cachePathFor(home)
      if (cacheFile) await $.fs.write(cacheFile, serializeCache(cache)).catch(() => undefined)

      await update($, remoteRatesAtom, (): RemoteRatesState => ({
        status: 'ok',
        source: url,
        fetchedAt,
        rates,
      }))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await update($, remoteRatesAtom, (prev): RemoteRatesState => ({
        ...prev,
        status: prev.rates && Object.keys(prev.rates).length ? 'ok' : 'error',
        error: message,
      }))
    }
  })()

  try {
    await remoteLoadInFlight
  } finally {
    if (remoteLoadInFlight === remoteLoadInFlight) remoteLoadInFlight = null
  }
}

/** All providers in precedence order: remote card first, then built-ins. */
function rateProvidersFor(config: RateConfig): RateProvider[] {
  const list: RateProvider[] = []
  if (config.remoteEnabled !== false && remoteProvider) list.push(remoteProvider)
  list.push(...RATE_PROVIDERS)
  return list
}

/** Check + fast-forward the plugin git checkout, report via toast. */
async function performPluginUpdate($: EngineInterface): Promise<UpdateOutcome | undefined> {
  const root = pluginRootOf($)
  if (!root) {
    $.ui.toast('无法定位插件目录')
    return undefined
  }
  const runProc: ProcRunner = (argv, init) => $.process.run(argv, init)
  const result = await checkPluginUpdate(runProc, root)
  if (result.state === 'behind') {
    const applied = await applyPluginUpdate(runProc, root, result.branch)
    $.ui.toast(describeOutcome(applied))
    if (applied.state === 'updated') {
      const cfg = await readRateConfig($).catch(() => undefined)
      if (cfg) $.clock.after(0, () => void loadRemoteRates($, cfg, true))
    }
    return applied
  }
  $.ui.toast(describeOutcome(result))
  return result
}

/**
 * Refresh the model catalog of the endpoint this session talks to, whichever it
 * is: `GET <ANTHROPIC_BASE_URL>/v1/models` with the session's own key.
 *
 * When that fails: the list it last returned (this session, then the disk
 * cache), then `modelPicker.options` of its settings file. Nothing is ever
 * borrowed from another endpoint, and there is no built-in list.
 */
async function refreshModels($: EngineInterface, force = false): Promise<void> {
  const now = await $.clock.now()
  const endpoint = modelsEndpointOf(
    await $.env.get('ANTHROPIC_BASE_URL'),
    await $.env.get('ANTHROPIC_AUTH_TOKEN'),
    await $.env.get('ANTHROPIC_API_KEY'),
  )
  const key = endpoint ? endpointKey(endpoint) : undefined
  if (key !== lastKey) {
    lastKey = key
    lastRemote = undefined
    lastFetchedAt = undefined
    inFlight = null
    await update($, catalogAtom, () => EMPTY_CATALOG)
  }
  if (!force && lastFetchedAt !== undefined && now - lastFetchedAt < REFRESH_TTL_MS) {
    return
  }
  if (inFlight) return inFlight

  const task = (async () => {
    const poolModels = await readSettingsPoolModels($)
    if (!endpoint || !key) {
      await update($, catalogAtom, (): ModelCatalog => ({
        models: poolModels,
        status: 'idle',
      }))
      lastFetchedAt = await $.clock.now()
      return
    }

    await update($, catalogAtom, (prev): ModelCatalog => ({
      models: prev.models,
      status: 'loading',
    }))

    try {
      const res = await $.http.fetch(endpoint.url, { headers: endpoint.headers })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const remote = parseModelsResponse(res.text)
      if (!remote) {
        throw new Error('响应中未包含可用模型列表')
      }
      // Another endpoint took over while this one was answering.
      if (key !== lastKey) return
      lastRemote = mergeModels(remote, poolModels)
      if (remote.length > 0) await writeCatalogCache($, key, res.text)
      await update($, catalogAtom, (): ModelCatalog => ({
        models: lastRemote ?? [],
        status: 'idle',
      }))
      lastFetchedAt = await $.clock.now()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (key !== lastKey) return
      lastRemote ??= await readCatalogCache($, key)
      await update($, catalogAtom, (): ModelCatalog => ({
        models: lastRemote ?? poolModels,
        status: 'error',
        error: message,
      }))
    }
  })()

  inFlight = task
  try {
    await task
  } finally {
    if (inFlight === task) inFlight = null
  }
}

async function openSearchPane($: EngineInterface, initialQuery: string): Promise<void> {
  await update($, queryAtom, () => initialQuery)
  await update($, selectionAtom, () => EMPTY_SELECTION)
  await $.ui.open({
    id: PANE,
    title: PANE_TITLE,
    focus: true,
    closeOnEscape: true,
    holdToasts: true,
    rows: PANE_ROWS,
  })
  $.clock.after(0, () => {
    void refreshModels($).catch(() => {})
    void readRateConfig($)
      .then(cfg => loadRemoteRates($, cfg))
      .catch(() => {})
  })
}

async function switchModel($: EngineInterface, model: ModelInfo): Promise<void> {
  await $.ui.close({ id: PANE })
  await update($, queryAtom, () => '')
  await update($, selectionAtom, () => EMPTY_SELECTION)
  await $.command.run({ command: 'model', args: model.id })
  $.ui.toast(`已切换模型: [${modelProvider(model)}] ${shortModelName(model.id)}`)
}

/** The match list the pane shows right now, for a query and the session's current model. */
async function currentMatches($: EngineInterface, query: string): Promise<ModelInfo[]> {
  const catalog = await read($, catalogAtom)
  const currentModel = await readCurrentModel($)
  return fuzzySearchModels(catalog.models, query, currentModel)
}

/** How many matches the pane draws at once, so the drawn tree fits the pane body. */
function windowSizeFor(bodyRows: number | undefined): number {
  const available = bodyRows ?? PANE_ROWS
  // Title line, hint line, the input (two rows with its submit label) and a
  // row for the "more matches" note.
  return Math.max(1, available - 6)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.clock.after(0, () => {
      void refreshModels($).catch(() => {})
      void readRateConfig($)
        .then(cfg => loadRemoteRates($, cfg))
        .catch(() => {})
    })
    return started
  })

  on('command.describe', { command: 'model' }, async (_$, e, next) => {
    const described = await next(e)
    if (described.description.includes('模糊搜索')) return described
    return {
      ...described,
      description: `${described.description}（支持模糊搜索）`,
    }
  })

  on('command.run', { command: 'model' }, async ($, e, next) => {
    // Prevent recursion when this plugin itself invokes `$.command.run({ command: 'model', args })`.
    if (e.origin.kind === 'plugin') {
      return next(e)
    }

    const raw = e.args.trim()
    if (raw.toLowerCase() === 'default') {
      return next({ ...e, args: 'default' })
    }

    // `/model update` checks + fast-forwards the plugin's git checkout.
    if (raw.toLowerCase() === 'update' || raw.toLowerCase() === 'check-update') {
      await performPluginUpdate($)
      return {}
    }

    let catalog = await read($, catalogAtom)
    // Also re-reads the endpoint: a session's address may change under it.
    if (raw || catalog.models.length === 0) {
      await refreshModels($)
      catalog = await read($, catalogAtom)
    }
    const models = catalog.models

    if (!raw) {
      await openSearchPane($, '')
      return {}
    }

    const exact = findExactModel(models, raw)
    if (exact) {
      return next({ ...e, args: exact.id })
    }

    const matches = fuzzySearchModels(models, raw)
    if (matches.length === 1) {
      return next({ ...e, args: matches[0]!.id })
    }

    await openSearchPane($, raw)
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Input, Button } = $.ui.resolve(e)
    const query = await read($, queryAtom)
    const catalog = await read($, catalogAtom)
    const models = catalog.models
    const currentModel = await readCurrentModel($)
    const rateConfig = await readRateConfig($)
    const remoteState = await read($, remoteRatesAtom)
    const providers = rateProvidersFor(rateConfig)

    const matches = fuzzySearchModels(models, query, currentModel)
    const windowSize = windowSizeFor(e.props.scroll?.bodyRows ?? e.viewport?.rows)
    lastWindowSize = windowSize
    const selection = normalizeSelection(await read($, selectionAtom), matches.length, windowSize)
    const visible = matches.slice(selection.start, selection.start + windowSize)
    const hiddenCount = Math.max(0, matches.length - visible.length)
    const hasModels = models.length > 0
    // One row per model, always: a wrapped row doubles the pane's height and the
    // engine then hands the arrow keys to the pane's own scrolling.
    const rowWidth = Math.max(8, (e.props.bodyColumns ?? e.viewport?.columns ?? 80) - 1)

    const statusSuffix =
      catalog.status === 'loading'
        ? ' · 刷新中...'
        : catalog.status === 'error'
          ? ' · 离线兜底'
          : ''
    const currentSuffix = currentModel
      ? ` · 当前: [${modelProvider({ id: plainModelId(currentModel) })}] ${shortModelName(currentModel)}`
      : ''

    const refreshButton = (
      <Button
        key="refresh-models"
        onPress={async () => {
          await refreshModels($, true)
        }}
      >
        刷新模型列表
      </Button>
    )

    const remoteRateSuffix =
      rateConfig.enabled !== false && rateConfig.remoteEnabled !== false
        ? remoteState.status === 'loading'
          ? ' · 倍率云端同步中…'
          : remoteState.status === 'ok' && Object.keys(remoteState.rates).length > 0
            ? ` · 云端倍率 ${Object.keys(remoteState.rates).length} 项${remoteState.updatedAt ? `（${remoteState.updatedAt}）` : ''}`
            : remoteState.status === 'error'
              ? ' · 云端倍率不可用，用内置表'
              : ''
        : ''

    // `[provider]` and the names are two columns, as wide as the widest match, so
    // neither moves while the list scrolls. Very long ones do not stretch them.
    const columnWidth = (texts: readonly string[], most: number) =>
      Math.min(most, Math.max(0, ...texts.map(displayWidth)))
    const providerWidth = columnWidth(matches.map(m => `[${modelProvider(m)}]`), MAX_PROVIDER_COLUMNS)
    // What is left of the row for the name: a docked pane is narrow, and padding
    // must never be what gets cut.
    const besideName =
      2 + rowNumber(0, matches.length).length + 2 + providerWidth + 1 + (rateConfig.enabled !== false ? RATE_COLUMNS : 0)
    const nameWidth = columnWidth(
      matches.map(m => shortModelName(m.id)),
      Math.min(MAX_NAME_COLUMNS, Math.max(MIN_NAME_COLUMNS, rowWidth - besideName)),
    )
    const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - displayWidth(text)))

    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text weight="semibold">
            {hasModels ? `匹配 ${matches.length} / ${models.length} 个模型` : '模型列表为空'}
          </Text>
          {currentSuffix && <Text dimColor>{currentSuffix}</Text>}
          {statusSuffix && (
            <Text color={catalog.status === 'error' ? 'warning' : undefined} dimColor={catalog.status !== 'error'}>
              {statusSuffix}
            </Text>
          )}
        </Text>

        <Text dimColor wrap="truncate-end">
          输入过滤 · ↑↓/Tab 选模型 · Enter 切换选中 · Esc 关闭{remoteRateSuffix}
        </Text>

        <Input
          key="query"
          label="搜索 "
          placeholder="如 glm54 / m4 / neon / 6.2a / deepseek"
          value={query}
          autoFocus
          submitLabel="切换选中项"
          onInput={async value => {
            await update($, queryAtom, () => value)
            await update($, selectionAtom, () => EMPTY_SELECTION)
          }}
          onSubmit={async value => {
            // Enter switches to the row the person selected, not to the first match.
            const latest = await currentMatches($, value)
            const current = normalizeSelection(
              await read($, selectionAtom),
              latest.length,
              lastWindowSize,
            )
            const picked = latest[current.index]
            if (!picked) {
              $.ui.toast(`没有匹配 "${value.trim()}" 的模型`)
              return
            }
            await switchModel($, picked)
          }}
        />

        {!hasModels ? (
          <Box flexDirection="column" marginTop={1}>
            <Text color="warning" wrap="truncate-end">
              未获取到模型列表，请检查 ANTHROPIC_BASE_URL 或 settings.pool.json，并点击刷新
            </Text>
            <Box flexDirection="row" gap={1} marginTop={1}>
              {refreshButton}
            </Box>
          </Box>
        ) : visible.length === 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Text color="warning">没有匹配 "{query.trim()}" 的模型</Text>
            <Box flexDirection="row" gap={1} marginTop={1}>
              <Button
                key="clear-query"
                onPress={async () => {
                  await update($, queryAtom, () => '')
                  await update($, selectionAtom, () => EMPTY_SELECTION)
                }}
              >
                清空搜索
              </Button>
              {refreshButton}
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column">
            {visible.map((model, offset) => {
              const idx = selection.start + offset
              const isSelected = idx === selection.index
              const short = shortModelName(model.id)
              const isCurrent =
                currentModel !== undefined && plainModelId(model.id) === plainModelId(currentModel)
              const limits = formatModelLimits(model)
              const rateEnabled = rateConfig.enabled !== false
              const rate = rateEnabled ? resolveRate(model.id, rateConfig, providers) : undefined
              const numPrefix = rowNumber(idx, matches.length)
              const parts = fitRowParts(
                [
                  { text: `${isSelected ? '❯ ' : '  '}${numPrefix}`, dim: true },
                  { text: isCurrent ? '● ' : '  ', color: isCurrent ? 'success' : undefined },
                  { text: `${pad(`[${modelProvider(model)}]`, providerWidth)} `, color: 'claude', fixed: true },
                  { text: pad(truncateToWidth(short, nameWidth), nameWidth), weight: isSelected || isCurrent ? 'semibold' : 'regular' },
                  // Multiplier right after the name; never dropped first. Unknown
                  // models get a dim x? rather than a guessed coefficient.
                  ...(rateEnabled
                    ? [
                        {
                          text: `  ${formatRate(rate).padEnd(5)}`,
                          color: rate ? RATE_COLOR : undefined,
                          dim: !rate,
                          droppable: false as const,
                          fixed: true,
                        },
                      ]
                    : []),
                  ...(limits ? [{ text: `  ${limits}`, dim: true, droppable: true }] : []),
                ],
                rowWidth,
              )
              // Intentionally omit Button `hotkey` so moving focus out of Input never
              // turns digit typing (e.g. "6.2", "5.4", "m4") into accidental model switches.
              return (
                <Button
                  key={`${MODEL_KEY_PREFIX}${model.id}`}
                  plain
                  onPress={async () => {
                    await switchModel($, model)
                  }}
                >
                  {parts.map((part, i) => (
                    <Text
                      key={`part-${i}`}
                      color={part.color}
                      dimColor={part.dim}
                      weight={part.weight}
                      inverse={isSelected}
                      wrap="truncate-end"
                    >
                      {part.text}
                    </Text>
                  ))}
                </Button>
              )
            })}
            {hiddenCount > 0 ? (
              <Text dimColor wrap="truncate-end">
                共 {matches.length} 个匹配项，↑↓ 可上下浏览
              </Text>
            ) : catalog.status === 'error' ? (
              <Box flexDirection="row" gap={1}>
                <Text color="warning" dimColor wrap="truncate-end">
                  拉取 /v1/models 失败（{catalog.error ?? '未知错误'}），已使用{lastRemote ? '上次成功的网关目录' : '本地配置'}
                </Text>
                <Button
                  key="refresh-models"
                  plain
                  onPress={async () => {
                    await refreshModels($, true)
                  }}
                >
                  重试刷新
                </Button>
              </Box>
            ) : null}
          </Box>
        )}

        <Box flexDirection="row" gap={1} marginTop={1}>
          <Button key="check-update" plain onPress={() => performPluginUpdate($)}>
            检查插件更新
          </Button>
          {rateConfig.enabled !== false && rateConfig.remoteEnabled !== false && (
            <Button
              key="refresh-rates"
              plain
              onPress={async () => {
                await loadRemoteRates($, rateConfig, true)
                $.ui.toast('已重新拉取云端倍率表')
              }}
            >
              刷新云端倍率
            </Button>
          )}
        </Box>
      </Box>
    )
  })

  /**
   * The arrows never move the engine's focus ring here: the ring stays on the
   * search `Input`, so typing always filters, and the pane moves its own
   * selection instead. With the ring on the `Input` the engine offers the
   * first drawn row for a forward move (Down / Tab) and the last drawn row or
   * one of its own stops for a backward one (Up / Shift+Tab); that offer is
   * the direction, and the ring is kept where it was.
   */
  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    if (e.origin.kind !== 'person') return next(e)

    const query = await read($, queryAtom)
    const matches = await currentMatches($, query)
    if (matches.length === 0) return next(e)

    const selection = normalizeSelection(await read($, selectionAtom), matches.length, lastWindowSize)
    const drawn = matches.slice(selection.start, selection.start + lastWindowSize)
    const proposed = e.element?.startsWith(MODEL_KEY_PREFIX)
      ? drawn.findIndex(m => `${MODEL_KEY_PREFIX}${m.id}` === e.element)
      : -1
    const by = e.element === undefined ? -1 : directionForProposal(proposed, drawn.length)
    if (by === 0) return {}

    await update($, selectionAtom, () => moveSelection(selection, by, matches.length, lastWindowSize))
    return {}
  })

  /**
   * Where the tree is taller than the pane body the engine answers an arrow
   * with a scroll instead of a ring move; the pane reads that as the same
   * selection move and keeps its window where it was. The wheel is left alone.
   */
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (e.origin.kind !== 'person' || e.pointer || e.by === 0) return next(e)

    const query = await read($, queryAtom)
    const matches = await currentMatches($, query)
    if (matches.length === 0) return next(e)

    const selection = normalizeSelection(await read($, selectionAtom), matches.length, lastWindowSize)
    await update($, selectionAtom, () =>
      moveSelection(selection, e.by > 0 ? 1 : -1, matches.length, lastWindowSize),
    )
    return {}
  })
}
