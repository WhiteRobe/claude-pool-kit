import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'

import { fuzzySearchModels } from '../hooks/fuzzy'
import {
  catalogCachePath,
  endpointKey,
  groupByProvider,
  modelProvider,
  modelsEndpointOf,
  parseModelId,
  settingsMatchEndpoint,
  shortModelName,
} from '../hooks/models'
import { displayWidth } from '../hooks/selection'

const PANE = {
  plugin: 'model-search',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'model-search',
  viewport: { columns: 120, rows: 20 },
  props: { id: 'model-search', title: '模型模糊搜索', placement: 'inline' as const },
} as const

const HOME_MODELS = [
  { id: 'group/auto', display_name: '自动', context_window: 1_000_000 },
  { id: 'openrouter/openai/gpt-6.2-sol', context_window: 1_050_000, max_output_tokens: 128_000 },
  { id: 'zai/glm-5.4', context_window: 1_000_000, max_output_tokens: 131_072 },
  { id: 'openrouter/~google/gemini-neon-latest', context_window: 1_048_576 },
]
const TEAM_MODELS = [{ id: 'pool/alice:glm-5.4', owned_by: 'peer-a' }, { id: 'pool/gpt-6.2-astra', owned_by: 'peer-a' }]

function world($: Engine, on: On, over: { files?: Record<string, string>; env?: Record<string, string>; model?: string } = {}) {
  const w = {
    clock: mock.clock(on, { now: 100_000 }),
    down: false,
    asked: [] as string[],
    files: { ...over.files } as Record<string, string>,
    toasts: [] as string[],
  }
  mock.env(on, { HOME: '/h', ANTHROPIC_BASE_URL: 'https://home.example', ANTHROPIC_AUTH_TOKEN: 'home-key', ...over.env })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: over.model ?? 'zai/glm-5.4[1m]' }))
  on('fs.read', (_, e) => (w.files[e.path] === undefined ? { deny: 'missing' } : { value: w.files[e.path]! }))
  on('fs.write', (_, e) => {
    w.files[e.path] = String((e as { text?: unknown; content?: unknown; data?: unknown }).text ?? (e as { content?: unknown }).content ?? (e as { data?: unknown }).data)
    return { value: undefined }
  })
  on('http.fetch', (_, e) => {
    w.asked.push(e.url)
    if (w.down) return { deny: 'refused' }
    const data = e.url.startsWith('https://home.example') ? HOME_MODELS : TEAM_MODELS
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ data }) } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('command.run', { command: 'model' }, () => ({ text: 'ok' }))
  return w
}

