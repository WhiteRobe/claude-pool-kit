import type { Hook, ModelUsage, Register } from 'claude-code'

// 主对话每次请求结束后开始等待，下一次请求一发出就取消。等到了就用 $.model.fork
// 重放最后一次请求：读一遍缓存，缓存重新计时，对话里不留内容。

type Api = Parameters<Hook<'turn.complete'>>[0]
type Policy = { name: 'claude' | 'glm'; idleMs: number; ttlMs: number; times: number }
type Keeper = {
  minTokens: number
  claude: Policy
  glm: Policy
  timer?: { cancel: () => void }
  /** 有新的主请求就加一，旧的等待和旧的结果据此作废。 */
  gen: number
  /** 最后一次读到缓存的请求是什么时候发出的。缓存从发出时计时，不从收到回复时计时。 */
  sentAt: number
  model?: string
  session?: string
  count: number
  misses: number
  retried: boolean
  /** 连续两次未命中后停用，主对话再次命中才恢复。 */
  off: boolean
  scheduled: boolean
  holding: boolean
  before?: string
  shown: boolean
}

const MIN = 60_000
const PING = 'Reply with just "ok". Do not call tools.'
// 自带的空闲压缩大约在第 54 分钟触发，和第一次续期撞在一起。续期期间把它的门槛调到够不着，停下后还原。
const OUT_OF_REACH = '1000000000000'

const clock = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
/** 读到的不到总输入的一半，就是没有命中。 */
const missed = (u: ModelUsage) =>
  u.cache_read_input_tokens * 2 < u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens

function debug($: Api, text: string) {
  $.ui.log(`cache-keeper: ${text}`, { to: 'debug' })
}

function status($: Api, k: Keeper, text: string | undefined) {
  if (text === undefined && !k.shown) return
  k.shown = text !== undefined
  $.ui.status(text)
}

function cancel(k: Keeper) {
  k.timer?.cancel()
  k.timer = undefined
}

async function hold($: Api, k: Keeper) {
  if (k.holding) return
  k.holding = true
  const now = await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS')
  k.before = now === OUT_OF_REACH ? undefined : now
  const r = await $.env.set('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS', OUT_OF_REACH)
  if (r.deny !== undefined) debug($, `没能推迟自带的空闲压缩：${r.deny}`)
}

async function release($: Api, k: Keeper) {
  if (!k.holding) return
  k.holding = false
  if ((await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS')) === OUT_OF_REACH) {
    await $.env.set('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS', k.before)
  }
}

async function stop($: Api, k: Keeper, why: string, tell?: string) {
  cancel(k)
  debug($, `停止，${why}`)
  if (tell !== undefined) status($, k, tell)
  await release($, k)
}

async function policyOf($: Api, k: Keeper): Promise<Policy | undefined> {
  const leaf = (k.model ?? '').split('/').pop()!.replace(/\[[^\]]*\]$/, '').toLowerCase()
  if (/^(claude-|opus|sonnet|haiku|fable)/.test(leaf)) {
    return (await $.session.usage()).promptCache?.ttl === '1h' ? k.claude : undefined
  }
  return /(^|[:-])glm-/.test(leaf) ? k.glm : undefined
}

async function arm($: Api, k: Keeper, wait?: number) {
  cancel(k)
  const gen = k.gen
  const p = await policyOf($, k)
  if (k.gen !== gen) return
  if (!p || p.times < 1) return stop($, k, `${k.model ?? '未知模型'} 不续期`)
  if (k.off) return stop($, k, '缓存连续两次未命中')
  if (p.name === 'glm' && k.scheduled) return stop($, k, '定时任务会自己再来')
  if (k.count >= p.times) return stop($, k, `已续 ${k.count} 次`)
  if (p.name === 'claude') await hold($, k)
  const now = await $.clock.now()
  if (k.gen !== gen) return
  k.timer = $.clock.after(wait ?? Math.max(0, k.sentAt + p.idleMs - now), () => {
    k.timer = undefined
    void wake($, k, p, gen).catch(e => stop($, k, `出错：${errorText(e)}`))
  })
}

