import type { CommandRunInput, On, PaneCloseArgs, PaneOpenArgs } from 'claude-code'
import type { Engine, MockClock } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'

import type { ModelInfo } from '../types'
import { findExactModel, fuzzySearchModels } from '../hooks/fuzzy'
import {
  formatModelLimits,
  formatTokens,
  modelTag,
  modelsEndpointOf,
  parseModelId,
  parseModelsResponse,
  parseSettingsPoolModels,
  shortModelName,
} from '../hooks/models'

const GATEWAY = 'https://gateway.example.com'
const SETTINGS_PATH = '/home/tester/.claude/settings.pool.json'

const MOCK_MODELS: readonly ModelInfo[] = [
  { id: 'pool/alice:glm-5.4', contextWindow: 1_048_576, maxOutputTokens: 131_072, ownedBy: 'alice' },
  { id: 'pool/alice:minimax-m4', contextWindow: 1_000_000, maxOutputTokens: 262_144, ownedBy: 'alice' },
  { id: 'pool/gpt-6.2-astra', contextWindow: 800_000, maxOutputTokens: 128_000, ownedBy: 'pool' },
  { id: 'pool/gemini-4-neon', contextWindow: 936_000, maxOutputTokens: 65_536, ownedBy: 'pool' },
  { id: 'pool/deepseek-v4-pro', contextWindow: 1_000_000, maxOutputTokens: 384_000, ownedBy: 'pool' },
  { id: 'pool/deepseek-v4.1-flash', contextWindow: 1_000_000, maxOutputTokens: 384_000, ownedBy: 'pool' },
  { id: 'pool/doubao-seed-2.1-turbo', contextWindow: 224_000, maxOutputTokens: 224_000, ownedBy: 'pool' },
  { id: 'pool/gpt-6-astra', contextWindow: 200_000, maxOutputTokens: 128_000, ownedBy: 'pool' },
  { id: 'pool/dycoder', contextWindow: 524_288, maxOutputTokens: 8_192, ownedBy: 'pool' },
]

const PANE = {
  plugin: 'model-search',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'model-search',
  viewport: { columns: 120, rows: 16 },
  props: { id: 'model-search', title: '模型模糊搜索', placement: 'inline' as const },
} as const

const cmd = (
  args: string,
  origin: CommandRunInput['origin'] = { kind: 'composer' },
): CommandRunInput => ({
  command: 'model',
  args,
  origin,
  presentation: { isFullscreen: false, columns: 120 },
})

type Harness = {
  clock: MockClock
  currentModel: string
  opened: PaneOpenArgs[]
  closed: PaneCloseArgs[]
  toasts: string[]
  passedToCore: { args: string; origin: CommandRunInput['origin'] }[]
  httpRequests: { url: string; headers: Record<string, string> }[]
  remoteStatus: 'ok' | 'error' | 'empty'
  remoteBody: unknown
  gateway: boolean
  settings?: string
  settingsPath?: string
}

function setup(
  _: Engine,
  on: On,
  overrides: Partial<
    Pick<
      Harness,
      'currentModel' | 'remoteStatus' | 'remoteBody' | 'gateway' | 'settings' | 'settingsPath'
    >
  > = {},
): Harness {
  const h: Harness = {
    clock: mock.clock(on, { now: 100_000 }),
    currentModel: 'pool/alice:glm-5.4',
    opened: [],
    closed: [],
    toasts: [],
    passedToCore: [],
    httpRequests: [],
    remoteStatus: 'ok',
    remoteBody: {
      data: MOCK_MODELS.map(m => ({
        id: m.id,
        context_window: m.contextWindow,
        max_output_tokens: m.maxOutputTokens,
        owned_by: m.ownedBy,
      })),
    },
    gateway: true,
    ...overrides,
  }

  mock.env(on, {
    ANTHROPIC_BASE_URL: h.gateway ? GATEWAY : '',
    ANTHROPIC_AUTH_TOKEN: 'test-token',
    HOME: '/home/tester',
    ...(h.settingsPath ? { CLAUDE_POOL_SETTINGS_PATH: h.settingsPath } : {}),
  })

  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: h.currentModel }))
  on('fs.read', (_$, e) => {
    const target = h.settingsPath ?? SETTINGS_PATH
    if (h.settings !== undefined && e.path === target) return { value: h.settings }
    return { deny: 'missing' }
  })

  on('http.fetch', (_$, e) => {
    h.httpRequests.push({ url: e.url, headers: { ...e.init?.headers } })
    if (h.remoteStatus === 'error') {
      return { value: { status: 502, ok: false, headers: {}, text: 'bad gateway' } }
    }
    if (h.remoteStatus === 'empty') {
      return { value: { status: 200, ok: true, headers: {}, text: '{"data":[]}' } }
    }
    return {
      value: {
        status: 200,
        ok: true,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify(h.remoteBody),
      },
    }
  })

  on('ui.open', (_$, e) => {
    h.opened.push(e)
    return { value: { isPlaced: true } }
  })

  on('ui.close', (_$, e) => {
    h.closed.push(e)
    return { value: undefined }
  })

  on('ui.toast', (_$, e) => {
    h.toasts.push(e.text)
    return { value: undefined }
  })

  on('command.run', { command: 'model' }, (_$, e) => {
    h.passedToCore.push({ args: e.args, origin: e.origin })
    if (e.args) h.currentModel = e.args
    return { text: `Set model to ${e.args || 'default'}` }
  })

  on('command.describe', { command: 'model' }, (_$, e) => ({
    description: e.description || 'Set the AI model for Claude Code',
    argumentHint: e.argumentHint,
    isHidden: e.isHidden,
  }))

  return h
}

