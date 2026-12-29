import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepStopChunk } from 'claude-code'

import type { Account, ModelMeta, PoolQuotas, ProviderQuota, QuotaWindow, Step } from '../types'
import { GRAY, LBLUE, RED, TRACK, WHITE, bar, colorForPct, fmtK, isContent, modelLabel, resetText, speedOf } from './figures'
import { isCustomGateway, modelsRequestOf, parseModelsResponse, resolveContextWindow, resolveModelMeta } from './models'
import {
  gatewayQuotaRequestFor,
  minimaxRequestFor,
  parseZaiTokens,
  poolPick,
  providerOf,
  quotaFromMinimax,
  quotaWindowsFromZai,
  quotasFromGateway,
  upstreamOf,
  windowOf,
  zaiRequestFor,
} from './quota'

// Model-aware status line for custom Anthropic-compatible gateway sessions:
// - Active whenever ANTHROPIC_BASE_URL points to a custom gateway (non-official
//   host, or matching STATUSLINE_POOL_HOSTS when set).
// - Dynamically fetches `<baseUrl>/v1/models` for real context windows and
//   `max_output_tokens`, falling back to `usage.context.window` before arrival.
// - Quotas come from the gateway itself when it reports them (magpie's
//   `/v1/magpie/quotas`): 5H/7D of a plan, or a prepaid balance.
// - Dispatches optional provider quota meters when credentials are configured:
//   - GLM models + `ZAI_AUTH_TOKENS`        -> zai Coding Plan pool (5H/7D)
//   - MiniMax models + `MINIMAX_AUTH_TOKEN`   -> MiniMax Coding Plan (5H/7D)
//   - Otherwise (or when quota tokens are unset) -> graceful fallback to generic
//     output limit (`OUT <maxOut>`) with zero unnecessary quota requests.
// - Tracks TPS / TTFT independently per model.

const steps = atom({ plugin: 'statusline-pool', key: 'steps' } as const, [])
const catalog = atom({ plugin: 'statusline-pool', key: 'catalog' } as const, null)
const quotas = atom({ plugin: 'statusline-pool', key: 'quotas' } as const, {})

const KEEP = 50 // requests kept across models for per-model speed figures
// A short streamed reply (two tokens) can generate in well under 100 ms; a response that
// arrives in one burst lands under this and stays out.
const MIN_GEN_MS = 20
const STALL_MS = 5_000
const DRAWN_CHECK_MS = 2_000
const QUOTA_EVERY_MS = 60_000
const MODELS_EVERY_MS = 10 * 60_000
const QUOTA_STALE_MS = 15 * 60_000
/** How long a gateway that has no quota report is left alone. */
const NO_REPORT_MS = 30 * 60_000
const FETCH_GIVE_UP_MS = 30_000
const BAR_CELLS = 5

type PolledProvider = 'zai' | 'minimax'

let drawn = false
let modelsPolledAt: number | undefined
let modelsFetchingSince: number | undefined
let polledAt: Partial<Record<PolledProvider, number>> = {}
let quotaFetchingSince: Partial<Record<PolledProvider, number>> = {}
let gatewayNextAt = 0
let gatewayFetching = false
let pluginPrompt = false
let pluginTurn: string | undefined

function resetRuntimeState() {
  drawn = false
  modelsPolledAt = undefined
  modelsFetchingSince = undefined
  polledAt = {}
  quotaFetchingSince = {}
  gatewayNextAt = 0
  gatewayFetching = false
  pluginPrompt = false
  pluginTurn = undefined
}

async function isActiveGateway($: EngineInterface): Promise<boolean> {
  const [baseUrl, allowedHosts] = await Promise.all([
    $.env.get('ANTHROPIC_BASE_URL'),
    $.env.get('STATUSLINE_POOL_HOSTS'),
  ])
  return isCustomGateway(baseUrl, allowedHosts)
}

/**
 * One main-loop model request, timed on its stream. A step belongs to the
 * model the engine asked for (`e.model`), which is the id `$.session.model()`
 * names; a gateway reports the upstream it routed to in `usage.model`.
 */