async function wake($: Api, k: Keeper, p: Policy, gen: number) {
  const [now, session, model, usage] = await Promise.all([$.clock.now(), $.session.id(), $.session.model(), $.session.usage()])
  if (k.gen !== gen) return
  // 电脑休眠时定时器不走，过期后再续等于整段重算。
  if (now >= k.sentAt + p.ttlMs) return stop($, k, '缓存已经过期', `缓存已在 ${clock(k.sentAt + p.ttlMs)} 过期`)
  if (session !== k.session) return stop($, k, '已换成新会话')
  if (model !== k.model) return stop($, k, '已切换模型')
  // 压缩或清理旧结果之后，旧请求的缓存不会再有人读。
  if (usage.promptCache !== undefined && usage.promptCache.recacheTokens === undefined) return stop($, k, '对话已经压缩')
  const tokens = usage.context.tokens ?? 0
  if (tokens < k.minTokens) return stop($, k, `上下文只有 ${tokens} token`)

  const r = await $.model.fork({ prompt: PING })
  if (k.gen !== gen) return
  if (!r.isAnswered && r.reason !== 'empty-reply') {
    const later = Math.min(2 * MIN, p.idleMs / 4)
    const code = r.reason === 'api-error' ? r.status : undefined
    const transient = r.reason === 'api-error' && (!code || code === 408 || code === 429 || code >= 500)
    if (transient && !k.retried && (await $.clock.now()) + later + 15_000 < k.sentAt + p.ttlMs) {
      if (k.gen !== gen) return
      k.retried = true
      debug($, `续期失败（${code ?? r.reason}），稍后重试一次`)
      return arm($, k, later)
    }
    return stop($, k, `续期失败（${code ?? r.reason}）`, '缓存续期失败')
  }

  const u = r.usage
  const age = Math.round((now - k.sentAt) / 1000)
  const said = `距上次 ${age} 秒，读取 ${u.cache_read_input_tokens}，写入 ${u.cache_creation_input_tokens}，未缓存 ${u.input_tokens}，输出 ${u.output_tokens}`
  k.count += 1
  k.retried = false
  k.sentAt = now
  if (missed(u)) {
    k.misses += 1
    k.off = k.misses >= 2
    debug($, `第 ${k.count} 次续期未命中，${said}`)
    // Claude 未命中时已经重写了一份，可以接着续；GLM 说明缓存靠不住，这段空闲不再续。
    if (k.off || p.name === 'glm') return stop($, k, '缓存未命中', '缓存续期未命中，已停止')
  } else {
    k.misses = 0
    debug($, `第 ${k.count} 次续期命中，${said}`)
  }
  status($, k, `缓存已续 ${k.count}/${p.times} 次，保留到 ${clock(now + p.ttlMs)}`)
  await arm($, k)
}

export const register: Register = (on, options) => {
  const num = (key: string, fallback: number) => {
    const v = options[key]
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const k: Keeper = {
    minTokens: num('minTokens', 50_000),
    claude: { name: 'claude', idleMs: num('claudeIdleMinutes', 54) * MIN, ttlMs: 60 * MIN, times: num('claudeTimes', 3) },
    glm: { name: 'glm', idleMs: num('glmIdleMinutes', 5) * MIN, ttlMs: num('glmTtlMinutes', 6) * MIN, times: num('glmTimes', 0) },
    gen: 0,
    sentAt: 0,
    count: 0,
    misses: 0,
    retried: false,
    off: false,
    scheduled: false,
    holding: false,
    shown: false,
  }

  on('prompt.submit', ($, e, next) => {
    k.scheduled = e.origin?.kind === 'scheduled-trigger'
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    cancel(k)
    const gen = ++k.gen
    k.count = 0
    k.retried = false
    status($, k, undefined)
    const at = await $.clock.now()
    const r = yield* next(e)
    if (k.gen !== gen || !r.usage) return r
    k.sentAt = at
    if (r.usage.cache_read_input_tokens > 0 && !missed(r.usage)) {
      k.misses = 0
      k.off = false
    }
    try {
      const [model, session] = await Promise.all([$.session.model(), $.session.id()])
      k.model = model
      k.session = session
      if (k.gen === gen) await arm($, k)
    } catch (err) {
      debug($, `没能开始计时：${errorText(err)}`)
    }
    return r
  })

  on('session.end', async ($, e, next) => {
    cancel(k)
    k.gen += 1
    status($, k, undefined)
    await release($, k).catch(() => {})
    return next(e)
  })
}
