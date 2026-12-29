import type { On, TurnStepChunk, TurnStepResult, TurnStepServerToolUse, TurnUsage } from 'claude-code'
import type { Engine, MockClock, Mounted } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'

import { bar, colorForPct, fmtK, isContent, modelLabel, normalizeModelId, resetText, speedOf } from '../hooks/figures'
import {
  isCustomGateway,
  modelsRequestOf,
  parseModelsResponse,
  resolveContextWindow,
  resolveModelMeta,
} from '../hooks/models'
import {
  MINIMAX_QUOTA_URL,
  ZAI_QUOTA_URL,
  hasReset,
  minimaxRequestFor,
  parseZaiTokens,
  poolPick,
  providerOf,
  quotaFromMinimax,
  quotaWindowsFromZai,
  quotasFromGateway,
  upstreamOf,
  zaiRequestFor,
} from '../hooks/quota'

const GATEWAY_URL = 'https://gateway.example.com'
const MODELS_URL = `${GATEWAY_URL}/v1/models`
const HOUR = 3_600_000
const DAY = 24 * HOUR

const NOW = Date.parse('2026-12-13T10:00:00Z')
const FIVE_RESET = NOW + 3 * HOUR
const WEEK_RESET = NOW + 4 * DAY

const makeZaiReport = (fivePct: number, weekPct: number, fiveReset = FIVE_RESET, weekReset = WEEK_RESET) => ({
  code: 200,
  msg: 'Operation successful',
  data: {
    limits: [
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: fivePct, nextResetTime: fiveReset },
      { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: weekPct, nextResetTime: weekReset },
    ],
  },
  success: true,
})

const makeMinimaxReport = (
  fiveRemaining = 99,
  weekRemaining = 62,
  endTime = FIVE_RESET,
  weeklyEndTime = WEEK_RESET,
  statusCode = 0,
) => ({
  model_remains: [
    {
      model_name: 'general',
      end_time: endTime,
      weekly_end_time: weeklyEndTime,
      current_interval_remaining_percent: fiveRemaining,
      current_weekly_remaining_percent: weekRemaining,
    },
  ],
  base_resp: { status_code: statusCode },
})

const MODELS_PAYLOAD = {
  object: 'list',
  data: [
    { id: 'pool/alice:glm-5.4', context_window: 1_048_576, max_output_tokens: 131_072, owned_by: 'zai' },
    { id: 'pool/alice:minimax-m4', context_window: 1_000_000, max_output_tokens: 262_144, owned_by: 'minimax' },
    { id: 'pool/gpt-5', context_window: 800_000, max_output_tokens: 128_000, owned_by: 'openai' },
    { id: 'pool/ark-glm-5.2', context_window: 936_000, max_output_tokens: 131_072, owned_by: 'ark' },
    { id: 'pool/new-dynamic-model', context_window: 384_000, max_output_tokens: 64_000, owned_by: 'pool' },
  ],
}

type World = {
  clock: MockClock
  asked: { url: string; headers: Record<string, string> }[]
  sessionId: string
  model: string
  context: { tokens?: number; window: number }
  modelsStatus: 'up' | 'failing' | 'down'
  modelsPayload: unknown
  zaiStatus: 'up' | 'failing' | 'down'
  zaiReports: Record<string, unknown>
  gatewayQuotas?: unknown
  minimaxStatus: 'up' | 'failing' | 'down'
  minimaxReport: unknown
  nextTurn: string
  gaps: [number, number, number]
  /** Chunks to yield instead of the default thinking / text / stop, each after its own wait (ms). */
  script?: readonly (readonly [number, TurnStepChunk])[]
  stopReason: TurnStepResult['stopReason']
  usage: TurnUsage
  serverToolUses?: TurnStepServerToolUse[]
}

const DEFAULT_USAGE: TurnUsage = {
  input_tokens: 100,
  output_tokens: 300,
  cache_read_input_tokens: 50_000,
  cache_creation_input_tokens: 0,
  model: 'pool/gpt-5',
}