function stepOf(
  sessionId: string,
  requestedModel: string,
  stop: TurnStepStopChunk,
  sentAt: number,
  firstAt: number,
  endAt: number,
): Step | undefined {
  const out = stop.usage?.output_tokens ?? 0
  if (stop.stopReason === null || !stop.usage || out <= 0 || endAt - firstAt < MIN_GEN_MS) return undefined
  const model = requestedModel || stop.usage.model
  if (!model) return undefined
  return { sessionId, model, out, ttft: firstAt - sentAt, gen: endAt - firstAt }
}

// ─── Dynamic `/v1/models` refresh ────────────────────────────────────────────

async function refreshModels($: EngineInterface): Promise<void> {
  const startedAt = await $.clock.now()
  if (modelsFetchingSince !== undefined && startedAt - modelsFetchingSince < FETCH_GIVE_UP_MS) return
  modelsFetchingSince = startedAt
  try {
    const [baseUrl, allowedHosts, authToken, apiKey] = await Promise.all([
      $.env.get('ANTHROPIC_BASE_URL'),
      $.env.get('STATUSLINE_POOL_HOSTS'),
      $.env.get('ANTHROPIC_AUTH_TOKEN'),
      $.env.get('ANTHROPIC_API_KEY'),
    ])
    const req = modelsRequestOf(baseUrl, authToken, apiKey, allowedHosts)
    if (!req) return
    const res = await $.http.fetch(req.url, { headers: req.headers })
    if (!res.ok) return
    const parsed = parseModelsResponse(JSON.parse(res.text))
    if (!parsed) return
    const now = await $.clock.now()
    await update($, catalog, () => ({ models: parsed, at: now }))
  } catch {
    // Keep previous catalog or fall back to usage.context.window.
  } finally {
    modelsFetchingSince = undefined
  }
}

// ─── Per-provider quota refresh ──────────────────────────────────────────────

async function fetchZaiPool($: EngineInterface, prev: ProviderQuota | null | undefined): Promise<Account[] | null> {
  const keys = parseZaiTokens(await $.env.get('ZAI_AUTH_TOKENS'))
  if (keys.length === 0) return null

  const results = await Promise.all(
    keys.map(async key => {
      const req = zaiRequestFor(key.token)
      if (!req) return { key, windows: null as QuotaWindow[] | null }
      try {
        const res = await $.http.fetch(req.url, { headers: req.headers })
        return { key, windows: res.ok ? quotaWindowsFromZai(JSON.parse(res.text)) : null }
      } catch {
        return { key, windows: null as QuotaWindow[] | null }
      }
    }),
  )

  const now = await $.clock.now()
  const prevById = new Map((prev?.accounts ?? []).filter(a => a.id).map(a => [a.id!, a]))
  let anyValid = false

  const merged: Account[] = results.map(({ key, windows }, idx) => {
    if (windows) {
      anyValid = true
      return {
        id: key.id,
        name: key.name,
        tier: '',
        isCurrent: idx === 0,
        windows,
        checkedAt: now,
      }
    }
    const prior = prevById.get(key.id)
    const priorAt = prior?.checkedAt ?? prev?.at
    if (prior && prior.windows.length > 0 && priorAt !== undefined && now - priorAt < QUOTA_STALE_MS) {
      anyValid = true
      return { ...prior, name: key.name, isCurrent: idx === 0 }
    }
    return {
      id: key.id,
      name: key.name,
      tier: '',
      isCurrent: idx === 0,
      windows: [],
    }
  })

  return anyValid ? merged : null
}

async function fetchMinimax($: EngineInterface): Promise<Account[] | null> {
  const req = minimaxRequestFor(await $.env.get('MINIMAX_AUTH_TOKEN'))
  if (!req) return null
  try {
    const res = await $.http.fetch(req.url, { headers: req.headers })
    return res.ok ? quotaFromMinimax(JSON.parse(res.text)) : null
  } catch {
    return null
  }
}

