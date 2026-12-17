import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const now = Math.floor(Date.now() / 1000)
const ROWS = [
  `aaaa1111-0000\t${now - 7200}\t2048\t多轮对话补充`,
  `bbbb2222-0000\t${now - 60}\t1024\t多轮对话当前`,
  `cccc3333-0000\t${now - 86400 * 3}\t4096\t网关账号额度`,
].join('\n')
const ALL_ROWS = [
  `aaaa1111-0000\t2026-12-16T01:00:00.000Z\t3\t/Users/me/a.b\t第一轮问题\t${now}\t-Users-me-a-b`,
  `bbbb2222-0000\t2026-12-17T01:00:00.000Z\t12\t~/proj\t当前会话开场\t${now}\t-Users-me`,
  `cccc3333-0000\t\t0\t\t\t${now}\t-Users-me-orphan`,
].join('\n')
const PROJECT = '/home/me/.claude/projects/-Users-me-a-b'

const run = (command: string, args: string) =>
  ({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } }) as const

// Stands in for the engine: the session's root and id, then the plugin's shell
// steps (the project-folder step answers PROJECT, the listing answers ROWS, the
// all-projects listing answers ALL_ROWS, the trash step notes what it was given).
const fake = (
  on: On,
  noted: { listed: string[]; trashed: string[] },
  opts: { listEmpty?: boolean; trashFails?: boolean; allRows?: string; allFails?: boolean } = {},
) => {
  on('session.root', async () => ({ value: '/Users/me/a.b' }))
  on('session.id', async () => ({ value: 'bbbb2222-0000' }))
  on('process.run', async (_$, e) => {
    const out = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const step = e.argv[2] ?? ''
    if (step.includes('function jstr')) {
      if (opts.allFails) {
        return { value: { exitCode: 1, stdout: '', stderr: 'awk: not found', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      return out(opts.allRows ?? ALL_ROWS)
    }
    if (step.includes('for f in')) {
      noted.listed.push(e.argv[4] ?? '')
      return out(opts.listEmpty ? '' : ROWS)
    }
    if (step.includes('projects/$1')) return out(PROJECT)
    noted.trashed.push(`${e.argv[4]} ${e.argv[5]}`)
    return opts.trashFails
      ? { value: { exitCode: 1, stdout: '', stderr: 'mv: Permission denied', isStdoutTruncated: false, isStderrTruncated: false } }
      : out('')
  })
}

test('list-session lays out every project as a table newest first, marking the current one', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('list-session', ''))
  expect(noted.trashed).toEqual([])
  for (const col of ['最近对话', '轮次', '会话ID', '目录', '开场话题']) expect(text).toContain(col)
  expect(text.indexOf('当前会话开场')).toBeLessThan(text.indexOf('第一轮问题'))
  expect(text.indexOf('第一轮问题')).toBeLessThan(text.indexOf('(无标题)'))
  expect(text).toContain('(当前会话)')
  expect(text).toContain('~/proj') // home shortened
  expect(text).toContain('/Users/me/orphan') // cwd falls back to decoded project folder
  expect(text).toContain('共 3 个会话')
  expect(text).toMatch(/\d\d-\d\d \d\d:\d\d/)
})

test('list-session says so when there are no sessions', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted, { allRows: '' })
  const { text = '' } = await $.command.run(run('list-session', ''))
  expect(text).toContain('没有找到任何会话')
})

test('list-session reports a failed shell step', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted, { allFails: true })
  const { text = '' } = await $.command.run(run('list-session', ''))
  expect(text).toContain('读取会话列表失败：exit 1: awk: not found')
})

test('no args lists the project folder (root, encoded) and its sessions newest first, marking the current one', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('rm-session', ''))
  expect(noted.listed).toEqual([PROJECT])
  expect(noted.trashed).toEqual([])
  expect(text.indexOf('多轮对话当前')).toBeLessThan(text.indexOf('多轮对话补充'))
  expect(text).toContain('(当前会话)')
})

test('a project with no transcripts yet says so and names its folder', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted, { listEmpty: true })
  const { text = '' } = await $.command.run(run('rm-session', ''))
  expect(text).toContain(`${PROJECT} 下没有会话`)
})

test('a keyword with one match moves it to the Trash', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('rm-session', '网关'))
  expect(noted.trashed).toEqual([`${PROJECT} cccc3333-0000`])
  expect(text).toContain('废纸篓')
})

test('the current session is refused', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('rm-session', '1'))
  expect(noted.trashed).toEqual([])
  expect(text).toContain('不能删除')
})

test('a keyword that matches several deletes nothing', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('rm-session', '多轮'))
  expect(noted.trashed).toEqual([])
  expect(text).toContain('匹配到 2 个')
})

test('an id prefix picks its session', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  await $.command.run(run('rm-session', 'cccc'))
  expect(noted.trashed).toEqual([`${PROJECT} cccc3333-0000`])
})

test('a query that matches nothing deletes nothing', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted)
  const { text = '' } = await $.command.run(run('rm-session', 'zz-no-such'))
  expect(noted.trashed).toEqual([])
  expect(text).toContain('没有匹配')
})

test('a failed trash step is reported', async ($, on) => {
  const noted = { listed: [], trashed: [] }
  fake(on, noted, { trashFails: true })
  const { text = '' } = await $.command.run(run('rm-session', 'cccc'))
  expect(noted.trashed).toEqual([`${PROJECT} cccc3333-0000`])
  expect(text).toContain('删除失败：mv: Permission denied')
})
