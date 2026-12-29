// Model-to-provider classification and per-provider quota parsing/aggregation
// for statusline-pool (zai, MiniMax, and generic pool). Nothing here touches `$`.

import type { Account, ProviderKind, QuotaWindow } from '../types'
import { clamp } from './figures'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// ─── Provider routing ────────────────────────────────────────────────────────

/**
 * Classify a model id into its optional quota provider implementation:
 * - Zhipu GLM models (e.g. `glm-5.4`, `pool/alice:glm-5.4`, `zhipu/glm-5.4`),
 *   excluding Volcengine Ark routed variants like `ark-glm-*` -> `'zai'`
 * - MiniMax models (e.g. `minimax-m4`, `MiniMax-M4`, `pool/alice:minimax-m4`) -> `'minimax'`
 * - Everything else -> `'pool'`
 */
export function providerOf(modelId: string | undefined): ProviderKind {
  const lower = (modelId ?? '').trim().toLowerCase()
  if (!lower) return 'pool'
  if (/(?:^|[/:_-])ark[-_]/.test(lower)) return 'pool'
  const bare = lower.split(/[/:]/).pop() ?? lower
  if (/(?:^|[-_])glm(?:[-_.\d]|$)/.test(bare) || /(?:^|[/:])(zhipu|zai)[/:]/.test(lower)) return 'zai'
  if (bare.includes('minimax') || /(?:^|[/:])minimax[/:]/.test(lower)) return 'minimax'
  return 'pool'
}

// ─── Shared window helpers ───────────────────────────────────────────────────

type Reading = Pick<QuotaWindow, 'pct' | 'resetsAt'>

/** Whether a window reset after it was read: the reading says nothing about now. */
export const hasReset = (w: Reading, now: number) => w.resetsAt !== null && w.resetsAt <= now

export const windowOf = (account: Account, label: '5H' | '7D', now: number): QuotaWindow | undefined => {
  const w = account.windows.find(w => w.model === null && w.label === label)
  return w && !hasReset(w, now) ? w : undefined
}

const liveWindows = (account: Account, now: number): QuotaWindow[] =>
  account.windows.filter(w => !hasReset(w, now))

const usable = (account: Account, now: number): boolean =>
  account.heldUntil === undefined && liveWindows(account, now).every(w => w.pct < 100)

function backAt(account: Account, now: number): number | null {
  if (account.heldUntil !== undefined) return account.heldUntil
  const full = liveWindows(account, now).filter(w => w.pct >= 100)
  if (full.some(w => w.resetsAt === null)) return null
  return full.length ? Math.max(...full.map(w => w.resetsAt!)) : null
}

/** Normalize epoch timestamps that may arrive as seconds (10-digit) or milliseconds (13-digit). */
function normalizeEpochMs(raw: unknown): number | null {
  const n = finite(raw)
  if (n === null || n <= 0) return null
  return n < 1_000_000_000_000 ? Math.round(n * 1_000) : Math.round(n)
}

// ─── zai (BigModel Coding Plan) ──────────────────────────────────────────────

export const ZAI_QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit'

export type ZaiKey = {
  /** Non-secret stable identifier (never holds the secret suffix). */
  id: string
  /** Display badge ('#1', '#2', or custom 'name=key' label). */
  name: string
  /** Raw API key, kept strictly in module memory. */
  token: string
}

/** Extract a non-secret identifier from a zai key (`<publicId>.<secret>`). */
export function keyIdOf(token: string, index: number): string {
  const trimmed = token.trim()
  const dot = trimmed.indexOf('.')
  if (dot >= 8) return trimmed.slice(0, dot)
  return `slot:${index + 1}`
}

/**
 * Parse `ZAI_AUTH_TOKENS` (comma/semicolon/newline list, optional `name=key`).
 * Does not include the gateway's `ANTHROPIC_AUTH_TOKEN`.
 */
export function parseZaiTokens(tokensEnv: string | undefined): ZaiKey[] {
  const rawEntries: { customName?: string; token: string }[] = []
  const seen = new Set<string>()
  const push = (token: string, customName?: string) => {
    const t = token.trim()
    if (!t || seen.has(t)) return
    seen.add(t)
    rawEntries.push({ customName, token: t })
  }

  for (const part of (tokensEnv ?? '').split(/[,;\n]+/)) {
    const item = part.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    if (eq > 0 && eq < item.length - 1) {
      const label = item.slice(0, eq).trim()
      const value = item.slice(eq + 1).trim()
      if (label && value && !/[.\s]/.test(label)) {
        push(value, label)
        continue
      }
    }
    push(item)
  }

  const usedIds = new Set<string>()
  return rawEntries.map((entry, idx) => {
    const base = keyIdOf(entry.token, idx)
    const id = usedIds.has(base) ? `${base}:${idx + 1}` : base
    usedIds.add(id)
    return {
      id,
      name: entry.customName || `#${idx + 1}`,
      token: entry.token,
    }
  })
}