const open = ($: Engine) =>
  $.command.run({ command: 'model', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

async function rows(ui: Awaited<ReturnType<Engine['ui']['mount']>>) {
  return (await ui.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('model:')).map(b => b.text ?? '')
}

const TEAM_SETTINGS = JSON.stringify({
  env: { ANTHROPIC_BASE_URL: 'http://team.example', ANTHROPIC_AUTH_TOKEN: 'team-key' },
  modelPicker: { options: [{ model: 'pool/alice:glm-5.4' }] },
  modelRates: { rates: { 'glm-5.4': 11.5 } },
})

describe('provider and model name', () => {
  test('reads the provider from the id', () => {
    const p = (id: string, ownedBy?: string) => [modelProvider({ id, ownedBy }), shortModelName(id)]
    expect(p('pool/alice:glm-5.4', 'peer-a')).toEqual(['alice', 'glm-5.4'])
    expect(p('pool/gpt-6.2-astra', 'peer-a')).toEqual(['共享', 'gpt-6.2-astra'])
    expect(p('group/auto', 'minimax-cn')).toEqual(['路由组', 'auto'])
    expect(p('zai/glm-5.4')).toEqual(['zai', 'glm-5.4'])
    expect(p('openrouter/openai/gpt-6.2-sol')).toEqual(['openrouter', 'openai/gpt-6.2-sol'])
    expect(p('home/zai/glm-5.4')).toEqual(['home', 'zai/glm-5.4'])
    expect(p('claude-opus-5-6', 'anthropic')).toEqual(['anthropic', 'claude-opus-5-6'])
    expect(p('df-b', 'peer-a')).toEqual(['共享', 'df-b'])
  })

  test('a variant after the colon is part of the name, not a member', () => {
    expect(parseModelId('openrouter/deepseek/r2:free').model).toBe('deepseek/r2:free')
    expect(parseModelId('ollama/qwen3:8b')).toEqual({ namespace: 'ollama', member: undefined, model: 'qwen3:8b' })
  })

  test('keeps one provider together and finds rows by provider', () => {
    const models = HOME_MODELS.map(m => ({ id: m.id }))
    expect(groupByProvider(models).map(m => m.id)).toEqual([
      'group/auto',
      'openrouter/openai/gpt-6.2-sol',
      'openrouter/~google/gemini-neon-latest',
      'zai/glm-5.4',
    ])
    expect(fuzzySearchModels(models, 'openrouter').map(m => m.id).sort()).toEqual([
      'openrouter/openai/gpt-6.2-sol',
      'openrouter/~google/gemini-neon-latest',
    ])
    expect(fuzzySearchModels(models, '路由组').map(m => m.id)).toEqual(['group/auto'])
    expect(fuzzySearchModels(models, '', 'zai/glm-5.4[1m]')[0]?.id).toBe('zai/glm-5.4')
  })
})

describe('one catalog per endpoint', () => {
  test('address and key both tell endpoints apart, and the key is not written down', () => {
    const key = (url: string, tok: string) => endpointKey(modelsEndpointOf(url, tok, undefined)!)
    expect(key('https://a.example', 'k1')).toBe(key('https://a.example/', 'k1'))
    expect(key('https://a.example', 'k1')).not.toBe(key('https://a.example', 'k2'))
    expect(key('https://a.example', 'k1')).not.toBe(key('https://b.example', 'k1'))
    expect(catalogCachePath('/h', key('https://a.example', 'secret-key'))).not.toContain('secret')
  })

  test('a settings file only speaks for the endpoint it names', () => {
    expect(settingsMatchEndpoint(TEAM_SETTINGS, 'https://team.example', 'team-key')).toBe(true)
    expect(settingsMatchEndpoint(TEAM_SETTINGS, 'https://team.example', 'other-key')).toBe(false)
    expect(settingsMatchEndpoint(TEAM_SETTINGS, 'https://home.example', 'team-key')).toBe(false)
    expect(settingsMatchEndpoint('{}', 'https://home.example', 'k')).toBe(true)
    expect(settingsMatchEndpoint('nope', 'https://home.example', 'k')).toBe(false)
  })

  test('draws [provider] and names as two columns, without another gateway’s rates', async ($, on) => {
    const w = world($, on, { files: { '/h/.claude/settings.pool.json': TEAM_SETTINGS } })
    await open($)
    await w.clock.advance(10)
    const ui = await $.ui.mount(PANE)
    const drawn = await rows(ui)
    expect(drawn).toHaveLength(4)
    expect(drawn[0]).toContain('● [zai]')
    expect(drawn.join('\n')).not.toMatch(/ x[\d?]/)
    expect(drawn.join('\n')).toContain('128k out')
    expect(drawn.join('\n')).not.toContain('125k')
    const at = (text: string, needle: string) => displayWidth(text.slice(0, text.indexOf(needle)))
    const starts = [at(drawn[0]!, 'glm-5.4'), at(drawn[1]!, 'auto'), at(drawn[2]!, 'openai/')]
    expect(new Set(starts).size).toBe(1)
    expect(w.asked.some(u => u.includes('rates'))).toBe(false)
    await ui.unmount()
  })

  test('a narrow docked pane cuts long names only, never the padding', async ($, on) => {
    const w = world($, on)
    await open($)
    await w.clock.advance(10)
    const ui = await $.ui.mount({ ...PANE, viewport: { columns: 44, rows: 20 } })
    const drawn = await rows(ui)
    expect(drawn.every(text => displayWidth(text) <= 43)).toBe(true)
    expect(drawn.filter(text => text.includes('…'))).toHaveLength(2)
    await ui.unmount()
  })

  test('offline it uses this endpoint’s own last list, never the other gateway’s', async ($, on) => {
    const w = world($, on, { files: { '/h/.claude/settings.pool.json': TEAM_SETTINGS } })
    w.down = true
    await open($)
    await w.clock.advance(10)
    let ui = await $.ui.mount(PANE)
    expect(await ui.find({ text: /模型列表为空/ })).toBeDefined()

    w.down = false
    await ui.press({ key: 'refresh-models' })
    expect(await rows(ui)).toHaveLength(4)
    await ui.unmount()
    const saved = Object.keys(w.files).filter(f => f.includes('/cache/model-search/catalog-'))
    expect(saved).toHaveLength(1)
    expect(w.files[saved[0]!]).toContain('zai/glm-5.4')
  })

  test('a new session reads the saved list when the endpoint is down', async ($, on) => {
    const key = endpointKey(modelsEndpointOf('https://home.example', 'home-key', undefined)!)
    const w = world($, on, { files: { [`/h/.claude/cache/model-search/catalog-${key}.json`]: JSON.stringify({ data: HOME_MODELS }) } })
    w.down = true
    await open($)
    await w.clock.advance(10)
    const ui = await $.ui.mount(PANE)
    expect(await rows(ui)).toHaveLength(4)
    expect(await ui.find({ text: /上次成功的网关目录/ })).toBeDefined()
    await ui.unmount()
  })

  test('CLAUDE_POOL_SETTINGS_PATH may start with ~/', async ($, on) => {
    const w = world($, on, {
      env: { CLAUDE_POOL_SETTINGS_PATH: '~/cfg/home.json' },
      files: { '/h/cfg/home.json': JSON.stringify({ modelRates: { rates: { 'glm-5.4': 2 } } }) },
    })
    await open($)
    await w.clock.advance(10)
    const ui = await $.ui.mount(PANE)
    expect((await rows(ui))[0]).toContain('x2.0')
    await ui.unmount()
  })
})