async function refreshProviderQuota($: EngineInterface, provider: PolledProvider): Promise<void> {
  const startedAt = await $.clock.now()
  const inFlight = quotaFetchingSince[provider]
  if (inFlight !== undefined && startedAt - inFlight < FETCH_GIVE_UP_MS) return
  quotaFetchingSince[provider] = startedAt
  try {
    const heldAll = (await read($, quotas)) ?? {}
    const prev = heldAll[provider]
    const accounts = provider === 'zai' ? await fetchZaiPool($, prev) : await fetchMinimax($)
    const now = await $.clock.now()
    await update($, quotas, cur => {
      const base: PoolQuotas = { ...(cur ?? {}) }
      const existing = base[provider]
      base[provider] = accounts
        ? { accounts, at: now }
        : existing && now - existing.at < QUOTA_STALE_MS
          ? existing
          : null
      return base
    })
  } finally {
    quotaFetchingSince[provider] = undefined
  }
}

/** Ask the gateway for every upstream's quota at once, so switching models needs no new request. */
async function refreshGatewayQuotas($: EngineInterface): Promise<void> {
  if (gatewayFetching) return
  gatewayFetching = true
  try {
    const [baseUrl, authToken, apiKey] = await Promise.all([
      $.env.get('ANTHROPIC_BASE_URL'),
      $.env.get('ANTHROPIC_AUTH_TOKEN'),
      $.env.get('ANTHROPIC_API_KEY'),
    ])
    const req = gatewayQuotaRequestFor(baseUrl, authToken || apiKey)
    if (!req) return
    let providers: Record<string, Account[]> | null = null
    let absent = false
    try {
      const res = await $.http.fetch(req.url, { headers: req.headers })
      absent = res.status === 404 || res.status === 405
      providers = res.ok ? quotasFromGateway(JSON.parse(res.text)) : null
      absent ||= res.ok && providers === null
    } catch {
      // Unreachable or not JSON: try again next minute.
    }
    const now = await $.clock.now()
    if (absent) gatewayNextAt = now + NO_REPORT_MS
    await update($, quotas, cur => {
      const held = cur?.gateway
      const keep = !absent && held && now - held.at < QUOTA_STALE_MS ? held : null
      return { ...(cur ?? {}), gateway: providers ? { providers, at: now } : keep }
    })
  } finally {
    gatewayFetching = false
  }
}

async function hasQuotaCredentials($: EngineInterface, provider: PolledProvider): Promise<boolean> {
  if (provider === 'zai') return parseZaiTokens(await $.env.get('ZAI_AUTH_TOKENS')).length > 0
  return minimaxRequestFor(await $.env.get('MINIMAX_AUTH_TOKEN')) !== null
}

async function poll($: EngineInterface): Promise<void> {
  if (!drawn) return
  const now = await $.clock.now()
  const tasks: Promise<void>[] = []

  if (modelsPolledAt === undefined || now - modelsPolledAt >= MODELS_EVERY_MS) {
    modelsPolledAt = now
    tasks.push(refreshModels($))
  }

  const model = await $.session.model()
  if (upstreamOf(model) && now >= gatewayNextAt) {
    gatewayNextAt = now + QUOTA_EVERY_MS
    tasks.push(refreshGatewayQuotas($))
  }

  const provider = providerOf(model)
  if ((provider === 'zai' || provider === 'minimax') && (await hasQuotaCredentials($, provider))) {
    const lastAt = polledAt[provider]
    if (lastAt === undefined || now - lastAt >= QUOTA_EVERY_MS) {
      polledAt[provider] = now
      tasks.push(refreshProviderQuota($, provider))
    }
  }

  if (tasks.length > 0) await Promise.all(tasks)
}

// ─── Drawing ─────────────────────────────────────────────────────────────────

type Run = { text: string; color?: string; bold?: boolean }

const SEP: Run = { text: ' · ', color: GRAY }

function gauge(label: string, pct: number, extra: string): Run[] {
  const color = colorForPct(pct)
  const { filled, track } = bar(pct, BAR_CELLS)
  return [
    { text: `${label} `, color: GRAY },
    { text: filled, color },
    { text: track, color: TRACK },
    { text: ` ${pct.toFixed(0)}%`, color, bold: true },
    ...(extra ? [{ text: ` ${extra}`, color: GRAY }] : []),
  ]
}

