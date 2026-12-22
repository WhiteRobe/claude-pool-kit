import { describe, expect, test } from 'claude-code/testing'

import {
  applyPluginUpdate,
  checkPluginUpdate,
  describeOutcome,
  parseLeftRightCount,
  parseOneline,
  type ProcRunner,
} from '../hooks/updater'
import { parseCache, parseRemoteRates, cacheIsFresh, serializeCache } from '../hooks/rates-remote'

/** Scripted git runner: map argv prefixes to canned results. */
function scripted(responses: Record<string, { exitCode?: number; stdout?: string; stderr?: string }>): ProcRunner {
  return (argv: readonly string[]) => {
    const key = argv.slice(0, 3).join(' ')
    // Match by the distinctive subcommand args.
    const full = argv.join(' ')
    for (const [pattern, res] of Object.entries(responses)) {
      if (full.includes(pattern)) {
        return Promise.resolve({
          exitCode: res.exitCode ?? 0,
          stdout: res.stdout ?? '',
          stderr: res.stderr ?? '',
        })
      }
    }
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
  }
}

describe('git output parsing', () => {
  test('left-right count splits ahead/behind', () => {
    expect(parseLeftRightCount('0\t2')).toEqual({ ahead: 0, behind: 2 })
    expect(parseLeftRightCount('3\t1')).toEqual({ ahead: 3, behind: 1 })
    expect(parseLeftRightCount('')).toEqual({ ahead: 0, behind: 0 })
  })

  test('oneline keeps up to limit and trims', () => {
    expect(parseOneline('a\nb\nc', 2)).toEqual(['a', 'b'])
  })
})

describe('checkPluginUpdate', () => {
  test('non-git install is unsupported', async () => {
    const run: ProcRunner = async () => ({ exitCode: 128, stdout: '', stderr: 'not a git repo' })
    const out = await checkPluginUpdate(run, '/copy/plugin')
    expect(out.state).toBe('unsupported')
  })

  test('up to date reports current with head', async () => {
    const run = scripted({
      'rev-parse --show-toplevel': { stdout: '/repo\n' },
      'rev-parse --abbrev-ref HEAD': { stdout: 'master\n' },
      'rev-list --left-right --count': { stdout: '0\t0\n' },
      'rev-parse --short HEAD': { stdout: 'abc1234\n' },
    })
    const out = await checkPluginUpdate(run, '/repo')
    expect(out).toMatchObject({ state: 'current', branch: 'master', head: 'abc1234' })
  })

  test('behind lists incoming commits', async () => {
    const run = scripted({
      'rev-parse --show-toplevel': { stdout: '/repo\n' },
      'rev-parse --abbrev-ref HEAD': { stdout: 'main\n' },
      'rev-list --left-right --count': { stdout: '0\t2\n' },
      'rev-parse --short HEAD': { stdout: 'f07319c\n' },
      'log --oneline': { stdout: '1c49254 feat rates\nf07319c clz\n' },
    })
    const out = await checkPluginUpdate(run, '/repo')
    expect(out.state).toBe('behind')
    if (out.state === 'behind') {
      expect(out.behind).toBe(2)
      expect(out.commits[0]).toContain('feat rates')
    }
  })

  test('fetch failure is check-failed', async () => {
    const run = scripted({
      'rev-parse --show-toplevel': { stdout: '/repo\n' },
      'rev-parse --abbrev-ref HEAD': { stdout: 'master\n' },
      'fetch origin': { exitCode: 128, stderr: 'Permission denied' },
    })
    const out = await checkPluginUpdate(run, '/repo')
    expect(out.state).toBe('check-failed')
    expect(out).toMatchObject({ state: 'check-failed' })
    if (out.state === 'check-failed') expect(out.detail).toContain('fetch')
  })
})

describe('applyPluginUpdate', () => {
  test('ff-only success reports moved count', async () => {
    const run = scripted({
      'merge --ff-only': { stdout: 'Updating f07319c..1c49254\n' },
      'log --oneline': { stdout: '1c49254 feat\n' },
      'rev-list --count': { stdout: '1\n' },
    })
    const out = await applyPluginUpdate(run, '/repo', 'master')
    expect(out.state).toBe('updated')
    if (out.state === 'updated') expect(out.behind).toBe(1)
  })

  test('blocked merge (dirty tree) reports update-failed with git detail', async () => {
    const run = scripted({
      'merge --ff-only': {
        exitCode: 1,
        stderr: 'Your local changes to the following files would be overwritten by merge:\n  hooks/x.ts',
      },
    })
    const out = await applyPluginUpdate(run, '/repo', 'master')
    expect(out.state).toBe('update-failed')
    if (out.state === 'update-failed') expect(out.detail).toContain('would be overwritten')
  })
})

describe('describeOutcome', () => {
  test('covers the main states', () => {
    expect(describeOutcome({ state: 'current', branch: 'master', head: 'abc' })).toContain('最新')
    expect(describeOutcome({ state: 'updated', branch: 'master', behind: 2, commits: [] })).toContain('2 个提交')
    expect(describeOutcome({ state: 'unsupported', detail: '复制安装' })).toBe('复制安装')
  })
})

describe('remote rates card', () => {
  test('parses a valid card and drops bad values', () => {
    const rates = parseRemoteRates(
      JSON.stringify({ schema: 'model-rates/v1', rates: { 'glm-5.4': 11.5, bad: -1, nope: 'x', zero: 0 } }),
    )
    expect(rates).toEqual({ 'glm-5.4': 11.5 })
  })

  test('invalid json / missing rates -> undefined', () => {
    expect(parseRemoteRates('nope')).toBeUndefined()
    expect(parseRemoteRates(JSON.stringify({ foo: 1 }))).toBeUndefined()
  })

  test('cache round-trip and freshness', () => {
    const cache = { fetchedAt: 1000, url: 'u', rates: { 'glm-5.4': 11.5 } }
    const text = serializeCache(cache)
    const parsed = parseCache(text)
    expect(parsed?.rates['glm-5.4']).toBe(11.5)
    expect(cacheIsFresh(parsed, 2000, 60_000)).toBe(true)
    expect(cacheIsFresh(parsed, 100_000, 60_000)).toBe(false)
    expect(cacheIsFresh(undefined, 1000, 60_000)).toBe(false)
    expect(parseCache('{bad')).toBeUndefined()
  })
})