/** zai quota monitor request; bare key without `Bearer` prefix. */
export function zaiRequestFor(token: string | undefined): { url: string; headers: Record<string, string> } | null {
  const key = (token ?? '').trim()
  if (!key) return null
  return {
    url: ZAI_QUOTA_URL,
    headers: {
      Accept: 'application/json',
      'Accept-Language': 'en-US,en',
      'Content-Type': 'application/json',
      Authorization: key,
    },
  }
}

const PLAN_LIMIT_TYPES = new Set(['TOKENS_LIMIT', 'CREDIT_LIMIT'])
const FIVE = { label: '5H', unit: 3, number: 5 } as const
const WEEK = { label: '7D', unit: 6, number: 1 } as const

function isZaiWindow(item: Record<string, unknown>, unit: number, number: number): boolean {
  const n = finite(item.number)
  return finite(item.unit) === unit && (n === null || n === number)
}

const isUnkeyed = (item: Record<string, unknown>): boolean => finite(item.unit) === null && finite(item.number) === null

function windowOfZaiLimit(item: Record<string, unknown>, label: string): QuotaWindow | null {
  const pct = finite(item.percentage)
  if (pct === null) return null
  return { label, model: null, pct: clamp(pct, 0, 100), resetsAt: normalizeEpochMs(item.nextResetTime) }
}

/** Parse zai's `/api/monitor/usage/quota/limit` payload into 5H/7D windows. */
export function quotaWindowsFromZai(report: unknown): QuotaWindow[] | null {
  if (!isRecord(report) || report.success !== true) return null
  const limits = isRecord(report.data) ? report.data.limits : report.limits
  if (!Array.isArray(limits)) return null
  const plan = limits.filter((l): l is Record<string, unknown> => isRecord(l) && PLAN_LIMIT_TYPES.has(String(l.type)))
  const read = (item: Record<string, unknown> | undefined, w: { label: string }) => (item ? windowOfZaiLimit(item, w.label) : null)
  const fiveHour = plan.find(l => isZaiWindow(l, FIVE.unit, FIVE.number)) ?? plan.find(isUnkeyed)
  const weekly = plan.find(l => isZaiWindow(l, WEEK.unit, WEEK.number))
  const windows = [read(fiveHour, FIVE), read(weekly, WEEK)].filter((w): w is QuotaWindow => w !== null)
  return windows.length ? windows : null
}

// ─── MiniMax Coding Plan ─────────────────────────────────────────────────────

export const MINIMAX_QUOTA_URL = 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'

/** MiniMax coding plan remains request; Bearer-prefixed Authorization header. */
export function minimaxRequestFor(token: string | undefined): { url: string; headers: Record<string, string> } | null {
  const key = (token ?? '').trim()
  if (!key) return null
  return {
    url: MINIMAX_QUOTA_URL,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
    },
  }
}

/**
 * Parse MiniMax's `/v1/api/openplatform/coding_plan/remains` response.
 * Picks `model_name === 'general'` (or the first valid item) and converts
 * remaining percentages into used percentages (`100 - remaining`).
 */
export function quotaFromMinimax(report: unknown): Account[] | null {
  if (!isRecord(report)) return null
  if (isRecord(report.base_resp)) {
    const code = finite(report.base_resp.status_code)
    if (code !== null && code !== 0) return null
  }
  if (!Array.isArray(report.model_remains) || report.model_remains.length === 0) return null
  const items = report.model_remains.filter(isRecord)
  if (items.length === 0) return null

  const entry =
    items.find(item => typeof item.model_name === 'string' && item.model_name.trim().toLowerCase() === 'general') ??
    items[0]!

  const windows: QuotaWindow[] = []
  const fiveRemain = finite(entry.current_interval_remaining_percent)
  if (fiveRemain !== null) {
    windows.push({
      label: '5H',
      model: null,
      pct: clamp(100 - fiveRemain, 0, 100),
      resetsAt: normalizeEpochMs(entry.end_time),
    })
  }
  const weekRemain = finite(entry.current_weekly_remaining_percent)
  if (weekRemain !== null) {
    windows.push({
      label: '7D',
      model: null,
      pct: clamp(100 - weekRemain, 0, 100),
      resetsAt: normalizeEpochMs(entry.weekly_end_time),
    })
  }

  return windows.length > 0 ? [{ id: 'minimax', name: 'MM', tier: '', isCurrent: true, windows }] : null
}