function ctxRuns(tokens: number | undefined, effectiveWindow: number | undefined): Run[] {
  const winText = effectiveWindow && effectiveWindow > 0 ? fmtK(effectiveWindow) : ''
  if (tokens === undefined || !effectiveWindow || effectiveWindow <= 0) {
    return [{ text: winText ? `CTX -- ${winText}` : 'CTX --', color: GRAY }]
  }
  return gauge('CTX', (tokens / effectiveWindow) * 100, winText)
}

function planQuotaRuns(tag: string, accounts: readonly Account[], now: number): Run[] {
  const pick = poolPick(accounts, now)
  if (pick.kind === 'none') {
    const back = pick.backAt === null ? '' : ` 恢复 ${resetText(pick.backAt, now)}`
    return [
      { text: `${tag} `, color: WHITE },
      { text: '无可用', color: RED, bold: true },
      ...(back ? [{ text: back, color: GRAY }] : []),
    ]
  }
  const part = (label: '5H' | '7D', w: QuotaWindow | undefined, at: number | null): Run[] =>
    w ? gauge(label, w.pct, resetText(at, now)) : [{ text: `${label} --`, color: GRAY }]
  if (pick.kind !== 'windows') {
    return [{ text: `${tag} `, color: WHITE }, ...part('5H', undefined, null), SEP, ...part('7D', undefined, null)]
  }
  const head = pick.totalCount > 1 ? `${tag} ${pick.openCount}/${pick.totalCount} ` : `${tag} `
  return [{ text: head, color: WHITE }, ...part('5H', pick.five, pick.fiveAt), SEP, ...part('7D', pick.week, pick.weekAt)]
}

/** What the gateway says of the model's own upstream: its plan windows, else its balance. */
function gatewayQuotaRuns(upstream: string, accounts: readonly Account[], now: number): Run[] {
  if (accounts.some(a => a.windows.length > 0)) return planQuotaRuns(upstream, accounts.filter(a => a.windows.length > 0), now)
  const balance = (accounts.find(a => a.isCurrent && a.balance) ?? accounts.find(a => a.balance))?.balance
  return balance ? [{ text: `${upstream} `, color: WHITE }, { text: '余额 ', color: GRAY }, { text: balance, color: WHITE, bold: true }] : []
}

function minimaxQuotaRuns(accounts: readonly Account[], now: number): Run[] {
  const account = accounts[0]
  const five = account ? windowOf(account, '5H', now) : undefined
  const week = account ? windowOf(account, '7D', now) : undefined
  const part = (label: '5H' | '7D', w: QuotaWindow | undefined): Run[] => {
    if (!w) return [{ text: `${label} --`, color: GRAY }]
    const reset = resetText(w.resetsAt, now)
    if (w.pct >= 100) {
      return [
        { text: `${label} `, color: GRAY },
        { text: '已满', color: RED, bold: true },
        ...(reset ? [{ text: ` 恢复 ${reset}`, color: GRAY }] : []),
      ]
    }
    return gauge(label, w.pct, reset)
  }
  return [{ text: 'MM ', color: WHITE }, ...part('5H', five), SEP, ...part('7D', week)]
}

/** `pool/<model>` is served by whichever member has it; `pool/<member>:<model>` is not shared. */
const isShared = (id: string | undefined) => /^pool\/[^:]+$/i.test((id ?? '').trim())

