import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ModelCatalog, ModelInfo } from '../types'
import { findExactModel, fuzzySearchModels } from './fuzzy'
import {
  formatModelLimits,
  mergeModels,
  modelTag,
  modelsEndpointOf,
  parseModelsResponse,
  parseSettingsPoolModels,
  shortModelName,
} from './models'

const PANE = 'model-search'
const PANE_TITLE = '模型模糊搜索'
const PANE_ROWS = 16
const REFRESH_TTL_MS = 60_000
const DEFAULT_SETTINGS_PATH = '.claude/settings.pool.json'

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

let lastFetchedAt: number | undefined
let inFlight: Promise<void> | null = null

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
  if (configured) return configured
  const home = (await $.env.get('HOME'))?.trim()
  if (!home) return undefined
  return `${home}/${DEFAULT_SETTINGS_PATH}`
}

/** Read `modelPicker.options` from the local pool settings file as a local/offline source. */
async function readSettingsPoolModels($: EngineInterface): Promise<ModelInfo[]> {
  try {
    const path = await resolveSettingsPath($)
    if (!path) return []
    const text = await $.fs.read(path)
    return parseSettingsPoolModels(text)
  } catch {
    return []
  }
}

/**
 * Refresh the model catalog from two sources:
 *
 * 1. `GET <ANTHROPIC_BASE_URL>/v1/models` (live gateway);
 * 2. `modelPicker.options` in `CLAUDE_POOL_SETTINGS_PATH`
 *    (default `~/.claude/settings.pool.json`) as local config and offline fallback.
 *
 * There is no built-in model list: if neither source yields models the pane
 * shows a friendly hint with a manual refresh button.
 */
async function refreshModels($: EngineInterface, force = false): Promise<void> {
  const now = await $.clock.now()
  if (!force && lastFetchedAt !== undefined && now - lastFetchedAt < REFRESH_TTL_MS) {
    return
  }
  if (inFlight) return inFlight

  const task = (async () => {
    const poolModels = await readSettingsPoolModels($)
    const endpoint = modelsEndpointOf(
      await $.env.get('ANTHROPIC_BASE_URL'),
      await $.env.get('ANTHROPIC_AUTH_TOKEN'),
      await $.env.get('ANTHROPIC_API_KEY'),
    )

    if (!endpoint) {
      await update($, catalogAtom, (): ModelCatalog => ({
        models: poolModels,
        status: 'idle',
      }))
      lastFetchedAt = await $.clock.now()
      return
    }

    await update($, catalogAtom, (prev): ModelCatalog => ({
      models: prev.models.length > 0 ? mergeModels(prev.models, poolModels) : poolModels,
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
      await update($, catalogAtom, (): ModelCatalog => ({
        models: mergeModels(remote, poolModels),
        status: 'idle',
      }))
      lastFetchedAt = await $.clock.now()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await update($, catalogAtom, (): ModelCatalog => ({
        models: poolModels,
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
  })
}

async function switchModel($: EngineInterface, model: ModelInfo): Promise<void> {
  await $.ui.close({ id: PANE })
  await update($, queryAtom, () => '')
  await $.command.run({ command: 'model', args: model.id })
  $.ui.toast(`已切换模型: ${shortModelName(model.id)}`)
}

function visibleLimitForRows(rows: number | undefined): number {
  const available = rows ?? PANE_ROWS
  if (available < 10) return Math.max(1, available - 4)
  return Math.max(8, available - 5)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.clock.after(0, () => {
      void refreshModels($).catch(() => {})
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

    let catalog = await read($, catalogAtom)
    if (catalog.models.length === 0) {
      await refreshModels($, true)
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

    const matches = fuzzySearchModels(models, query, currentModel)
    const limit = visibleLimitForRows(e.viewport?.rows)
    const visible = matches.slice(0, limit)
    const hiddenCount = Math.max(0, matches.length - visible.length)
    const hasModels = models.length > 0

    const statusSuffix =
      catalog.status === 'loading'
        ? ' · 刷新中...'
        : catalog.status === 'error'
          ? ' · 离线兜底'
          : ''
    const currentSuffix = currentModel ? ` · 当前: ${shortModelName(currentModel)}` : ''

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
          输入过滤 · Enter 切首项 · ↑↓/Tab 选模型 · Esc 关闭
        </Text>

        <Input
          key="query"
          label="搜索 "
          placeholder="如 glm54 / m4 / neon / 6.2a / deepseek"
          value={query}
          autoFocus
          submitLabel="切换首项"
          onInput={async value => {
            await update($, queryAtom, () => value)
          }}
          onSubmit={async value => {
            const latestCatalog = await read($, catalogAtom)
            const list = latestCatalog.models
            const curr = await readCurrentModel($)
            const filtered = fuzzySearchModels(list, value, curr)
            const picked = filtered[0]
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
                }}
              >
                清空搜索
              </Button>
              {refreshButton}
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column">
            {visible.map((model, idx) => {
              const short = shortModelName(model.id)
              const isCurrent =
                currentModel !== undefined && model.id.toLowerCase() === currentModel.toLowerCase()
              const limits = formatModelLimits(model)
              const tag = modelTag(model)
              const numPrefix = idx < 9 ? `${idx + 1}. ` : '   '
              // Intentionally omit Button `hotkey` so moving focus out of Input never
              // turns digit typing (e.g. "6.2", "5.4", "m4") into accidental model switches.
              return (
                <Button
                  key={`model:${model.id}`}
                  plain
                  onPress={async () => {
                    await switchModel($, model)
                  }}
                >
                  <Text dimColor>{numPrefix}</Text>
                  <Text color={isCurrent ? 'success' : undefined}>{isCurrent ? '● ' : '  '}</Text>
                  <Text weight={idx === 0 || isCurrent ? 'semibold' : 'regular'}>{short}</Text>
                  {limits && <Text dimColor>{`  ${limits}`}</Text>}
                  {tag && <Text color="claude">{`  [${tag}]`}</Text>}
                </Button>
              )
            })}
            {hiddenCount > 0 ? (
              <Text dimColor wrap="truncate-end">
                还有 {hiddenCount} 个匹配项，继续输入关键词以缩小范围
              </Text>
            ) : catalog.status === 'error' ? (
              <Box flexDirection="row" gap={1}>
                <Text color="warning" dimColor wrap="truncate-end">
                  拉取 /v1/models 失败（{catalog.error ?? '未知错误'}），已使用本地配置兜底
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
      </Box>
    )
  })
}