function engine(
  $: Engine,
  on: On,
  given: Partial<Omit<World, 'clock' | 'asked'>> & { env?: Record<string, string> } = {},
): World {
  const {
    env = {
      ANTHROPIC_BASE_URL: GATEWAY_URL,
      ANTHROPIC_AUTH_TOKEN: 'gateway-test-token',
      ZAI_AUTH_TOKENS: 'fakekey001.secretA,fakekey002.secretB',
      MINIMAX_AUTH_TOKEN: 'fake-minimax-token',
    },
    ...rest
  } = given

  const w: World = {
    clock: mock.clock(on, { now: NOW }),
    asked: [],
    sessionId: 's-1',
    model: 'pool/gpt-5',
    context: { tokens: 160_000, window: 200_000 },
    modelsStatus: 'up',
    modelsPayload: MODELS_PAYLOAD,
    zaiStatus: 'up',
    zaiReports: {
      'fakekey001.secretA': makeZaiReport(12, 35),
      'fakekey002.secretB': makeZaiReport(45, 20),
    },
    minimaxStatus: 'up',
    minimaxReport: makeMinimaxReport(99, 62),
    nextTurn: 'u-1',
    gaps: [800, 1_000, 1_000],
    stopReason: 'end_turn',
    usage: DEFAULT_USAGE,
    ...rest,
  }

  mock.env(on, env)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: w.sessionId }))
  on('session.model', () => ({ value: w.model }))
  on('session.usage', () => ({ value: { startedAt: 0, context: w.context, rateLimits: [] } }))
  on('http.fetch', (_, e) => {
    const headers = { ...e.init?.headers }
    w.asked.push({ url: e.url, headers })

    if (e.url === MODELS_URL || e.url.endsWith('/v1/models')) {
      if (w.modelsStatus === 'down') return { deny: 'connection refused' }
      if (w.modelsStatus === 'failing') return { value: { status: 502, ok: false, headers: {}, text: 'bad gateway' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(w.modelsPayload) } }
    }

    if (e.url.endsWith('/v1/magpie/quotas') && w.gatewayQuotas !== undefined) {
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(w.gatewayQuotas) } }
    }

    if (e.url === ZAI_QUOTA_URL) {
      if (w.zaiStatus === 'down') return { deny: 'connection refused' }
      if (w.zaiStatus === 'failing') return { value: { status: 502, ok: false, headers: {}, text: 'bad gateway' } }
      const tok = headers.Authorization ?? ''
      const rep = w.zaiReports[tok]
      if (rep === undefined) return { value: { status: 401, ok: false, headers: {}, text: 'unauthorized' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(rep) } }
    }

    if (e.url === MINIMAX_QUOTA_URL) {
      if (w.minimaxStatus === 'down') return { deny: 'connection refused' }
      if (w.minimaxStatus === 'failing') return { value: { status: 502, ok: false, headers: {}, text: 'bad gateway' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(w.minimaxReport) } }
    }

    return { value: { status: 404, ok: false, headers: {}, text: 'not found' } }
  })

  on('prompt.submit', async (_, e) => {
    await $.turn.start({ text: e.text, turnId: w.nextTurn })
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.hint}</Text>
  })
  on('turn.step', async function* (_, e): AsyncGenerator<TurnStepChunk, TurnStepResult> {
    const [toFirst, toText, toStop] = w.gaps
    const usage = { ...w.usage, model: w.usage.model || w.model }
    if (w.script) {
      for (const [gap, chunk] of w.script) {
        await w.clock.sleep(gap)
        yield chunk
      }
    } else {
      await w.clock.sleep(toFirst)
      yield { kind: 'thinking', index: 0, text: '' }
      await w.clock.sleep(toText)
      yield { kind: 'text', index: 1, text: 'done' }
      await w.clock.sleep(toStop)
      yield { kind: 'stop', stopReason: w.stopReason, usage }
    }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'done',
      toolUses: [],
      stopReason: w.stopReason,
      usage,
      ...(w.serverToolUses ? { serverToolUses: w.serverToolUses } : {}),
    }
  })

  return w
}

async function step($: Engine, w: World, input: { turnId?: string; agentId?: string } = {}) {
  const run = (async () => {
    for await (const _ of $.turn.step({ turnId: 'u-1', index: 0, model: w.model, messageCount: 1, ...input })) {
    }
  })()
  for (const ms of w.script ? w.script.map(([gap]) => gap) : w.gaps) await w.clock.advance(ms)
  await run
}

async function turn($: Engine, w: World, origin: { kind: 'composer' } | { kind: 'plugin'; name: string }, turnId: string) {
  w.nextTurn = turnId
  await $.prompt.submit({ text: `prompt of ${turnId}`, origin, wait: false })
  await step($, w, { turnId })
}

const HINT = {
  plugin: 'statusline-pool',
  surface: 'terminal',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  viewport: { columns: 140, rows: 40 },
} as const

const START = { cwd: '/w', surface: 'terminal', isInteractive: true } as const

type Drawing = Mounted<'terminal', 'PromptHint'>
type Drawn = string | { type: string; props?: Record<string, unknown>; children?: Drawn[] }

const textOf = (node: Drawn): string => (typeof node === 'string' ? node : (node.children ?? []).map(textOf).join(''))

async function lines(ui: Drawing) {
  const box = await ui.find({ type: 'Box' })
  return ((box?.children ?? []) as Drawn[]).map(row => ({
    text: textOf(row),
    wrap: typeof row === 'string' ? undefined : row.props?.wrap,
  }))
}

const rows = async (ui: Drawing) => (await lines(ui)).map(row => row.text)
const firstRow = async (ui: Drawing) => (await rows(ui))[0]