function poolMetaRuns(id: string | undefined, meta: ModelMeta | undefined): Run[] {
  const out = meta?.maxOutputTokens && meta.maxOutputTokens > 0 ? `OUT ${fmtK(meta.maxOutputTokens)}` : ''
  return [
    ...(isShared(id) ? [{ text: out ? '共享池 ' : '共享池', color: WHITE }] : []),
    ...(out ? [{ text: out, color: GRAY }] : []),
  ]
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    resetRuntimeState()
    const started = await next(e)
    if (!(await isActiveGateway($))) return started
    $.clock.every(DRAWN_CHECK_MS, () => void poll($).catch(() => {}))
    return started
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      await update($, steps, () => [])
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    pluginPrompt = e.origin?.kind === 'plugin'
    const r = await next(e)
    if (r.drop !== undefined) pluginPrompt = false
    return r
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      pluginTurn = pluginPrompt ? e.turnId : undefined
      pluginPrompt = false
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (!(await isActiveGateway($))) return yield* next(e)
    if (e.agentId !== undefined || e.turnId === pluginTurn) return yield* next(e)
    const sessionId = await $.session.id()
    const stream = next(e)

    const sentAt = await $.clock.now()
    let firstAt: number | undefined
    let secondAt: number | undefined
    let stop: { chunk: TurnStepStopChunk; at: number } | undefined
    let r = await stream.next()
    while (!r.done) {
      const at = await $.clock.now()
      if (r.value.kind === 'stop') stop = { chunk: r.value, at }
      else if (isContent(r.value)) {
        if (firstAt === undefined) firstAt = at
        else secondAt ??= at
      }
      yield r.value
      r = await stream.next()
    }

    // A stall is a gap between two content chunks: the stream was under way and
    // stopped. A wait before the first one is the model's time to first token.
    const stalled = firstAt !== undefined && secondAt !== undefined && secondAt - firstAt > STALL_MS
    const served = (r.value.serverToolUses?.length ?? 0) > 0
    const step =
      stop && firstAt !== undefined && !stalled && !served
        ? stepOf(sessionId, e.model, stop.chunk, sentAt, firstAt, stop.at)
        : undefined
    if (step) {
      await update($, steps, held => [...(held ?? []).filter(s => s.sessionId === sessionId), step].slice(-KEEP))
    }
    return r.value
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (!(await isActiveGateway($))) return next(e)
    drawn = true
    const hint = await next(e)
    const [sessionId, id, timed, heldCatalog, heldQuotas, usage, now, zaiTokensEnv, minimaxTokenEnv] = await Promise.all([
      $.session.id(),
      $.session.model(),
      read($, steps),
      read($, catalog),
      read($, quotas),
      $.session.usage(),
      $.clock.now(),
      $.env.get('ZAI_AUTH_TOKENS'),
      $.env.get('MINIMAX_AUTH_TOKEN'),
    ])
    const { Box, Text } = $.ui.resolve(e)

    const meta = resolveModelMeta(id, heldCatalog?.models)
    const effectiveWindow = resolveContextWindow(id, usage.context.window, heldCatalog?.models)
    const ctx = ctxRuns(usage.context.tokens, effectiveWindow)

    const provider = providerOf(id)
    const upstream = upstreamOf(id)
    const held = heldQuotas?.gateway
    const reported =
      upstream && held && now - held.at < QUOTA_STALE_MS
        ? gatewayQuotaRuns(upstream, held.providers[upstream] ?? [], now)
        : []
    const middleRuns =
      reported.length > 0
        ? reported
        : provider === 'zai' && parseZaiTokens(zaiTokensEnv).length > 0
        ? planQuotaRuns('zai', (heldQuotas?.zai?.accounts ?? []).filter(a => Array.isArray(a.windows)), now)
        : provider === 'minimax' && minimaxRequestFor(minimaxTokenEnv) !== null
          ? minimaxQuotaRuns((heldQuotas?.minimax?.accounts ?? []).filter(a => Array.isArray(a.windows)), now)
          : poolMetaRuns(id, meta)

    const speed = speedOf((timed ?? []).filter(s => s.sessionId === sessionId), id)
    const tps: Run[] = speed
      ? [
          { text: 'TPS ', color: GRAY },
          { text: speed.tps.toFixed(0), color: WHITE, bold: true },
          { text: ' TTFT ', color: GRAY },
          { text: `${speed.ttft.toFixed(1)}s`, color: WHITE },
        ]
      : [{ text: 'TPS --', color: GRAY }]

    const runs: Run[] = [
      ...(id ? [{ text: `${modelLabel(id, true)} `, color: LBLUE, bold: true }] : []),
      ...ctx,
      ...(middleRuns.length > 0 ? [SEP, ...middleRuns] : []),
      SEP,
      ...tps,
    ]

    const line = (
      <Text wrap="truncate-end">
        {...runs.filter(r => r.text).map(r => (r.color ? <Text color={r.color} bold={r.bold}>{r.text}</Text> : r.text))}
      </Text>
    )

    return (
      <Box flexDirection="row" flexWrap="wrap">
        {line}
        <Box marginLeft={2}>{hint}</Box>
      </Box>
    )
  })
}