// ─── The gateway's own report (magpie) ───────────────────────────────────────

/** `<baseUrl>/v1/magpie/quotas`: what the key's upstreams have left, told by the gateway. */
export function gatewayQuotaRequestFor(
  baseUrl: string | undefined,
  token: string | undefined,
): { url: string; headers: Record<string, string> } | null {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
  const key = (token ?? '').trim()
  if (!base || !key) return null
  return { url: `${base}/v1/magpie/quotas`, headers: { Accept: 'application/json', Authorization: `Bearer ${key}` } }
}

const WINDOW_LABELS: Readonly<Record<string, '5H' | '7D'>> = { '5 hours': '5H', '7 days': '7D' }

/**
 * Accounts by provider id. A row says its windows (`5 hours`, `7 days`), a
 * balance, or neither; a row with neither is left out. Null when the reply is
 * not such a report, which is how a gateway that has none answers.
 */
export function quotasFromGateway(report: unknown): Record<string, Account[]> | null {
  if (!isRecord(report) || !Array.isArray(report.data)) return null
  const out: Record<string, Account[]> = {}
  for (const row of report.data) {
    if (!isRecord(row) || typeof row.provider !== 'string' || !row.provider) continue
    const windows: QuotaWindow[] = []
    for (const w of Array.isArray(row.windows) ? row.windows : []) {
      if (!isRecord(w) || w.aside === true) continue
      const label = WINDOW_LABELS[String(w.name)]
      const used = finite(w.used)
      if (!label || used === null) continue
      const at = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN
      windows.push({ label, model: null, pct: clamp(used, 0, 100), resetsAt: Number.isFinite(at) ? at : null })
    }
    const balance = typeof row.balance === 'string' && row.balance.trim() ? row.balance.trim() : undefined
    if (windows.length === 0 && balance === undefined) continue
    ;(out[row.provider.toLowerCase()] ??= []).push({
      name: typeof row.name === 'string' ? row.name : row.provider,
      tier: '',
      isCurrent: row.last === true,
      windows,
      ...(balance !== undefined ? { balance } : {}),
    })
  }
  return out
}

/** The provider an id names first: `zai/glm-5.4` -> `zai`. A pool or a routing group names none. */
export function upstreamOf(modelId: string | undefined): string | undefined {
  const id = (modelId ?? '').trim().toLowerCase()
  const slash = id.indexOf('/')
  const first = slash > 0 ? id.slice(0, slash) : ''
  return first && first !== 'pool' && first !== 'group' ? first : undefined
}

// ─── Pool-level aggregation (for zai multi-account pool) ─────────────────────

export type PoolPick =
  | {
      kind: 'windows'
      five?: QuotaWindow
      week?: QuotaWindow
      fiveAt: number | null
      weekAt: number | null
      openCount: number
      totalCount: number
    }
  | { kind: 'none'; backAt: number | null; totalCount: number }
  | { kind: 'unknown' }

/**
 * Aggregate a pool of accounts into the most spacious 5H and 7D windows among
 * usable accounts, each with the soonest reset among usable accounts.
 */
export function poolPick(accounts: readonly Account[], now: number): PoolPick {
  const metered = accounts.filter(a => windowOf(a, '5H', now) !== undefined || windowOf(a, '7D', now) !== undefined)
  if (!metered.length) return { kind: 'unknown' }
  const open = metered.filter(a => usable(a, now))
  if (!open.length) {
    const times = metered.map(a => backAt(a, now)).filter((t): t is number => t !== null)
    return { kind: 'none', backAt: times.length ? Math.min(...times) : null, totalCount: metered.length }
  }
  const least = (label: '5H' | '7D') => {
    let best: { w: QuotaWindow; current: boolean } | undefined
    for (const a of open) {
      const w = windowOf(a, label, now)
      if (w && (!best || w.pct < best.w.pct || (w.pct === best.w.pct && a.isCurrent && !best.current))) {
        best = { w, current: a.isCurrent }
      }
    }
    return best?.w
  }
  const soonest = (label: '5H' | '7D') => {
    const times = open
      .map(a => windowOf(a, label, now)?.resetsAt)
      .filter((t): t is number => typeof t === 'number')
    return times.length ? Math.min(...times) : null
  }
  return {
    kind: 'windows',
    five: least('5H'),
    week: least('7D'),
    fiveAt: soonest('5H'),
    weekAt: soonest('7D'),
    openCount: open.length,
    totalCount: metered.length,
  }
}