describe('end-to-end model switching (pool / zai / minimax)', () => {
  test('switches dynamic /v1/models context window, provider quota, and per-model TPS live', async ($, on) => {
    const w = engine($, on)
    await $.session.start(START)
    await w.clock.settle()
    expect(w.asked).toEqual([])

    const ui = await $.ui.mount(HINT)
    // Before /v1/models arrives: falls back to usage.context.window (200k -> 80%) and omits empty OUT/quota block.
    expect(await firstRow(ui)).toBe('gpt-5 CTX ████░ 80% 200k · 共享池 · TPS --')
    expect((await rows(ui))[1]).toBe('? for shortcuts')
    expect((await lines(ui))[0]!.wrap).toBe('truncate-end')

    // After first poll tick: fetches `/v1/models` with Bearer token, does NOT poll zai or minimax.
    await w.clock.advance(2_000)
    expect(w.asked).toEqual([
      {
        url: MODELS_URL,
        headers: { Accept: 'application/json', Authorization: 'Bearer gateway-test-token' },
      },
    ])
    // Now uses real 800k context window (160k / 800k = 20%) and OUT 128k.
    expect(await firstRow(ui)).toBe('gpt-5 CTX █░░░░ 20% 800k · 共享池 OUT 128k · TPS --')

    // Record a request on gpt-5 (300 tokens / 2s = 150 TPS, 0.8s TTFT).
    w.usage = { ...DEFAULT_USAGE, model: 'pool/gpt-5', output_tokens: 300 }
    await step($, w)
    expect(await firstRow(ui)).toBe('gpt-5 CTX █░░░░ 20% 800k · 共享池 OUT 128k · TPS 150 TTFT 0.8s')

    // Switch to GLM model (`pool/alice:glm-5.4`) with ZAI_AUTH_TOKENS configured:
    // - Immediate switch to 1.0M context window from /v1/models, zai quota section, and empty TPS for this model.
    w.model = 'pool/alice:glm-5.4'
    w.context = { tokens: 209_715, window: 200_000 }
    await ui.redraw()
    expect(await firstRow(ui)).toBe('alice:glm-5.4 CTX █░░░░ 20% 1.0M · zai 5H -- · 7D -- · TPS --')

    // Next tick polls both ZAI_AUTH_TOKENS concurrently with bare Authorization header (no Bearer).
    await w.clock.advance(2_000)
    const zaiCalls = w.asked.filter(a => a.url === ZAI_QUOTA_URL)
    expect(zaiCalls).toHaveLength(2)
    expect(zaiCalls.map(c => c.headers.Authorization).sort()).toEqual(['fakekey001.secretA', 'fakekey002.secretB'])
    expect(w.asked.filter(a => a.url === MINIMAX_QUOTA_URL)).toHaveLength(0)

    // Pool picks least used 5H (12% from key1) and least used 7D (20% from key2), 2/2 usable.
    const fiveStr = resetText(FIVE_RESET, w.clock.now())
    const weekStr = resetText(WEEK_RESET, w.clock.now())
    expect(await firstRow(ui)).toBe(
      `alice:glm-5.4 CTX █░░░░ 20% 1.0M · zai 2/2 5H █░░░░ 12% ${fiveStr} · 7D █░░░░ 20% ${weekStr} · TPS --`,
    )

    // Request on glm-5.4 records its own TPS (400 tokens / 2s = 200 TPS).
    w.usage = { ...DEFAULT_USAGE, model: 'alice:glm-5.4', output_tokens: 400 }
    w.gaps = [500, 1_000, 1_000]
    await step($, w)
    expect(await firstRow(ui)).toBe(
      `alice:glm-5.4 CTX █░░░░ 20% 1.0M · zai 2/2 5H █░░░░ 12% ${fiveStr} · 7D █░░░░ 20% ${weekStr} · TPS 200 TTFT 0.5s`,
    )

    // Switch to MiniMax model (`pool/alice:minimax-m4`) with MINIMAX_AUTH_TOKEN configured:
    // - Immediate switch to MM section, 1.0M window, and TPS -- (glm's speed does not leak).
    w.model = 'pool/alice:minimax-m4'
    w.context = { tokens: undefined, window: 200_000 }
    await ui.redraw()
    expect(await firstRow(ui)).toBe('alice:minimax-m4 CTX -- 1.0M · MM 5H -- · 7D -- · TPS --')

    // Next tick fetches MiniMax remains with Bearer token.
    await w.clock.advance(2_000)
    const mmCalls = w.asked.filter(a => a.url === MINIMAX_QUOTA_URL)
    expect(mmCalls).toHaveLength(1)
    expect(mmCalls[0]!.headers.Authorization).toBe('Bearer fake-minimax-token')
    expect(await firstRow(ui)).toBe(
      `alice:minimax-m4 CTX -- 1.0M · MM 5H ░░░░░ 1% ${fiveStr} · 7D ██░░░ 38% ${weekStr} · TPS --`,
    )

    // Switch back to zai: cached quota AND glm's previous TPS appear immediately with zero wait.
    w.model = 'pool/alice:glm-5.4'
    w.context = { tokens: 209_715, window: 200_000 }
    await ui.redraw()
    expect(await firstRow(ui)).toBe(
      `alice:glm-5.4 CTX █░░░░ 20% 1.0M · zai 2/2 5H █░░░░ 12% ${fiveStr} · 7D █░░░░ 20% ${weekStr} · TPS 200 TTFT 0.5s`,
    )

    // Switch to Ark-routed GLM (`pool/ark-glm-5.2`): treated as generic pool model, no extra quota polls.
    const quotaCountBefore = w.asked.filter(a => a.url === ZAI_QUOTA_URL || a.url === MINIMAX_QUOTA_URL).length
    w.model = 'pool/ark-glm-5.2'
    w.context = { tokens: 187_200, window: 200_000 }
    await ui.redraw()
    expect(await firstRow(ui)).toBe('ark-glm-5.2 CTX █░░░░ 20% 936k · 共享池 OUT 128k · TPS --')
    await w.clock.advance(60_000)
    await w.clock.advance(60_000)
    const quotaCountAfter = w.asked.filter(a => a.url === ZAI_QUOTA_URL || a.url === MINIMAX_QUOTA_URL).length
    expect(quotaCountAfter).toBe(quotaCountBefore)

    await ui.unmount()
  })

  test('gracefully degrades GLM and MiniMax to generic pool display with zero quota requests when tokens are unset', async ($, on) => {
    const w = engine($, on, {
      model: 'pool/alice:glm-5.4',
      context: { tokens: 209_715, window: 200_000 },
      env: {
        ANTHROPIC_BASE_URL: GATEWAY_URL,
        ANTHROPIC_AUTH_TOKEN: 'gateway-test-token',
      },
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)

    // Before /v1/models arrives: no ugly `zai 5H -- · 7D --`, falls back cleanly to usage window.
    expect(await firstRow(ui)).toBe('alice:glm-5.4 CTX █████ 105% 200k · TPS --')

    // After /v1/models arrives: shows real 1.0M window + OUT 128k, and ZERO zai quota requests.
    await w.clock.advance(2_000)
    expect(await firstRow(ui)).toBe('alice:glm-5.4 CTX █░░░░ 20% 1.0M · OUT 128k · TPS --')
    await w.clock.advance(60_000)
    expect(w.asked.filter(a => a.url === ZAI_QUOTA_URL)).toHaveLength(0)

    // Switch to MiniMax without MINIMAX_AUTH_TOKEN: shows OUT 256k and makes ZERO MiniMax requests.
    w.model = 'pool/alice:minimax-m4'
    w.context = { tokens: undefined, window: 200_000 }
    await ui.redraw()
    expect(await firstRow(ui)).toBe('alice:minimax-m4 CTX -- 1.0M · OUT 256k · TPS --')
    await w.clock.advance(2_000)
    await w.clock.advance(60_000)
    expect(w.asked.filter(a => a.url === MINIMAX_QUOTA_URL)).toHaveLength(0)
    expect(w.asked.filter(a => a.url === ZAI_QUOTA_URL)).toHaveLength(0)

    await ui.unmount()
  })

  test('renders zai single-account and full exhaustion recovery time', async ($, on) => {
    const w = engine($, on, {
      model: 'zhipu/glm-5.4',
      context: { tokens: 104_858, window: 200_000 },
      modelsPayload: {
        data: [{ id: 'zhipu/glm-5.4', context_window: 1_048_576, max_output_tokens: 131_072 }],
      },
      env: {
        ANTHROPIC_BASE_URL: GATEWAY_URL,
        ANTHROPIC_AUTH_TOKEN: 'gateway-test-token',
        ZAI_AUTH_TOKENS: 'singlekey1.secret',
      },
      zaiReports: {
        'singlekey1.secret': makeZaiReport(10, 30),
      },
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await w.clock.advance(2_000)
    const fiveStr = resetText(FIVE_RESET, w.clock.now())
    const weekStr = resetText(WEEK_RESET, w.clock.now())
    // Single zai account shows `zai 5H ...` without `1/1`.
    expect(await firstRow(ui)).toBe(
      `zhipu/glm-5.4 CTX █░░░░ 10% 1.0M · zai 5H █░░░░ 10% ${fiveStr} · 7D ██░░░ 30% ${weekStr} · TPS --`,
    )

    // When 5H hits 100%, shows `zai 无可用 恢复 HH:MM`.
    w.zaiReports['singlekey1.secret'] = makeZaiReport(100, 30, FIVE_RESET, WEEK_RESET)
    await w.clock.advance(60_000)
    expect(await firstRow(ui)).toBe(`zhipu/glm-5.4 CTX █░░░░ 10% 1.0M · zai 无可用 恢复 ${fiveStr} · TPS --`)
    await ui.unmount()
  })

  test('renders MiniMax full-window red alert with recovery time', async ($, on) => {
    const w = engine($, on, {
      model: 'pool/alice:minimax-m4',
      context: { tokens: 100_000, window: 200_000 },
      minimaxReport: makeMinimaxReport(0, 62, FIVE_RESET, WEEK_RESET),
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await w.clock.advance(2_000)
    const fiveStr = resetText(FIVE_RESET, w.clock.now())
    const weekStr = resetText(WEEK_RESET, w.clock.now())
    expect(await firstRow(ui)).toBe(
      `alice:minimax-m4 CTX █░░░░ 10% 1.0M · MM 5H 已满 恢复 ${fiveStr} · 7D ██░░░ 38% ${weekStr} · TPS --`,
    )
    await ui.unmount()
  })

  test('falls back to usage.context.window before /v1/models arrives and updates dynamically after', async ($, on) => {
    const w = engine($, on, {
      model: 'pool/new-dynamic-model',
      context: { tokens: 192_000, window: 200_000 },
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    // Before /v1/models arrives: uses usage.context.window (200k -> 96%).
    expect(await firstRow(ui)).toBe('new-dynamic-model CTX █████ 96% 200k · 共享池 · TPS --')

    // After /v1/models arrives: updates to real 384k window (50%) and OUT 64k.
    await w.clock.advance(2_000)
    expect(await firstRow(ui)).toBe('new-dynamic-model CTX ███░░ 50% 384k · 共享池 OUT 64k · TPS --')
    await ui.unmount()
  })

  test('passes through untouched on official api.anthropic.com or when filtered out by STATUSLINE_POOL_HOSTS', async ($, on) => {
    const wOfficial = engine($, on, {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        ANTHROPIC_AUTH_TOKEN: 'anthropic-token',
        ZAI_AUTH_TOKENS: 'fakekey001.secretA',
      },
      model: 'claude-sonnet-4-6',
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await step($, wOfficial)
    await wOfficial.clock.advance(60_000)
    expect(await rows(ui)).toEqual([])
    expect(wOfficial.asked).toEqual([])
    await ui.unmount()
  })

  test('respects STATUSLINE_POOL_HOSTS allowlist end-to-end (rejects non-matching and activates matching)', async ($, on) => {
    const wFiltered = engine($, on, {
      env: {
        ANTHROPIC_BASE_URL: 'https://other-gateway.example.com',
        ANTHROPIC_AUTH_TOKEN: 'gateway-test-token',
        STATUSLINE_POOL_HOSTS: 'my-gateway.example.com, team-pool',
      },
      model: 'pool/gpt-5',
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await step($, wFiltered)
    await wFiltered.clock.advance(60_000)
    expect(await rows(ui)).toEqual([])
    expect(wFiltered.asked).toEqual([])
    await ui.unmount()
  })

  test('activates end-to-end when ANTHROPIC_BASE_URL matches STATUSLINE_POOL_HOSTS', async ($, on) => {
    const wMatched = engine($, on, {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.my-gateway.example.com',
        ANTHROPIC_API_KEY: 'api-key-fallback',
        STATUSLINE_POOL_HOSTS: 'my-gateway.example.com, team-pool',
      },
      model: 'pool/gpt-5',
      context: { tokens: 160_000, window: 200_000 },
    })

    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await wMatched.clock.advance(2_000)
    expect(wMatched.asked).toEqual([
      {
        url: 'https://api.my-gateway.example.com/v1/models',
        headers: { Accept: 'application/json', Authorization: 'Bearer api-key-fallback' },
      },
    ])
    expect(await firstRow(ui)).toBe('gpt-5 CTX █░░░░ 20% 800k · 共享池 OUT 128k · TPS --')
    await ui.unmount()
  })

  test('does not issue network requests in non-interactive (-p) sessions until drawn', async ($, on) => {
    const w = engine($, on, { model: 'pool/alice:glm-5.4' })
    await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
    await step($, w)
    await w.clock.advance(60_000)
    expect(w.asked).toEqual([])

    const ui = await $.ui.mount(HINT)
    await w.clock.advance(2_000)
    expect(w.asked.some(a => a.url === MODELS_URL)).toBe(true)
    expect(w.asked.some(a => a.url === ZAI_QUOTA_URL)).toBe(true)
    await ui.unmount()
  })

  test('keeps last good quota through failures for 15 minutes, then clears', async ($, on) => {
    const w = engine($, on, { model: 'pool/alice:minimax-m4' })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await w.clock.advance(2_000)
    expect(await firstRow(ui)).toContain('MM 5H ░░░░░ 1% ')

    w.minimaxStatus = 'down'
    await w.clock.advance(60_000)
    expect(await firstRow(ui)).toContain('MM 5H ░░░░░ 1% ')

    for (let i = 1; i < 15; i++) await w.clock.advance(60_000)
    expect(await firstRow(ui)).toContain('MM 5H -- · 7D --')
    await ui.unmount()
  })

  test('filters subagent, plugin turn, stalled retry, server tool uses, and clears on /clear & /resume', async ($, on) => {
    const w = engine($, on, { model: 'pool/gpt-5' })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)

    // Subagent excluded.
    await step($, w, { agentId: 'sub-1' })
    expect(await firstRow(ui)).toMatch(/TPS --$/)

    // Stalled retry excluded.
    w.gaps = [800, 8_000, 1_000]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS --$/)

    // Server tool use excluded.
    w.gaps = [800, 1_000, 1_000]
    w.serverToolUses = [{ id: 'srv-1', name: 'advisor', input: {}, startedAt: NOW, endedAt: NOW + 500 }]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS --$/)
    w.serverToolUses = undefined

    // Normal user turn counted.
    await turn($, w, { kind: 'composer' }, 'u-1')
    expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)

    // Plugin turn excluded.
    w.gaps = [3_000, 1_000, 9_000]
    await turn($, w, { kind: 'plugin', name: 'keepalive' }, 'k-1')
    expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)

    // /clear and /resume reset speed.
    for (const reason of ['clear', 'resume'] as const) {
      w.gaps = [800, 1_000, 1_000]
      await step($, w)
      expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)
      await $.session.end({ reason, sessionId: w.sessionId, resume: { id: w.sessionId } })
      expect(await firstRow(ui)).toMatch(/TPS --$/)
    }

    await ui.unmount()
  })

  test('attributes a routed response to the session model and times it from its first content chunk', async ($, on) => {
    const w = engine($, on, { model: 'pool/dai:minimax-m3.1-flash' })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    const routed = { ...DEFAULT_USAGE, model: 'group/personal-dai-minimax-m3-1-flash', output_tokens: 200 }
    const clear = () => $.session.end({ reason: 'clear', sessionId: w.sessionId, resume: { id: w.sessionId } })

    // The gateway answers under its own routed id; the step belongs to the model the session names.
    // 200 tokens over the 2s from the first content chunk to the stop = 100 TPS, TTFT 0.8s.
    w.usage = routed
    await step($, w)
    expect(await firstRow(ui)).toMatch(/^dai:minimax-m3\.1-flash .*TPS 100 TTFT 0\.8s$/)

    // Another model's routed id does not leak into this one's figures.
    w.model = 'pool/alice:minimax-m4'
    await ui.redraw()
    expect(await firstRow(ui)).toMatch(/TPS --$/)
    w.model = 'pool/dai:minimax-m3.1-flash'
    await clear()

    // A wait of 7s before the first content chunk is the model's time to first token, not a stall:
    // counted, TTFT 7.0s, 300 tokens / 1.0s = 300 TPS.
    w.usage = { ...routed, output_tokens: 300 }
    w.script = [
      [7_000, { kind: 'text', index: 0, text: 'ok' }],
      [1_000, { kind: 'stop', stopReason: 'end_turn', usage: w.usage }],
    ]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS 300 TTFT 7\.0s$/)
    await clear()

    // A gap between two content chunks is a mid-stream stall: still excluded.
    w.script = [
      [500, { kind: 'text', index: 0, text: 'o' }],
      [8_000, { kind: 'text', index: 0, text: 'k' }],
      [500, { kind: 'stop', stopReason: 'end_turn', usage: routed }],
    ]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS --$/)
    await clear()

    // No content chunk at all (the stop only): nothing to time.
    w.script = [[1_000, { kind: 'stop', stopReason: 'end_turn', usage: routed }]]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS --$/)
    await clear()

    // A two-token reply generated in 58 ms, as the gateway really answers one: 34 TPS, TTFT 1.4s.
    w.usage = { ...routed, output_tokens: 2 }
    w.script = [
      [1_431, { kind: 'text', index: 0, text: 'ok' }],
      [58, { kind: 'stop', stopReason: 'end_turn', usage: w.usage }],
    ]
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS 34 TTFT 1\.4s$/)

    await ui.unmount()
  })
})