describe('fuzzy matching and model helpers', () => {
  test('supports case-insensitive multi-token AND matching', () => {
    const glm54 = fuzzySearchModels(MOCK_MODELS, 'GLM 54')
    expect(glm54.map(m => m.id)).toEqual(['pool/alice:glm-5.4'])

    const astra = fuzzySearchModels(MOCK_MODELS, 'gpt astra')
    expect(astra.map(m => m.id).sort()).toEqual(['pool/gpt-6-astra', 'pool/gpt-6.2-astra'])
  })

  test('supports subsequence matching and ranks exact/substring matches highest', () => {
    const m4 = fuzzySearchModels(MOCK_MODELS, 'm4')
    expect(m4[0]?.id).toBe('pool/alice:minimax-m4')

    expect(fuzzySearchModels(MOCK_MODELS, 'g4n').map(m => m.id)).toEqual(['pool/gemini-4-neon'])
    expect(fuzzySearchModels(MOCK_MODELS, 'neon').map(m => m.id)).toEqual(['pool/gemini-4-neon'])
    expect(fuzzySearchModels(MOCK_MODELS, '62a').map(m => m.id)).toEqual(['pool/gpt-6.2-astra'])
    expect(fuzzySearchModels(MOCK_MODELS, '6.2a').map(m => m.id)).toEqual(['pool/gpt-6.2-astra'])
    expect(fuzzySearchModels(MOCK_MODELS, 'd21t').map(m => m.id)).toEqual(['pool/doubao-seed-2.1-turbo'])

    const ds4 = fuzzySearchModels(MOCK_MODELS, 'ds4')
    expect(ds4.slice(0, 2).map(m => m.id)).toEqual([
      'pool/deepseek-v4-pro',
      'pool/deepseek-v4.1-flash',
    ])
  })

  test('does not match a namespace prefix as subsequence noise', () => {
    const res = fuzzySearchModels(MOCK_MODELS, 'pl')
    expect(res.some(m => m.id === 'pool/dycoder')).toBe(false)
  })

  test('pins current model first on empty query', () => {
    const list = fuzzySearchModels(MOCK_MODELS, '', 'pool/gemini-4-neon')
    expect(list).toHaveLength(MOCK_MODELS.length)
    expect(list[0]?.id).toBe('pool/gemini-4-neon')
  })

  test('findExactModel matches case-insensitively', () => {
    expect(findExactModel(MOCK_MODELS, 'POOL/ALICE:GLM-5.4')?.id).toBe('pool/alice:glm-5.4')
    expect(findExactModel(MOCK_MODELS, 'glm-5.4')).toBeUndefined()
  })

  test('parses ids, member tags and compact names generically', () => {
    expect(parseModelId('pool/alice:glm-5.4')).toEqual({
      namespace: 'pool',
      member: 'alice',
      model: 'glm-5.4',
    })
    expect(parseModelId('alice:glm-5.4')).toEqual({
      namespace: undefined,
      member: 'alice',
      model: 'glm-5.4',
    })
    expect(parseModelId('pool/gpt-6.2-astra')).toEqual({
      namespace: 'pool',
      member: undefined,
      model: 'gpt-6.2-astra',
    })

    expect(shortModelName('pool/alice:glm-5.4')).toBe('glm-5.4')
    expect(shortModelName('pool/gpt-6.2-astra')).toBe('gpt-6.2-astra')
    expect(modelTag(MOCK_MODELS[0]!)).toBe('alice')
    expect(modelTag(MOCK_MODELS.find(m => m.id === 'pool/gpt-6.2-astra')!)).toBeUndefined()
  })

  test('formats token counts, limits and endpoints accurately', () => {
    expect(formatTokens(1_048_576)).toBe('1.0M')
    expect(formatTokens(131_072)).toBe('128k')
    expect(formatTokens(936_000)).toBe('936k')
    expect(formatTokens(65_536)).toBe('64k')
    expect(formatModelLimits(MOCK_MODELS[0]!)).toBe('1.0M ctx · 128k out')

    expect(modelsEndpointOf(`${GATEWAY}/`, 'tok', undefined)).toEqual({
      url: `${GATEWAY}/v1/models`,
      headers: { Accept: 'application/json', Authorization: 'Bearer tok' },
    })
    expect(modelsEndpointOf(`${GATEWAY}/v1`, undefined, 'key')).toEqual({
      url: `${GATEWAY}/v1/models`,
      headers: { Accept: 'application/json', 'x-api-key': 'key' },
    })
    expect(modelsEndpointOf('', 'tok', 'key')).toBeNull()

    const parsed = parseModelsResponse(
      JSON.stringify({
        data: [
          {
            id: 'pool/alice:glm-5.4',
            context_window: 1_048_576,
            max_output_tokens: 131_072,
            owned_by: 'alice',
          },
        ],
      }),
    )
    expect(parsed).toEqual([
      {
        id: 'pool/alice:glm-5.4',
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        ownedBy: 'alice',
      },
    ])
  })

  test('parses modelPicker.options from local pool settings', () => {
    const list = parseSettingsPoolModels(
      JSON.stringify({
        modelPicker: {
          options: [{ model: 'pool/alice:glm-5.4' }, { model: 'pool/gpt-6.2-astra' }],
        },
      }),
    )
    expect(list.map(m => m.id)).toEqual(['pool/alice:glm-5.4', 'pool/gpt-6.2-astra'])
  })
})

