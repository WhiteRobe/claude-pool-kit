import type { ModelForkResult, ModelUsage, On, TurnStepChunk, TurnStepResult } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

const MIN = 60_000
const COMPACT = 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'
const HIT: ModelUsage = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 }
const MISS: ModelUsage = { input_tokens: 150_000, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const ok = (usage: ModelUsage): ModelForkResult => ({ isAnswered: true, text: 'ok', usage })
const failed = (status: number): ModelForkResult => ({ isAnswered: false, reason: 'api-error', status, error: 'x', usage: HIT }) as ModelForkResult

function engine(on: On, model = 'claude-opus-5-6') {
  const clock = mock.clock(on, { now: 1_000_000 })
  const s = {
    id: 's1', model, tokens: 200_000, ttl: '1h' as '5m' | '1h', recache: 200_000 as number | undefined,
    replies: [] as ModelForkResult[], forks: [] as number[], status: [] as (string | undefined)[], env: new Map<string, string>(),
    usage: HIT, stepMs: 0, forkMs: 0,
  }
  on('session.id', () => ({ value: s.id }))
  on('session.model', () => ({ value: s.model }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: s.tokens, window: 1_000_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: s.ttl, ...(s.recache === undefined ? {} : { recacheTokens: s.recache }) } },
  }))
  on('model.fork', async () => {
    s.forks.push((await clock.now()) - 1_000_000)
    if (s.forkMs) await clock.sleep(s.forkMs)
    return { value: s.replies.shift() ?? ok(HIT) }
  })
  on('env.get', (_, e) => ({ value: s.env.get(e.name) }))
  on('env.set', (_, e) => {
    if (e.value === undefined) s.env.delete(e.name)
    else s.env.set(e.name, e.value)
    return { value: {} }
  })
  on('ui.status', (_, e) => { s.status.push(e.text); return { value: undefined } })
  on('ui.log', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.end', () => ({}) as never)
  on('turn.step', async function* (_, e): AsyncGenerator<TurnStepChunk, TurnStepResult> {
    if (s.stepMs) await clock.sleep(s.stepMs)
    const usage = { ...s.usage, model: s.model }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage }
  })
  return { clock, s }
}
async function step($: Engine, agentId?: string) {
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 3, ...(agentId ? { agentId } : {}) })) {}
}

test('Claude：每 54 分钟续一次，八次后停，并还原空闲压缩门槛', async ($, on) => {
  const { clock, s } = engine(on)
  s.env.set(COMPACT, '150000')
  await step($)
  expect(s.env.get(COMPACT)).toBe('1000000000000')
  await clock.advance(53 * MIN)
  expect(s.forks.length).toBe(0)
  await clock.advance(20 * 60 * MIN)
  expect(s.forks).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(n => n * 54 * MIN))
  expect(s.env.get(COMPACT)).toBe('150000')
  expect(s.status.at(-1)).toContain('8/8')
})

test('GLM：按配置的间隔和次数续，不动空闲压缩', { options: { glmIdleMinutes: 8, glmTtlMinutes: 10, glmTimes: 2 } }, async ($, on) => {
  const { clock, s } = engine(on, 'vendor/glm-5.4[1m]')
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks).toEqual([8 * MIN, 16 * MIN])
  expect(s.env.size).toBe(0)
})

test('号池写法的 GLM 模型名也认得', { options: { glmTimes: 1 } }, async ($, on) => {
  const { clock, s } = engine(on, 'pool/me:glm-5.4')
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBeGreaterThan(0)
})

test('其他模型和五分钟缓存的 Claude 不续', async ($, on) => {
  const { clock, s } = engine(on, 'df-b')
  await step($)
  await clock.advance(300 * MIN)
  s.model = 'claude-opus-5-6'
  s.ttl = '5m'
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(0)
})

test('从请求发出时计时；用户回来后重新开始', async ($, on) => {
  const { clock, s } = engine(on)
  s.stepMs = 5 * MIN
  const first = step($)
  await clock.advance(5 * MIN)
  await first
  await clock.advance(49 * MIN)
  expect(s.forks).toEqual([54 * MIN])
  s.stepMs = 0
  await step($)
  expect(s.status.at(-1)).toBe(undefined)
  await clock.advance(53 * MIN)
  expect(s.forks.length).toBe(1)
  await clock.advance(20 * 60 * MIN)
  expect(s.forks.length).toBe(9)
})

test('子智能体的请求不影响计时', async ($, on) => {
  const { clock, s } = engine(on)
  await step($, 'a1')
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(0)
})

test('换模型、换会话、压缩过、上下文太小，都不发请求', async ($, on) => {
  const { clock, s } = engine(on)
  const changes = [() => (s.model = 'claude-sonnet-5-6'), () => (s.id = 's2'), () => (s.recache = undefined), () => (s.tokens = 9_000)]
  for (const change of changes) {
    s.recache = 200_000
    await step($)
    change()
    await clock.advance(300 * MIN)
  }
  expect(s.forks.length).toBe(0)
})

test('过期后醒来不补续', { options: { glmIdleMinutes: 12, glmTtlMinutes: 10, glmTimes: 1 } }, async ($, on) => {
  const { clock, s } = engine(on, 'glm-5.4')
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(0)
  expect(s.status.at(-1)).toContain('过期')
})

test('GLM 未命中就停；Claude 连续两次未命中才停用，主对话命中后恢复', { options: { glmTimes: 3 } }, async ($, on) => {
  const { clock, s } = engine(on, 'glm-5.4')
  s.replies = [ok(MISS)]
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(1)
  s.model = 'claude-opus-5-6'
  s.replies = [ok(MISS), ok(MISS)]
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(3)
  // 主对话自己也没命中，说明缓存仍然靠不住，继续停用。
  s.usage = MISS
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(3)
  s.usage = HIT
  await step($)
  await clock.advance(55 * MIN)
  expect(s.forks.length).toBe(4)
})

test('临时错误重试一次，鉴权错误不重试', async ($, on) => {
  const { clock, s } = engine(on)
  s.replies = [failed(529), failed(529)]
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks).toEqual([54 * MIN, 56 * MIN])
  s.replies = [failed(401)]
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(3)
})

test('续期途中用户发话：迟到的结果作废', async ($, on) => {
  const { clock, s } = engine(on)
  s.forkMs = 2 * MIN
  s.replies = [ok(MISS)]
  await step($)
  await clock.advance(55 * MIN)
  s.forkMs = 0
  await step($)
  await clock.advance(10 * MIN)
  expect(s.status.filter(Boolean).length).toBe(0)
})

test('定时任务触发的 GLM 轮次之后不续', { options: { glmTimes: 1 } }, async ($, on) => {
  const { clock, s } = engine(on, 'glm-5.4')
  await $.prompt.submit({ text: 'x', wait: false, origin: { kind: 'scheduled-trigger' } } as never)
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(0)
})

test('GLM 默认不续', async ($, on) => {
  const { clock, s } = engine(on, 'glm-5.4')
  await step($)
  await clock.advance(300 * MIN)
  expect(s.forks.length).toBe(0)
})