describe('models & activation helpers', () => {
  test('activates on any custom gateway by default and filters when STATUSLINE_POOL_HOSTS is set', () => {
    // Default (no STATUSLINE_POOL_HOSTS): any valid http/https host except api.anthropic.com.
    expect(isCustomGateway('https://gateway.example.com')).toBe(true)
    expect(isCustomGateway('http://localhost:8080/v1')).toBe(true)
    expect(isCustomGateway('https://open.bigmodel.cn/api/anthropic')).toBe(true)
    expect(isCustomGateway('https://api.anthropic.com')).toBe(false)
    expect(isCustomGateway('https://API.ANTHROPIC.COM/v1')).toBe(false)
    expect(isCustomGateway('ftp://gateway.example.com')).toBe(false)
    expect(isCustomGateway('not-a-url')).toBe(false)
    expect(isCustomGateway(undefined)).toBe(false)

    // With STATUSLINE_POOL_HOSTS (comma and/or whitespace separated hostname substrings):
    expect(isCustomGateway('https://gateway.example.com', 'gateway.example.com')).toBe(true)
    expect(isCustomGateway('https://api.my-gateway.com/v1', 'my-gateway.com, pool-gw')).toBe(true)
    expect(isCustomGateway('https://team-pool-gw.internal:8443', 'my-gateway.com pool-gw')).toBe(true)
    expect(isCustomGateway('https://other.example.com/pool-gw', 'my-gateway.com,pool-gw')).toBe(false)
    expect(isCustomGateway('https://api.anthropic.com', 'api.anthropic.com')).toBe(true)
    // Whitespace-only allowlist behaves as unset.
    expect(isCustomGateway('https://gateway.example.com', '  ,  ')).toBe(true)
    expect(isCustomGateway('https://api.anthropic.com', '  ,  ')).toBe(false)
  })

  test('builds /v1/models request cleanly with or without trailing /v1 and supports auth token or API key', () => {
    expect(modelsRequestOf('https://gateway.example.com/', 'tok')).toEqual({
      url: 'https://gateway.example.com/v1/models',
      headers: { Accept: 'application/json', Authorization: 'Bearer tok' },
    })
    expect(modelsRequestOf('https://gateway.example.com/v1', undefined, 'k')).toEqual({
      url: 'https://gateway.example.com/v1/models',
      headers: { Accept: 'application/json', Authorization: 'Bearer k' },
    })
    expect(modelsRequestOf('https://gateway.example.com', ' ', '')).toBeNull()
    expect(modelsRequestOf('https://api.anthropic.com', 'tok')).toBeNull()
    expect(modelsRequestOf('https://gateway.example.com', 'tok', undefined, 'other.example.com')).toBeNull()
    expect(modelsRequestOf('https://gateway.example.com', 'tok', undefined, 'gateway.example.com')).toEqual({
      url: 'https://gateway.example.com/v1/models',
      headers: { Accept: 'application/json', Authorization: 'Bearer tok' },
    })
  })

  test('parses /v1/models and resolves dynamic catalog with usage.context.window fallback', () => {
    const parsed = parseModelsResponse({
      data: [
        { id: 'pool/gpt-5', context_window: 400_000, max_output_tokens: 128_000, owned_by: 'openai' },
        { id: 'pool/alice:glm-5.4', context_length: 1_048_576, max_tokens: 131_072 },
        { id: 'bad-zero', context_window: 0 },
        { id: '', context_window: 100_000 },
      ],
    })
    expect(parsed).toEqual({
      'pool/gpt-5': { id: 'pool/gpt-5', contextWindow: 400_000, maxOutputTokens: 128_000, ownedBy: 'openai' },
      'pool/alice:glm-5.4': { id: 'pool/alice:glm-5.4', contextWindow: 1_048_576, maxOutputTokens: 131_072 },
    })
    expect(parseModelsResponse({ data: [] })).toBeNull()
    expect(parseModelsResponse(null)).toBeNull()

    // Dynamic catalog takes priority over usage window.
    expect(resolveContextWindow('pool/gpt-5', 200_000, parsed)).toBe(400_000)
    // Handles bracket suffixes and stripped prefixes.
    expect(resolveModelMeta('pool/alice:glm-5.4[1m]', parsed)?.contextWindow).toBe(1_048_576)
    expect(resolveModelMeta('gpt-5', parsed)?.contextWindow).toBe(400_000)
    // Before catalog is loaded or for unknown models: falls back to usage.context.window.
    expect(resolveModelMeta('pool/alice:glm-5.4', null)).toBeUndefined()
    expect(resolveContextWindow('pool/alice:glm-5.4', 200_000, null)).toBe(200_000)
    expect(resolveContextWindow('pool/brand-new', 128_000, parsed)).toBe(128_000)
    expect(resolveContextWindow('pool/brand-new', 0, parsed)).toBeUndefined()
  })
})

