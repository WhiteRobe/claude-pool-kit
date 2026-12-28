import type { Session, SortBy } from '../types'

// Terminal display width: CJK / emoji take two cells, combining marks none.
const charWidth = (cp: number) => {
  if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  )
    return 2
  return 1
}

export const dwidth = (s: string): number => {
  let w = 0
  for (const ch of s) w += charWidth(ch.codePointAt(0)!)
  return w
}

/** One line, cut to `max` cells with an ellipsis at the end when it was cut. */
export const fit = (s: string, max: number): string => {
  const one = s.replace(/\s+/g, ' ').trim()
  if (dwidth(one) <= max) return one
  let w = 0
  let out = ''
  for (const ch of one) {
    const cw = charWidth(ch.codePointAt(0)!)
    if (w + cw > max - 1) break
    out += ch
    w += cw
  }
  return `${out}…`
}

export const padR = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - dwidth(s)))
export const padL = (s: string, w: number) => ' '.repeat(Math.max(0, w - dwidth(s))) + s

/** `月-日 时:分` in the local zone; `-` for a session with no message. */
export const fmtTime = (iso: string): string => {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '-'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const fixed = (n: number, digits: number) => n.toFixed(digits).replace(/\.0$/, '')

/** KB as a person reads it: `640K`, `7.9M`, `1.5G`. */
export const formatSize = (kb: number): string => {
  if (!(kb > 0)) return '0'
  if (kb < 1024) return `${Math.max(1, Math.round(kb))}K`
  if (kb < 1024 * 1024) return `${kb < 10240 ? fixed(kb / 1024, 1) : Math.round(kb / 1024)}M`
  return `${fixed(kb / (1024 * 1024), 1)}G`
}

/** Newest message first, sessions without a message last; or largest on disk first. */
export const sortSessions = (sessions: readonly Session[], sortBy: SortBy): Session[] => {
  const byTime = (a: Session, b: Session) => {
    if (!a.last && !b.last) return 0
    if (!a.last) return 1
    if (!b.last) return -1
    return b.last.localeCompare(a.last)
  }
  return sortBy === 'size' ? [...sessions].sort((a, b) => b.kb - a.kb || byTime(a, b)) : [...sessions].sort(byTime)
}

// Caps that keep the widest row on one line in the 153-column terminal it is
// read in: 133 cells for the table, 12 for the current marker after it, and
// five the terminal indents the table by.
const NAME_CELLS = 20
const DIR_CELLS = 28
const TITLE_CELLS = 40

/**
 * The table `/list-session plain` prints, as plain text. Its first line is
 * the total: the terminal sets a command's first line after the command's own
 * label and indents the rest, so the header and the rows start in one column.
 * The rule is drawn with `─`: a line of dashes reads as Markdown there.
 */
export const renderTable = (sessions: readonly Session[], sortBy: SortBy, current: string): string => {
  const table = sortSessions(sessions, sortBy).map(s => ({
    id: s.id.slice(0, 8),
    time: fmtTime(s.last),
    rounds: String(s.rounds),
    name: s.name || '-',
    size: formatSize(s.kb),
    dir: s.cwd,
    title: s.title || '(无标题)',
    current: s.id === current,
  }))

  const wIdx = Math.max(2, String(table.length).length)
  const wTime = 11
  const wRounds = Math.max(dwidth('轮次'), ...table.map(r => dwidth(r.rounds)))
  const wName = Math.min(NAME_CELLS, Math.max(dwidth('名称'), ...table.map(r => dwidth(r.name))))
  const wSize = Math.max(dwidth('大小'), ...table.map(r => dwidth(r.size)))
  const wDir = Math.min(DIR_CELLS, Math.max(dwidth('目录'), ...table.map(r => dwidth(r.dir))))
  const wTitle = Math.min(TITLE_CELLS, Math.max(dwidth('开场话题'), ...table.map(r => dwidth(r.title))))

  const header = [
    padL('序号', wIdx),
    padR('最近对话', wTime),
    padL('轮次', wRounds),
    padR('会话ID', 8),
    padR('名称', wName),
    padL('大小', wSize),
    padR('目录', wDir),
    '开场话题',
  ].join('  ')
  const rule = [wIdx, wTime, wRounds, 8, wName, wSize, wDir, wTitle].map(w => '─'.repeat(w)).join('  ')

  const lines = table.map((r, i) =>
    [
      padL(String(i + 1), wIdx),
      padR(r.time, wTime),
      padL(r.rounds, wRounds),
      padR(r.id, 8),
      padR(fit(r.name, wName), wName),
      padL(fit(r.size, wSize), wSize),
      padR(fit(r.dir, wDir), wDir),
      fit(r.title, wTitle),
    ].join('  ') + (r.current ? '  (当前会话)' : ''),
  )

  const total = formatSize(sessions.reduce((sum, s) => sum + s.kb, 0))
  return [`共 ${table.length} 个会话，占用 ${total}（${sortBy === 'size' ? '占用大→小' : '新→旧'}）`, `${header}\n${rule}\n${lines.join('\n')}`].join(
    '\n',
  )
}

/** Cells of a pane row: the name takes what the other cells leave of the width. */
export type PaneColumns = { name: number; size: number; rounds: number }

export const paneColumns = (width: number, sessions: readonly Session[], full: boolean): PaneColumns => {
  const size = Math.max(dwidth('大小'), ...sessions.map(s => dwidth(formatSize(s.kb))))
  const rounds = Math.max(dwidth('轮次'), ...(full ? sessions.map(s => dwidth(String(s.rounds))) : [1]))
  // The mark and the `[x] ` box carry their own trailing space (6 cells); the
  // name, the size, the time and the rounds each take one more after them.
  const rest = 2 + 4 + size + 11 + rounds + 8 + 4
  return { name: Math.max(6, Math.min(60, width - rest)), size, rounds }
}

export const paneHeader = (c: PaneColumns): string =>
  ['', '    ', padR('名称', c.name), padL('大小', c.size), padR('最近对话', 11), padL('轮次', c.rounds), padR('会话ID', 8)].join(
    ' ',
  )

/**
 * What stands for a session in the pane's name column: its name, else its
 * opening prompt, else its last one. A session with none of them was never
 * talked in, which is only certain once its transcript has been read.
 */
export const label = (s: Session, full: boolean): string =>
  s.name || s.title || s.recent || (full ? '(空会话)' : '-')

/** The seven cells of a row, each padded to its column and followed by a space save the last. */
export const paneRow = (
  s: Session,
  c: PaneColumns,
  state: { ticked: boolean; ring: boolean; full: boolean },
): string[] => [
  state.ring ? '❯ ' : '  ',
  s.live ? '[=] ' : state.ticked ? '[x] ' : '[ ] ',
  `${padR(fit(label(s, state.full), c.name), c.name)} `,
  `${padL(formatSize(s.kb), c.size)} `,
  `${padR(fmtTime(s.last), 11)} `,
  `${padL(state.full ? String(s.rounds) : '', c.rounds)} `,
  s.id.slice(0, 8),
]
