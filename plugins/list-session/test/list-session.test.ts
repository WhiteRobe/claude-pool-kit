import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const now = Math.floor(Date.now() / 1000)
// What the shell step prints, one row per transcript: id, last message time,
// rounds, cwd, opening prompt, file mtime, project folder.
const ALL_ROWS = [
  `aaaa1111-0000\t2026-12-16T01:00:00.000Z\t3\t~/a.b\t第一轮问题\t${now}\t-Users-me-a-b`,
  `bbbb2222-0000\t2026-12-17T01:00:00.000Z\t12\t~/proj\t当前会话开场\t${now}\t-Users-me`,
  `cccc3333-0000\t\t0\t\t\t${now}\t-Users-me-orphan`,
].join('\n')

const run = (args: string) =>
  ({ command: 'list-session', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } }) as const

// Stands in for the engine: the session's id, then the plugin's shell steps
// (scripts notes each one, the listing answers ALL_ROWS).
const fake = (on: On, scripts: string[], opts: { allRows?: string; allFails?: boolean } = {}) => {
  on('session.id', async () => ({ value: 'bbbb2222-0000' }))
  on('process.run', async (_$, e) => {
    scripts.push(e.argv[2] ?? '')
    if (opts.allFails) {
      return { value: { exitCode: 1, stdout: '', stderr: 'awk: not found', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return {
      value: {
        exitCode: 0,
        stdout: opts.allRows ?? ALL_ROWS,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
}

test('lays out every project as a table newest first, marking the current one', async ($, on) => {
  const scripts: string[] = []
  fake(on, scripts)
  const { text = '' } = await $.command.run(run(''))
  for (const col of ['最近对话', '轮次', '会话ID', '目录', '开场话题']) expect(text).toContain(col)
  expect(text.indexOf('当前会话开场')).toBeLessThan(text.indexOf('第一轮问题'))
  expect(text.indexOf('第一轮问题')).toBeLessThan(text.indexOf('(无标题)'))
  expect(text).toContain('(当前会话)')
  expect(text).toContain('~/proj') // home shortened
  expect(text).toContain('/Users/me/orphan') // cwd falls back to the decoded project folder
  expect(text).toContain('共 3 个会话')
  expect(text).toMatch(/\d\d-\d\d \d\d:\d\d/)
})

test('only reads: it runs the listing once and nothing that moves a file', async ($, on) => {
  const scripts: string[] = []
  fake(on, scripts)
  await $.command.run(run(''))
  expect(scripts).toHaveLength(1)
  expect(scripts[0]).toContain('projects')
  expect(scripts[0]).not.toMatch(/\bmv\b|\brm\b/)
})

test('a long cell is cut to its column so rows stay aligned', async ($, on) => {
  const scripts: string[] = []
  // Neither id is the session's, so no row carries the current marker.
  fake(on, scripts, {
    allRows: [
      `aaaa1111-0000\t2026-12-16T01:00:00.000Z\t1\t~\t短\t${now}\t-Users-me`,
      `cccc3333-0000\t2026-12-17T01:00:00.000Z\t1\t~\t${'长'.repeat(60)}\t${now}\t-Users-me`,
    ].join('\n'),
  })
  const { text = '' } = await $.command.run(run(''))
  const lines = text.split('\n')
  // The title column is capped at 46 cells: 22 double-width characters and an ellipsis.
  expect(lines[1].split(/\s{2,}/)[5]).toBe('-'.repeat(46))
  const cells = lines.slice(2, 4).map(line => line.split(/\s{2,}/))
  expect(cells[0][5]).toBe(`${'长'.repeat(22)}…`)
  // Both rows have the same cells in the same columns.
  expect(cells.map(c => c.slice(0, 5))).toEqual([
    [' 1', '12-17 09:00', '1', 'cccc3333', '~'],
    [' 2', '12-16 09:00', '1', 'aaaa1111', '~'],
  ])
})

test('says so when there are no sessions', async ($, on) => {
  const scripts: string[] = []
  fake(on, scripts, { allRows: '' })
  const { text = '' } = await $.command.run(run(''))
  expect(text).toContain('没有找到任何会话')
})

test('reports a failed shell step', async ($, on) => {
  const scripts: string[] = []
  fake(on, scripts, { allFails: true })
  const { text = '' } = await $.command.run(run(''))
  expect(text).toContain('读取会话列表失败：exit 1: awk: not found')
})