describe('quota parsing & routing', () => {
  test('classifies models into zai, minimax, and pool providers without personal prefixes', () => {
    // Zhipu GLM -> zai
    expect(providerOf('glm-5.4')).toBe('zai')
    expect(providerOf('pool/alice:glm-5.4')).toBe('zai')
    expect(providerOf('zhipu/glm-5.4')).toBe('zai')
    expect(providerOf('GLM-4.5-Air')).toBe('zai')
    expect(providerOf('zai/glm-5.3-flash')).toBe('zai')
    // Volcengine Ark GLM -> excluded from zai, routed to pool
    expect(providerOf('pool/ark-glm-5.2')).toBe('pool')
    expect(providerOf('ark-glm-5')).toBe('pool')
    expect(providerOf('volcengine/ark-glm-5.2')).toBe('pool')
    // MiniMax -> minimax
    expect(providerOf('minimax-m4')).toBe('minimax')
    expect(providerOf('MiniMax-M4')).toBe('minimax')
    expect(providerOf('pool/alice:minimax-m4')).toBe('minimax')
    expect(providerOf('minimax/m2.5')).toBe('minimax')
    // Other models -> pool
    expect(providerOf('pool/gpt-5')).toBe('pool')
    expect(providerOf('claude-sonnet-4-6')).toBe('pool')
    expect(providerOf('deepseek-v4-pro')).toBe('pool')
    expect(providerOf(undefined)).toBe('pool')
  })

  test('parses ZAI_AUTH_TOKENS with comma/semicolon/newline separators and optional labels', () => {
    const parsed = parseZaiTokens('main=pub12345.sec1; pub67890.sec2\npub12345.sec1, rawkey')
    expect(parsed.map(k => ({ id: k.id, name: k.name }))).toEqual([
      { id: 'pub12345', name: 'main' },
      { id: 'pub67890', name: '#2' },
      { id: 'slot:3', name: '#3' },
    ])
    expect(zaiRequestFor('pub12345.sec1')?.headers.Authorization).toBe('pub12345.sec1')
    expect(zaiRequestFor('  ')).toBeNull()
    expect(minimaxRequestFor('mm-tok')?.headers.Authorization).toBe('Bearer mm-tok')
    expect(minimaxRequestFor('')).toBeNull()
  })

  test('handles zai quota edge cases', () => {
    expect(quotaWindowsFromZai(makeZaiReport(12, 35))).toEqual([
      { label: '5H', model: null, pct: 12, resetsAt: FIVE_RESET },
      { label: '7D', model: null, pct: 35, resetsAt: WEEK_RESET },
    ])
    expect(quotaWindowsFromZai({ success: false, data: { limits: [] } })).toBeNull()
    expect(
      quotaWindowsFromZai({
        success: true,
        limits: [
          { type: 'TIME_LIMIT', unit: 3, number: 5, percentage: 99 },
          { type: 'TOKENS_LIMIT', percentage: 150, nextResetTime: 0 },
        ],
      }),
    ).toEqual([{ label: '5H', model: null, pct: 100, resetsAt: null }])
  })

  test('handles MiniMax quota edge cases', () => {
    const ok = quotaFromMinimax(makeMinimaxReport(99, 62))
    expect(ok).toEqual([
      {
        id: 'minimax',
        name: 'MM',
        tier: '',
        isCurrent: true,
        windows: [
          { label: '5H', model: null, pct: 1, resetsAt: FIVE_RESET },
          { label: '7D', model: null, pct: 38, resetsAt: WEEK_RESET },
        ],
      },
    ])

    // Picks `general` even when not first; supports 10-digit epoch seconds.
    const secondGeneral = quotaFromMinimax({
      model_remains: [
        { model_name: 'other', current_interval_remaining_percent: 50, end_time: 1_797_177_600 },
        {
          model_name: 'general',
          current_interval_remaining_percent: 0,
          current_weekly_remaining_percent: 100,
          end_time: 1_797_177_600,
        },
      ],
      base_resp: { status_code: 0 },
    })
    expect(secondGeneral?.[0]?.windows).toEqual([
      { label: '5H', model: null, pct: 100, resetsAt: 1_797_177_600_000 },
      { label: '7D', model: null, pct: 0, resetsAt: null },
    ])

    // Falls back to first item when `general` is absent.
    const fallbackFirst = quotaFromMinimax({
      model_remains: [{ model_name: 'm4', current_interval_remaining_percent: 80 }],
      base_resp: { status_code: 0 },
    })
    expect(fallbackFirst?.[0]?.windows).toEqual([{ label: '5H', model: null, pct: 20, resetsAt: null }])

    // Rejects non-zero status_code or empty payload.
    expect(quotaFromMinimax(makeMinimaxReport(99, 62, FIVE_RESET, WEEK_RESET, 1004))).toBeNull()
    expect(quotaFromMinimax({ model_remains: [], base_resp: { status_code: 0 } })).toBeNull()
    expect(quotaFromMinimax(null)).toBeNull()
  })

  test('poolPick aggregates multi-account windows and ignores expired windows', () => {
    expect(hasReset({ pct: 50, resetsAt: NOW - 1 }, NOW)).toBe(true)
    expect(hasReset({ pct: 50, resetsAt: NOW + 1 }, NOW)).toBe(false)

    const pick = poolPick(
      [
        {
          id: 'a',
          name: '#1',
          tier: '',
          isCurrent: true,
          windows: [
            { label: '5H', model: null, pct: 100, resetsAt: NOW + HOUR },
            { label: '7D', model: null, pct: 20, resetsAt: NOW + 2 * DAY },
          ],
        },
        {
          id: 'b',
          name: '#2',
          tier: '',
          isCurrent: false,
          windows: [
            { label: '5H', model: null, pct: 25, resetsAt: NOW + 2 * HOUR },
            { label: '7D', model: null, pct: 40, resetsAt: NOW + 3 * DAY },
          ],
        },
      ],
      NOW,
    )
    expect(pick).toMatchObject({
      kind: 'windows',
      five: { pct: 25 },
      week: { pct: 40 },
      openCount: 1,
      totalCount: 2,
    })
  })
})