describe('/model command interception and pane interaction', () => {
  test('/model with no args opens focused search pane and fetches /v1/models', async ($, on) => {
    const h = setup($, on)
    const res = await $.command.run(cmd(''))
    expect(res.text).toBeUndefined()
    expect(h.passedToCore).toEqual([])
    expect(h.opened).toHaveLength(1)
    expect(h.opened[0]).toMatchObject({
      id: 'model-search',
      title: '模型模糊搜索',
      focus: true,
      closeOnEscape: true,
      holdToasts: true,
      rows: 16,
    })

    await h.clock.advance(10)
    expect(h.httpRequests.some(r => r.url === `${GATEWAY}/v1/models`)).toBe(true)
  })

  test('typing in Input filters candidates live, and clear-query restores full list', async ($, on) => {
    const h = setup($, on)
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    const ui = await $.ui.mount(PANE)
    expect((await ui.find({ text: /匹配 9 \/ 9 个模型/ }))?.text).toContain('glm-5.4')

    // Ensure no model button declares a digit hotkey that could conflict with typing numbers.
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.length).toBeGreaterThanOrEqual(8)
    for (const btn of buttons) {
      expect(btn.props.hotkey).toBeUndefined()
    }

    await ui.input({ key: 'query', text: '6.2a', kind: 'change' })
    expect(await ui.find({ key: 'model:pool/gpt-6.2-astra' })).toBeDefined()
    expect(await ui.find({ key: 'model:pool/alice:glm-5.4' })).toBeUndefined()

    await ui.input({ key: 'query', text: 'no-such-model-xyz', kind: 'change' })
    expect(await ui.find({ text: /没有匹配 "no-such-model-xyz" 的模型/ })).toBeDefined()
    expect(await ui.find({ key: 'clear-query' })).toBeDefined()
    expect(await ui.find({ key: 'refresh-models' })).toBeDefined()

    await ui.press({ key: 'clear-query' })
    expect((await ui.find({ text: /匹配 9 \/ 9 个模型/ }))?.text).toContain('9 / 9')
    await ui.unmount()
  })

  test('Input onSubmit switches to the top matching model and closes pane', async ($, on) => {
    const h = setup($, on)
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    const ui = await $.ui.mount(PANE)
    await ui.input({ key: 'query', text: 'm4', kind: 'submit' })

    expect(h.closed.map(c => c.id)).toEqual(['model-search'])
    expect(h.passedToCore).toHaveLength(1)
    expect(h.passedToCore[0]?.args).toBe('pool/alice:minimax-m4')
    expect(h.passedToCore[0]?.origin.kind).toBe('plugin')
    expect(h.toasts.at(-1)).toContain('minimax-m4')
    await ui.unmount()
  })

  test('pressing a model Button switches to that model and closes pane', async ($, on) => {
    const h = setup($, on)
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    const ui = await $.ui.mount(PANE)
    await ui.press({ key: 'model:pool/gemini-4-neon' })

    expect(h.closed.map(c => c.id)).toEqual(['model-search'])
    expect(h.passedToCore).toHaveLength(1)
    expect(h.passedToCore[0]?.args).toBe('pool/gemini-4-neon')
    expect(h.toasts.at(-1)).toContain('gemini-4-neon')
    await ui.unmount()
  })

  test('/model <unique fuzzy match> switches directly without opening pane', async ($, on) => {
    const h = setup($, on)
    const res = await $.command.run(cmd('62a'))
    expect(h.opened).toEqual([])
    expect(h.passedToCore).toHaveLength(1)
    expect(h.passedToCore[0]?.args).toBe('pool/gpt-6.2-astra')
    expect(res.text).toContain('pool/gpt-6.2-astra')
  })

  test('/model <multiple matches> opens pane prefilled with the query', async ($, on) => {
    const h = setup($, on)
    const res = await $.command.run(cmd('gpt astra'))
    expect(res.text).toBeUndefined()
    expect(h.passedToCore).toEqual([])
    expect(h.opened).toHaveLength(1)

    const ui = await $.ui.mount(PANE)
    const input = await ui.find({ key: 'query' })
    expect(input?.props.value).toBe('gpt astra')
    expect(await ui.find({ key: 'model:pool/gpt-6.2-astra' })).toBeDefined()
    expect(await ui.find({ key: 'model:pool/gpt-6-astra' })).toBeDefined()
    await ui.unmount()
  })

  test('/model <exact id> and /model default pass straight through', async ($, on) => {
    const h = setup($, on)

    await $.command.run(cmd('POOL/ALICE:GLM-5.4'))
    expect(h.opened).toEqual([])
    expect(h.passedToCore.at(-1)?.args).toBe('pool/alice:glm-5.4')

    await $.command.run(cmd('default'))
    expect(h.opened).toEqual([])
    expect(h.passedToCore.at(-1)?.args).toBe('default')
  })

  test('plugin-originated /model calls pass through without recursion', async ($, on) => {
    const h = setup($, on)
    await $.command.run(cmd('', { kind: 'plugin', name: 'model-search' }))
    expect(h.opened).toEqual([])
    expect(h.passedToCore).toHaveLength(1)
    expect(h.passedToCore[0]?.origin).toEqual({ kind: 'plugin', name: 'model-search' })
  })

  test('falls back to settings.pool.json when /v1/models fails', async ($, on) => {
    const settings = JSON.stringify({
      modelPicker: {
        options: [{ model: 'pool/alice:glm-5.4' }, { model: 'pool/alice:minimax-m4' }],
      },
    })
    const h = setup($, on, { remoteStatus: 'error', settings })
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    const ui = await $.ui.mount(PANE)
    expect((await ui.find({ text: /匹配 2 \/ 2 个模型/ }))?.text).toContain('离线兜底')
    await ui.input({ key: 'query', text: 'm4', kind: 'submit' })
    expect(h.passedToCore.at(-1)?.args).toBe('pool/alice:minimax-m4')
    await ui.unmount()
  })

  test('reads models from CLAUDE_POOL_SETTINGS_PATH when no gateway is configured', async ($, on) => {
    const h = setup($, on, {
      gateway: false,
      settingsPath: '/custom/settings.pool.json',
      settings: JSON.stringify({
        modelPicker: {
          options: [{ model: 'pool/alice:glm-5.4' }, { model: 'pool/alice:minimax-m4' }],
        },
      }),
    })
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    expect(h.httpRequests).toEqual([])
    const ui = await $.ui.mount(PANE)
    expect((await ui.find({ text: /匹配 2 \/ 2 个模型/ }))?.text).toContain('glm-5.4')
    await ui.unmount()
  })

  test('shows a friendly hint and refresh button when nothing is configured', async ($, on) => {
    const h = setup($, on, { gateway: false })
    await $.command.run(cmd(''))
    await h.clock.advance(10)

    const ui = await $.ui.mount(PANE)
    expect(
      await ui.find({
        text: /未获取到模型列表，请检查 ANTHROPIC_BASE_URL 或 settings.pool.json，并点击刷新/,
      }),
    ).toBeDefined()
    expect(await ui.find({ key: 'refresh-models' })).toBeDefined()
    expect(h.httpRequests).toEqual([])

    // The refresh button picks up settings that appear after the pane opened.
    h.settings = JSON.stringify({
      modelPicker: {
        options: [{ model: 'pool/alice:glm-5.4' }, { model: 'pool/alice:minimax-m4' }],
      },
    })
    await ui.press({ key: 'refresh-models' })
    expect((await ui.find({ text: /匹配 2 \/ 2 个模型/ }))?.text).toContain('glm-5.4')
    await ui.unmount()
  })
})
