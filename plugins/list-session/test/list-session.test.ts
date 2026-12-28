import type { CommandRunInput, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import type { Session } from '../types'
import { rowId, rowKey, seatAfter, stepped } from '../hooks/ring'
import { FILES, LIST, SHARDS, dealt } from '../hooks/listing'
import { dwidth, formatSize, label, paneColumns, paneHeader, paneRow } from '../hooks/table'

const now = Math.floor(Date.now() / 1000)
// What the shell step prints, one row per transcript: id, last message time,
// rounds, cwd, name, opening prompt, file mtime, project folder, KB on disk, live, last prompt.
const row = (
  id: string,
  last: string,
  rounds: number,
  cwd: string,
  name: string,
  title: string,
  project: string,
  kb: number,
  live = 0,
  recent = '',
) => [id, last, rounds, cwd, name, title, now, project, kb, live, recent].join('\t')

const ID_A = 'aaaa1111-0000'
const ID_B = 'bbbb2222-0000' // the session the commands run in, and one a process has open
const ID_C = 'cccc3333-0000' // never talked in
const FULL_ROWS = [
  row(ID_A, '2026-12-16T01:00:00.000Z', 3, '~/a.b', 'Q4规划', '第一轮问题', '-Users-me-a-b', 22016),
  row(ID_B, '2026-12-17T01:00:00.000Z', 12, '~/proj', 'demo-app', '当前会话开场', '-Users-me', 479, 1),
  row(ID_C, '', 0, '', '', '', '-Users-me-orphan', 4),
].join('\n')
// The fast listing has walked no transcript: no rounds, no opening prompt.
const FAST_ROWS = [
  row(ID_A, '2026-12-16T01:00:00.000Z', 0, '~/a.b', 'Q4规划', '', '-Users-me-a-b', 22016),
  row(ID_B, '2026-12-17T01:00:00.000Z', 0, '~/proj', 'demo-app', '', '-Users-me', 479, 1),
  row(ID_C, '2026-12-16T23:00:00.000Z', 0, '', '', '', '-Users-me-orphan', 4),
].join('\n')

// More transcripts than there are steps to share them.
const TRANSCRIPTS = Array.from({ length: SHARDS + 2 }, (_, i) => `/p/${i}.jsonl`)

const cmd = (args: string): CommandRunInput => ({
  command: 'list-session',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
})

const PANE = {
  plugin: 'list-session',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'list-session',
  viewport: { columns: 70, rows: 20 },
  props: { id: 'list-session', title: '会话', placement: 'inline' as const },
} as const

type Harness = {
  /** Every shell step, its argv: `fast` or `full` and its transcripts for the listing, the session ids for the Trash step. */
  calls: string[][]
  /** The `<mode> <transcript>...` of every listing step. */
  shards: string[][]
  opened: Record<string, unknown>[]
  closed: string[]
  toasts: string[]
  placed: boolean
  fast: string
  full: string
  listingFails: boolean
  fullFails: boolean
  trashStdout: string
  trashFails: boolean
}

// Stands in for the engine: the session's id, the panes, the toasts and the
// plugin's shell steps.
const fake = (on: On, overrides: Partial<Harness> = {}): Harness => {
  const h: Harness = {
    calls: [],
    shards: [],
    opened: [],
    closed: [],
    toasts: [],
    placed: true,
    fast: FAST_ROWS,
    full: FULL_ROWS,
    listingFails: false,
    fullFails: false,
    trashStdout: 'list-session-20261218-220000\n4\nsystem\n',
    trashFails: false,
    ...overrides,
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.id', async () => ({ value: ID_B }))
  on('ui.open', (_$, e) => {
    h.opened.push(e)
    return { value: h.placed ? { isPlaced: true } : { isPlaced: false, reason: 'no surface' } }
  })
  on('ui.close', (_$, e) => {
    h.closed.push(e.id)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    h.toasts.push(e.text)
    return { value: undefined }
  })
  // A ring the engine moves onto one of the pane's elements lands there.
  on('ui.focus', { plugin: '*' }, () => ({}))
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    const last = String(argv[4])
    const listing = last === 'fast' || last === 'full'
    const said = (stdout: string) => ({
      value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (last === 'files') return said(TRANSCRIPTS.join('\n'))
    // A listing is split over several shell steps: the first stands for them
    // all in `calls` and has every row, the others have none.
    if (listing) h.shards.push(argv.slice(4).map(String))
    if (listing && argv[5] !== TRANSCRIPTS[0]) return said('')
    h.calls.push(argv)
    const fails = listing ? h.listingFails || (last === 'full' && h.fullFails) : h.trashFails
    return {
      value: {
        exitCode: fails ? 1 : 0,
        stdout: fails ? '' : listing ? (last === 'fast' ? h.fast : h.full) : h.trashStdout,
        stderr: fails ? (listing ? 'awk: not found' : 'could not move projects/x/aaaa.jsonl') : '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  return h
}

// The pane reads the sessions in the background; wait until `ready` holds.
const until = async (ready: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 200 && !(await ready()); i++) await new Promise(resolve => setTimeout(resolve, 5))
}

// The engine telling the pane that the ring moved onto one of its elements.
const landed = ($: Engine, element: string) =>
  $.ui.focus({
    component: 'Pane',
    requestId: 'list-session',
    plugin: 'list-session',
    element,
    origin: { kind: 'person' },
  })

const openPane = async ($: Engine, on: On, overrides?: Partial<Harness>) => {
  const h = fake(on, overrides)
  const res = await $.command.run(cmd(''))
  const ui = await $.ui.mount(PANE)
  await until(() => h.calls.length >= 2 && h.toasts.length > 0)
  await until(async () => (await ui.find({ text: /正在读取/ })) === undefined)
  // The engine lands the ring on the first row, as its autoFocus element asks.
  // A row is keyed by its session under the generation the pane drew it in;
  // the key is read off the drawing, whatever that is.
  const key = async (id: string): Promise<string> =>
    (await ui.findAll({ type: 'Button' })).map(e => e.key ?? '').find(k => k.endsWith(`:${id}`)) ?? ''
  const rowText = async (id: string): Promise<string> => {
    const k = await key(id)
    return k ? ((await ui.find({ key: k }))?.text ?? '') : ''
  }
  const tick = (id: string): Promise<unknown> => key(id).then(k => ui.press({ key: k }))
  // The engine lands the ring on the first row, as its autoFocus element asks.
  await landed($, await key(ID_B))
  return { h, res, ui, key, rowText, tick }
}

// Terminal cells: CJK characters take two.
const cellsWide = (s: string) => [...s].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)

describe('sizes and the pane row', () => {
  test('sizes read as a person reads them', () => {
    expect([0, 4, 1023, 1024, 7936, 10240, 22016, 479000, 1533916].map(formatSize)).toEqual([
      '0',
      '4K',
      '1023K',
      '1M',
      '7.8M',
      '10M',
      '22M',
      '468M',
      '1.5G',
    ])
  })

  test('a row and the header above it are exactly as wide as the pane', () => {
    const sessions: Session[] = [
      { id: ID_A, last: '2026-12-16T01:00:00.000Z', rounds: 3, cwd: '~/a.b', name: 'Q4规划', title: '', kb: 22016, live: false, recent: '' },
      { id: ID_B, last: '2026-12-17T01:00:00.000Z', rounds: 1200, cwd: '~/proj', name: 'demo-app', title: '', kb: 479, live: true, recent: '' },
      { id: ID_C, last: '', rounds: 0, cwd: '', name: '', title: '', kb: 4, live: false, recent: '' },
    ]
    // From 46 cells up to 97, where the name has all it can take (60), every
    // column fits exactly; a narrower pane gets a row cut at its end.
    for (const width of [46, 66, 97]) {
      const cols = paneColumns(width, sessions, true)
      expect(dwidth(paneHeader(cols))).toBe(width)
      for (const s of sessions) {
        const cells = paneRow(s, cols, { ticked: false, ring: false, full: true })
        expect(cells).toHaveLength(7)
        expect(dwidth(cells.join(''))).toBe(width)
      }
    }
    // The ring, the tick and the size lead a row; a long name is cut to its column.
    const cols = paneColumns(66, sessions, true)
    const cells = paneRow(sessions[0]!, cols, { ticked: true, ring: true, full: true })
    expect([cells[0], cells[1], cells[2], cells[3]]).toEqual(['❯ ', '[x] ', `Q4规划${' '.repeat(cols.name - 6)} `, ' 22M '])
    const long = paneRow({ ...sessions[0]!, name: '山中小屋 Betrayal at House on the Hill' }, cols, { ticked: false, ring: false, full: true })
    expect(dwidth(long[2])).toBe(cols.name + 1)
    expect(long[2]).toContain('…')
  })
})

describe('what a session is called in the pane', () => {
  const s: Session = { id: ID_A, last: '', rounds: 0, cwd: '', name: '', title: '', recent: '', kb: 0, live: false }

  test('its name, else its opening prompt, else its last one', () => {
    expect(label({ ...s, name: '名字', title: '开场', recent: '最近' }, true)).toBe('名字')
    expect(label({ ...s, title: '开场', recent: '最近' }, true)).toBe('开场')
    expect(label({ ...s, recent: '最近' }, false)).toBe('最近')
  })

  test('with none of them it is an empty session, once the transcripts have been read', () => {
    expect(label(s, false)).toBe('-')
    expect(label(s, true)).toBe('(空会话)')
  })
})

describe('the listing script', () => {
  test('its awk program holds no single quote, which would end it in the shell', () => {
    const start = LIST.indexOf("'\nfunction jstr")
    const program = LIST.slice(start + 1, LIST.lastIndexOf("' -\ndone"))
    expect(start).toBeGreaterThan(0)
    expect(program).toContain('lastof("ai-title"')
    expect(program).not.toContain("'")
  })

  test('every transcript goes to one step in each mode, the largest ones to different steps', async ($, on) => {
    const { h, ui } = await openPane($, on)
    const want = (mode: string) => dealt(TRANSCRIPTS, SHARDS).map(share => [mode, ...share])
    expect(h.shards).toEqual([...want('fast'), ...want('full')])
    expect(dealt(TRANSCRIPTS, SHARDS).flat().sort()).toEqual([...TRANSCRIPTS].sort())
    expect(dealt(TRANSCRIPTS, SHARDS).map(share => share[0])).toEqual(TRANSCRIPTS.slice(0, SHARDS))
    expect(dealt(['a'], SHARDS)).toEqual([['a']])
    expect(dealt([], SHARDS)).toEqual([])
    await ui.unmount()
  })
})

describe('where the ring goes', () => {
  const one = (id: string): Session => ({ id, last: '', rounds: 0, cwd: '', name: '', title: '', kb: 0, live: false, recent: '' })
  // By time: B, A, C. By size: A, B, C.
  const byTime = [ID_B, ID_A, ID_C].map(one)
  const bySize = [ID_A, ID_B, ID_C].map(one)

  test('an arrow steps one row from the session the ring is on, and no further at the ends of the list', () => {
    expect(stepped(byTime, ID_A, 1)).toEqual({ from: ID_A, to: ID_C })
    expect(stepped(byTime, ID_A, -1)).toEqual({ from: ID_A, to: ID_B })
    expect(stepped(byTime, ID_C, 1)).toEqual({ from: ID_C, to: ID_C })
    expect(stepped(byTime, ID_B, -1)).toEqual({ from: ID_B, to: ID_B })
    // Before the ring has landed on a row, the first row holds it.
    expect(stepped(byTime, '', 1)).toEqual({ from: ID_B, to: ID_A })
  })

  test('an arrow steps from where its session sits now, not from where it sat before the rows were sorted again', () => {
    expect(stepped(byTime, ID_A, 1).to).toBe(ID_C)
    expect(stepped(bySize, ID_A, 1).to).toBe(ID_B)
  })

  test('a row is keyed by its session under the generation it was drawn in, and a key gives the session back', () => {
    expect(rowKey(3, ID_A)).toBe('row:3:aaaa1111-0000')
    expect(rowId(rowKey(3, ID_A))).toBe(ID_A)
    // An id holds colons of its own; a control and an engine stop are no row.
    expect(rowId(rowKey(0, 'a:b:c'))).toBe('a:b:c')
    expect(rowId('sort')).toBe('')
    expect(rowId(undefined)).toBe('')
  })

  test('on a session that is gone the ring goes to the row that took its place', () => {
    const order = [ID_B, ID_A, ID_C]
    // A was second of three and is deleted: C, which was third, is the second row now.
    expect(seatAfter(order, [ID_B, ID_C], ID_A)).toBe(ID_C)
    // The last row's: the one before it.
    expect(seatAfter(order, [ID_B, ID_A], ID_C)).toBe(ID_A)
    // The first row's, with the one after it deleted too: what is left starts the list.
    expect(seatAfter(order, [ID_A, ID_C], ID_B)).toBe(ID_A)
    expect(seatAfter([ID_B, ID_A, ID_C, 'dddd4444-0000'], [ID_B], ID_C)).toBe(ID_B)
    // Not among the rows there were: the first left.
    expect(seatAfter(order, order, 'eeee5555-0000')).toBe(ID_B)
    expect(seatAfter([], [], '')).toBe('')
  })
})

describe('/list-session plain', () => {
  test('lays out every project as a table newest first, marking the current one', async ($, on) => {
    const h = fake(on)
    const { text = '' } = await $.command.run(cmd('plain'))
    for (const col of ['序号', '最近对话', '轮次', '会话ID', '名称', '大小', '目录', '开场话题']) expect(text).toContain(col)
    // The total comes first: the terminal sets that line after the command's label, the rest in one column.
    expect(text).toMatch(/^共 3 个会话，占用 22M（新→旧）\n序号/)
    // No line a Markdown reader would take for a heading's underline or a list.
    expect(text.split('\n').some(line => /^\s*(-{3,}|\d+[.)] )/.test(line))).toBe(false)
    expect(text).toContain('Q4规划')
    expect(text).toContain('demo-app')
    expect(text).toContain('22M')
    expect(text.indexOf('当前会话开场')).toBeLessThan(text.indexOf('第一轮问题'))
    expect(text.indexOf('第一轮问题')).toBeLessThan(text.indexOf('(无标题)'))
    expect(text).toContain('(当前会话)')
    expect(text).toContain('~/proj') // home shortened
    expect(text).toContain('共 3 个会话，占用 22M（新→旧）')
    expect(text).toMatch(/\d\d-\d\d \d\d:\d\d/)
    // Only the full listing: a text table needs every column at once.
    expect(h.calls.map(a => a[4])).toEqual(['full'])
  })

  test('only reads: the listing runs the one shell step and nothing that moves a file', async ($, on) => {
    const h = fake(on)
    await $.command.run(cmd('plain'))
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]?.[2]).toBe(LIST)
    expect(FILES).toContain('projects')
    for (const script of [FILES, LIST]) expect(script).not.toMatch(/\bmv\b|\brm\b/)
  })

  test('a long cell is cut to its column so rows stay aligned', async ($, on) => {
    fake(on, {
      full: [
        row(ID_A, '2026-12-16T01:00:00.000Z', 1, '~', 'Q4规划', '第一轮问题', '-Users-me', 1),
        row(ID_B, '2026-12-17T01:00:00.000Z', 1, '~/proj', '山中小屋 Betrayal at House on the Hill', '长'.repeat(60), '-Users-me', 1),
        row(ID_C, '2026-12-18T01:00:00.000Z', 1, '~', '  ', '第三轮问题', '-Users-me', 1),
      ].join('\n'),
    })
    const { text = '' } = await $.command.run(cmd('plain'))
    const lines = text.split('\n')
    const cells = lines.slice(3, 6).map(line => line.split(/\s{2,}/))
    // Newest first: a session without a name, a name too long for its column, a short one.
    expect(cells.map(c => c[4])).toEqual(['-', '山中小屋 Betrayal a…', 'Q4规划'])
    // The second one's title, 60 double-width characters, is cut to 40 cells: 19 and an ellipsis.
    expect(cells[1]?.[7]).toBe(`${'长'.repeat(19)}…`)
    // The name column takes the width of its longest name after the cut.
    expect(lines[2]?.split(/\s{2,}/)[4]).toBe('─'.repeat(20))
    // What follows starts in the same cells of every row, whatever the name's width.
    expect(cells.map(c => c[6])).toEqual(['~', '~/proj', '~'])
  })

  test('the widest row, the current marker included, fits a 150-column terminal', async ($, on) => {
    fake(on, {
      full: [
        row(ID_B, '2026-12-17T01:00:00.000Z', 255, `~/${'a'.repeat(26)}`, 'n'.repeat(20), 't'.repeat(40), '-Users-me', 1),
        row(ID_A, '2026-12-16T01:00:00.000Z', 255, `~/${'a'.repeat(26)}`, 'n'.repeat(20), 't'.repeat(40), '-Users-me', 1),
      ].join('\n'),
    })
    const { text = '' } = await $.command.run(cmd('plain'))
    // The table is indented five cells in the terminal.
    expect(Math.max(...text.split('\n').map(cellsWide))).toBeLessThanOrEqual(145)
    expect(text).toContain('  (当前会话)')
    expect(text).toContain('255')
  })

  test('says so when there are no sessions', async ($, on) => {
    fake(on, { full: '' })
    const { text = '' } = await $.command.run(cmd('plain'))
    expect(text).toContain('没有找到任何会话')
  })

  test('reports a failed shell step', async ($, on) => {
    fake(on, { listingFails: true })
    const { text = '' } = await $.command.run(cmd('plain'))
    expect(text).toContain('读取会话列表失败：exit 1: awk: not found')
  })

  test('with no surface that draws a pane, prints the table instead', async ($, on) => {
    const h = fake(on, { placed: false })
    const { text = '' } = await $.command.run(cmd(''))
    expect(h.closed).toEqual(['list-session'])
    expect(text).toContain('共 3 个会话，占用 22M')
  })
})

describe('the /list-session pane', () => {
  test('opens focused, reads quickly first and then in full, and draws one row a session', async ($, on) => {
    const { h, res, ui, rowText } = await openPane($, on)
    expect(res.text).toBeUndefined()
    expect(h.opened[0]).toMatchObject({ id: 'list-session', title: '会话', focus: true, closeOnEscape: true })
    expect(h.calls.map(a => a[4])).toEqual(['fast', 'full'])

    expect((await ui.find({ text: /会话 3 个 · 共 22M/ }))?.text).toContain('会话 3 个')
    // Newest first: the ring on the first row, a live session marked [=] and never ticked.
    expect(await rowText(ID_B)).toMatch(/^❯ \[=\] demo-app\s+479K\s+12-17 09:00\s+12\s+bbbb2222$/)
    expect(await rowText(ID_A)).toMatch(/^ {2}\[ \] Q4规划\s+22M\s+12-16 09:00\s+3\s+aaaa1111$/)
    // A session never talked in has no time to show once its transcript has been read.
    expect(await rowText(ID_C)).toMatch(/^ {2}\[ \] \(空会话\)\s+4K\s+-\s+0\s+cccc3333$/)
    // The line under the table names the ring row's folder and opening prompt.
    expect(await ui.find({ text: /~\/proj · 当前会话开场/ })).toBeDefined()
    expect(await ui.find({ key: 'delete' })).toBeDefined()
    await ui.unmount()
  })

  test('names are there from the fast listing, and a full one that fails keeps them and says so', async ($, on) => {
    const { h, ui, rowText } = await openPane($, on, {
      fullFails: true,
      fast: [
        row(ID_A, '2026-12-16T01:00:00.000Z', 0, '~', '自动标题', '', '-Users-me', 1),
        row(ID_B, '2026-12-17T01:00:00.000Z', 0, '~', '', '', '-Users-me', 1, 1, '最近一次提问'),
      ].join('\n'),
    })
    expect(h.calls.map(a => a[4])).toEqual(['fast', 'full'])
    expect(await rowText(ID_A)).toContain('自动标题')
    expect(await rowText(ID_B)).toContain('最近一次提问')
    expect(await ui.find({ text: /正在读取/ })).toBeUndefined()
    expect(await ui.find({ text: /轮次和开场话题没有读出来/ })).toBeDefined()
    await ui.unmount()
  })

  test('a press ticks a row, a ticks every row that can be deleted, c clears, and a live row refuses', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on)
    await tick(ID_A)
    expect(await rowText(ID_A)).toContain('[x]')
    expect(await rowText(ID_C)).toContain('[ ]')
    expect(await ui.find({ text: /已勾选 1 个 · 共 22M/ })).toBeDefined()
    expect((await ui.find({ key: 'delete' }))?.text).toContain('删除勾选的 1 个')

    await tick(ID_B)
    expect(await rowText(ID_B)).toContain('[=]')
    expect(h.toasts.at(-1)).toContain('正在运行')

    await ui.press({ key: 'tick-all' })
    expect([await rowText(ID_B), await rowText(ID_A), await rowText(ID_C)].map(text => text.includes('[x]'))).toEqual([false, true, true])
    expect((await ui.find({ key: 'delete' }))?.text).toContain('删除勾选的 2 个')

    await ui.press({ key: 'clear' })
    expect(await ui.find({ text: /已勾选/ })).toBeUndefined()
    expect(h.calls).toHaveLength(2) // nothing has been moved
    await ui.unmount()
  })

  test('the ring is marked on the row it landed on, and the line under the table names that session', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on)
    await landed($, await key(ID_A)) // a Tab, as the engine raises it
    expect(await rowText(ID_A)).toMatch(/^❯ /)
    expect(await rowText(ID_B)).toMatch(/^ {2}/)
    expect(await ui.find({ text: /~\/a\.b · 第一轮问题/ })).toBeDefined()
    expect(await ui.find({ text: /~\/proj · 当前会话开场/ })).toBeUndefined()
    // Onto one of the pane's controls, and to one of the engine's own stops: the row is still the one to come back to.
    await landed($, 'sort')
    expect(await rowText(ID_A)).toMatch(/^❯ /)
    await ui.unmount()
  })

  test('the ring stays on its session when the rows are sorted again', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on)
    await landed($, await key(ID_A))
    // By size ID_A is first, where ID_B was: the marker goes with the session, not with the place.
    await ui.press({ key: 'sort' })
    expect(await rowText(ID_A)).toMatch(/^❯ /)
    expect(await rowText(ID_B)).toMatch(/^ {2}\[=\]/)
    // And back by time, where it is second again.
    await ui.press({ key: 'sort' })
    expect(await rowText(ID_A)).toMatch(/^❯ /)
    expect(await rowText(ID_B)).toMatch(/^ {2}\[=\]/)
    await ui.unmount()
  })

  test('deleting the session under the ring moves it to the row that took that place', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on)
    await landed($, await key(ID_A))
    await tick(ID_A)
    await ui.press({ key: 'delete' })
    await until(() => h.calls.length === 3)
    // ID_C, which was third, is the second row now.
    expect(await rowText(ID_C)).toMatch(/^❯ \[ \]/)
    expect(await rowText(ID_B)).toMatch(/^ {2}\[=\]/)
  })

  test('x moves the ticked sessions to the Trash, one folder for them all, and drops them from the table', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on)
    await ui.press({ key: 'delete' })
    expect(h.toasts.at(-1)).toContain('先勾选要删除的会话')

    await tick(ID_A)
    await tick(ID_C)
    expect((await ui.find({ key: 'delete' }))?.text).toContain('删除勾选的 2 个')
    await ui.press({ key: 'delete' })
    await until(() => h.calls.length === 3)

    // The ids go to the Trash step as arguments after the script, never the live one's.
    expect(h.calls[2]?.slice(4)).toEqual([ID_A, ID_C])
    expect(h.calls[2]?.slice(0, 4)).toEqual(['/bin/sh', '-c', expect.stringContaining('.session-trash'), 'list-session'])
    expect(h.toasts.at(-1)).toBe('已把 2 个会话移到废纸篓，可以找回')

    expect((await ui.find({ text: /会话 1 个 · 共 479K/ }))?.text).toContain('会话 1 个')
    expect(await rowText(ID_A)).toBe('')
    expect(await rowText(ID_C)).toBe('')
    // The ring was not on a deleted row: it stays where it was.
    expect(await rowText(ID_B)).toMatch(/^❯ \[=\]/)
    await ui.unmount()
  })

  test('says where the sessions went when the system has no Trash', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on, { trashStdout: 'list-session-20261218-220100\n2\nkept\n' })
    await tick(ID_A)
    await ui.press({ key: 'delete' })
    await until(() => h.calls.length === 3)
    expect(h.toasts.at(-1)).toBe('1 个会话已移到 .session-trash，可找回')
    await ui.unmount()
  })

  test('a Trash step that fails leaves the table as it was', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on, { trashFails: true })
    await tick(ID_A)
    await ui.press({ key: 'delete' })
    await until(() => h.toasts.some(text => text.includes('删除没有完成')))
    expect(h.toasts.at(-1)).toBe('删除没有完成：exit 1: could not move projects/x/aaaa.jsonl')
    expect(await rowText(ID_A)).toContain('[x]')
    expect(await ui.find({ text: /会话 3 个/ })).toBeDefined()
    await ui.unmount()
  })

  test('a listing that fails is said in the pane and in a toast, and is not started again by itself', async ($, on) => {
    const { h, ui, key, tick, rowText } = await openPane($, on, { listingFails: true })
    expect(h.toasts[0]).toBe('读取会话列表失败：exit 1: awk: not found')
    expect(await ui.find({ text: /读取会话列表失败：exit 1: awk: not found/ })).toBeDefined()
    expect(h.calls.map(a => a[4])).toEqual(['fast'])
  })
})