describe('figures', () => {
  test('formats model labels, token counts, bars, and colors cleanly', () => {
    expect(modelLabel('pool/gpt-5', true)).toBe('gpt-5')
    expect(modelLabel('pool/alice:minimax-m4', true)).toBe('alice:minimax-m4')
    expect(modelLabel('pool/very-long-custom-model-name-2026', true)).toBe('very-long-custom-model-…')
    expect(modelLabel('claude-opus-4-6[1m]', true)).toBe('Opus 4.6 1M')
    expect(fmtK(1_048_576)).toBe('1.0M')
    expect(fmtK(1_000_000)).toBe('1.0M')
    expect(fmtK(131_072)).toBe('128k')
    expect(fmtK(128_000)).toBe('128k')
    expect(fmtK(262_144)).toBe('256k')
    expect(fmtK(224_000)).toBe('224k')
    expect(bar(20, 5)).toEqual({ filled: '█', track: '░░░░' })
    expect(colorForPct(100)).toBe('#c83737')
  })

  test('computes per-model speed independently and normalizes pool/ prefixes', () => {
    expect(normalizeModelId('pool/alice:glm-5.4[1m]')).toBe('alice:glm-5.4')
    const steps = [
      { sessionId: 's', model: 'pool/gpt-5', out: 300, gen: 2_000, ttft: 800 },
      { sessionId: 's', model: 'alice:glm-5.4', out: 600, gen: 2_000, ttft: 400 },
    ]
    expect(speedOf(steps, 'pool/gpt-5')).toEqual({ tps: 150, ttft: 0.8 })
    expect(speedOf(steps, 'pool/alice:glm-5.4')).toEqual({ tps: 300, ttft: 0.4 })
    expect(speedOf(steps, 'pool/alice:minimax-m4')).toBeNull()
  })

  test('reads a token arrival from content chunks only', () => {
    // An envelope, a block's start and end and a retry marker are engine chunks; none says the model began to answer.
    expect(isContent({ kind: 'engine', ref: 1 })).toBe(false)
    expect(isContent({ kind: 'stop', stopReason: 'end_turn', usage: null })).toBe(false)
    expect(isContent({ kind: 'text', index: 0, text: 'ok' })).toBe(true)
    expect(isContent({ kind: 'thinking', index: 0, text: '' })).toBe(true)
    expect(isContent({ kind: 'tool', index: 0, id: 't-1', name: 'Read' })).toBe(true)
    expect(isContent({ kind: 'input', index: 0, json: '{' })).toBe(true)
  })
})

describe('quotas the gateway reports itself', () => {
  const at = (ms: number) => new Date(ms).toISOString()
  const REPORT = {
    object: 'list',
    data: [
      { provider: 'zai', name: 'Z.ai', kind: 'plan', windows: [{ name: '5 hours', used: 3, resetsAt: at(FIVE_RESET) }, { name: '7 days', used: 92, resetsAt: at(WEEK_RESET) }] },
      { provider: 'openrouter', name: 'OpenRouter', kind: 'balance', windows: [{ name: 'Free models', used: 0, aside: true }], balance: '$10.57' },
      { provider: 'free', name: 'Free', windows: [] },
    ],
  }
  const env = { ANTHROPIC_BASE_URL: 'https://o.example', ANTHROPIC_AUTH_TOKEN: 'k' }

  test('draws plan windows, a balance, or neither, following the model without new requests', async ($, on) => {
    const w = engine($, on, { env, model: 'zai/glm-5.4[1m]', gatewayQuotas: REPORT, modelsPayload: { data: [{ id: 'zai/glm-5.4', context_window: 1_000_000, max_output_tokens: 131_072 }] } })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await w.clock.advance(2_500)
    const first = (await lines(ui))[0]!.text
    expect(first).toContain('zai/glm-5.4 CTX')
    expect(first).toContain('zai 5H')
    expect(first).toContain('92%')
    const asked = w.asked.filter(a => a.url.endsWith('/v1/magpie/quotas'))
    expect(asked).toHaveLength(1)
    expect(asked[0]!.headers.Authorization).toBe('Bearer k')

    w.model = 'openrouter/openai/gpt-6.2-sol'
    await w.clock.advance(2_500)
    const ui2 = await $.ui.mount(HINT)
    const second = (await lines(ui2))[0]!.text
    expect(second).toContain('openrouter/gpt-6.2-sol CTX')
    expect(second).toContain('openrouter 余额 $10.57')
    expect(w.asked.filter(a => a.url.endsWith('/v1/magpie/quotas'))).toHaveLength(1)
    await ui.unmount()
    await ui2.unmount()
  })

  test('a gateway without the report is asked once and left alone', async ($, on) => {
    const w = engine($, on, { env, model: 'zai/glm-5.4' })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await w.clock.advance(5 * 60_000)
    expect(w.asked.filter(a => a.url.endsWith('/v1/magpie/quotas'))).toHaveLength(1)
    await ui.unmount()
  })

  test('pool and group ids name no upstream', () => {
    expect(upstreamOf('pool/alice:glm-5.4')).toBeUndefined()
    expect(upstreamOf('group/auto')).toBeUndefined()
    expect(upstreamOf('ZAI/glm-5.4')).toBe('zai')
    expect(quotasFromGateway({ error: 'x' })).toBeNull()
    expect(Object.keys(quotasFromGateway(REPORT)!)).toEqual(['zai', 'openrouter'])
  })
})
