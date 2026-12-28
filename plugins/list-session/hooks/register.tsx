import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Session, SessionList, SortBy } from '../types'
import { runListing, trashSessions } from './listing'
import { ringAt, rowId, rowKey, seatAfter, stepped } from './ring'
import { fit, formatSize, paneColumns, paneHeader, paneRow, renderTable, sortSessions } from './table'

const PANE = 'list-session'
/** Counts the times the rows were drawn in another order; a row's key carries it (see `reseed`). */
let generation = 0

const EMPTY_LIST: SessionList = { sessions: [], full: false }
const NO_TICKS: string[] = []

const listAtom = atom({ plugin: 'list-session', key: 'list' } as const, EMPTY_LIST, { shape: 'list-2' })
const tickedAtom = atom({ plugin: 'list-session', key: 'ticked' } as const, NO_TICKS, { shape: 'ticked-1' })
const sortAtom = atom({ plugin: 'list-session', key: 'sortBy' } as const, 'time' as SortBy, { shape: 'sortBy-1' })
/**
 * The session the focus ring is on, by id. The marker is drawn from this value,
 * and it lives in the state because a pane stays up through a reload, which
 * starts the module's variables over.
 */
const ringAtom = atom({ plugin: 'list-session', key: 'ring' } as const, '', { shape: 'ring-1' })

let loading: Promise<void> | null = null
/** Why the last listing failed, so the pane says it and does not start another by itself. */
let failed = ''
/** The arrow steps taken one at a time, in the order pressed, so a fast repeat never works from a stale place. */
let stepping: Promise<unknown> = Promise.resolve()

const sameRows = (a: readonly Session[], b: readonly Session[]): boolean =>
  a.length === b.length && a.every((s, i) => s.id === b[i]!.id)

const failure = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const report = ($: EngineInterface, err: unknown) => {
  failed = failure(err)
  $.ui.invalidate('ui.render')
  $.ui.toast(`读取会话列表失败：${failed}`)
}

/** Puts the engine's ring on a session's row. */
async function seat($: EngineInterface, id: string): Promise<void> {
  if (id) await $.ui.focus({ requestId: PANE, key: rowKey(generation, id) })
}

/**
 * Draws the rows in another order, or without some of them, and puts the ring
 * back on `id`. The engine's ring stays with a row's place when the rows are
 * drawn again, which after a sort is another session's row; so each reorder
 * keys the rows anew and, once the state is written, asks for the ring by the
 * new key, which only the drawing that follows brings: `$.ui.focus` waits for
 * it, and lands on the row where it is now, in view.
 *
 * `draw` is the one write that moves the rows, and nothing else is written
 * before the ring is asked for: a drawing in between would carry the new keys
 * in the old order, and the ring would land on the session's old place.
 */
async function reseed($: EngineInterface, id: string, draw: () => Promise<unknown>): Promise<void> {
  generation += 1
  await draw()
  try {
    await seat($, id)
  } catch {
    // A ring that cannot be put back (the pane lost the keyboard, or is gone)
    // stays where it is: the next arrow key sets it from the marker again.
  }
}

/** `sessions` in the order the pane draws them, with the one running here marked live. */
async function ordered($: EngineInterface, sessions: readonly Session[]): Promise<Session[]> {
  const sortBy = await read($, sortAtom)
  const current = await $.session.id()
  return sortSessions(
    sessions.map(s => (s.id === current ? { ...s, live: true } : s)),
    sortBy,
  )
}

/** The sessions listed, in the order the pane draws them. */
async function drawn($: EngineInterface): Promise<Session[]> {
  return ordered($, (await read($, listAtom)).sessions)
}

/**
 * The fast listing first, so the pane has its rows at once; the full one then
 * fills in what walks every transcript (the rounds and the opening prompt).
 * One load at a time: a second ask waits for the one under way.
 */
function load($: EngineInterface): Promise<void> {
  if (loading) return loading
  const run = (async () => {
    const before = (await read($, listAtom)).sessions
    const quick = await runListing($, 'fast')
    await update($, listAtom, (): SessionList => ({
      sessions: quick.map(s => {
        const known = before.find(p => p.id === s.id)
        return known ? { ...s, rounds: known.rounds, title: known.title } : s
      }),
      full: false,
    }))
    const all = await runListing($, 'full')
    const full = (): SessionList => ({ sessions: all, full: true })
    // The sessions never talked in go to the end once their transcripts have
    // been read: the rows move under the ring, which goes with its session.
    if (sameRows(await drawn($), await ordered($, all))) await update($, listAtom, full)
    else await reseed($, await read($, ringAtom), () => update($, listAtom, full))
  })()
  loading = run
  const clear = () => {
    if (loading === run) loading = null
  }
  run.then(clear, clear)
  return run
}

async function toggle($: EngineInterface, s: Session): Promise<void> {
  if (s.live) {
    $.ui.toast('这个会话正在运行，不能删除')
    return
  }
  await update($, tickedAtom, ids => (ids.includes(s.id) ? ids.filter(id => id !== s.id) : [...ids, s.id]))
}

async function tickAll($: EngineInterface): Promise<void> {
  const sessions = await drawn($)
  const ticked = new Set(await read($, tickedAtom))
  const deletable = sessions.filter(s => !s.live).map(s => s.id)
  const every = deletable.length > 0 && deletable.every(id => ticked.has(id))
  await update($, tickedAtom, () => (every ? [] : deletable))
}

/** Moves the ticked sessions to the Trash, then drops them from the table. */
async function deleteTicked($: EngineInterface): Promise<void> {
  const list = await read($, listAtom)
  const live = new Set(list.sessions.filter(s => s.live).map(s => s.id))
  const ids = (await read($, tickedAtom)).filter(id => !live.has(id))
  if (ids.length === 0) {
    $.ui.toast('先勾选要删除的会话')
    return
  }
  const result = await trashSessions($, ids)
  if (result.error) {
    $.ui.toast(`删除没有完成：${result.error}`)
    return
  }
  const order = await drawn($)
  const was = await read($, ringAtom)
  const gone = new Set(ids)
  const left = list.sessions.filter(s => !gone.has(s.id))
  // The ring stays on its session; on one of the deleted it goes to the row that took its place.
  const onto = left.some(s => s.id === was) ? was : seatAfter(order.map(s => s.id), left.map(s => s.id), was)
  await reseed($, onto, () => update($, listAtom, (): SessionList => ({ sessions: left, full: list.full })))
  await update($, ringAtom, () => onto)
  await update($, tickedAtom, () => [])
  // A toast is one line about 40 cells wide and cut past that, so the folder
  // they were gathered into is not named here; the README says where it is.
  $.ui.toast(
    result.where === 'system'
      ? `已把 ${ids.length} 个会话移到废纸篓，可以找回`
      : `${ids.length} 个会话已移到 .session-trash，可找回`,
  )
}

/** `s`: by time or by size. The ring stays on its session, wherever that sorts. */
async function resort($: EngineInterface): Promise<void> {
  await reseed($, await read($, ringAtom), () => update($, sortAtom, by => (by === 'size' ? 'time' : 'size')))
}

/** `/list-session plain`: the table as text, for copying and for a surface that draws no pane. */
async function plainTable($: EngineInterface): Promise<string> {
  const sessions = await runListing($, 'full')
  if (sessions.length === 0) return '没有找到任何会话。'
  return renderTable(sessions, await read($, sortAtom), await $.session.id())
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'list-session',
      description:
        '会话表（面板）：↑↓ 移动、回车勾选、x 删除勾选的、s 按大小排序；加 plain 输出纯文本表格（名称、占用大小、目录、开场话题）',
      argumentHint: 'plain',
    })

    return next(e)
  })

  on('command.run', { command: 'list-session' }, async ($, e) => {
    if (e.args.trim() === 'plain') {
      try {
        return { text: await plainTable($) }
      } catch (err) {
        return { text: `读取会话列表失败：${failure(err)}` }
      }
    }

    await update($, tickedAtom, () => [])
    await update($, ringAtom, () => '')
    failed = ''
    await update($, listAtom, (): SessionList => EMPTY_LIST)
    const opened = await $.ui.open({
      id: PANE,
      title: '会话',
      focus: true,
      closeOnEscape: true,
      rows: 24,
      columns: 70,
    })
    if (!opened.isPlaced) {
      // Nowhere to draw it: close the pane it kept open and print the table instead.
      await $.ui.close({ id: PANE })
      try {
        return { text: await plainTable($) }
      } catch (err) {
        return { text: `读取会话列表失败：${failure(err)}` }
      }
    }
    void load($).catch((err: unknown) => report($, err))
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, listAtom)
    const ticked = new Set(await read($, tickedAtom))
    const sortBy = await read($, sortAtom)
    const ringId = await read($, ringAtom)

    if (list.sessions.length === 0 && !loading && !failed) {
      // A pane that stayed up through a reload starts with nothing in it.
      void load($).catch((err: unknown) => report($, err))
    }

    const sessions = await drawn($)
    const width = Math.max(24, (e.props.bodyColumns ?? e.viewport?.columns ?? 80) - 1)
    // Two rules and the footer's two lines only where they leave room for rows.
    const roomy = (e.props.scroll?.bodyRows ?? 40) >= 14
    const cols = paneColumns(width, sessions, list.full)
    const tickedRows = sessions.filter(s => ticked.has(s.id))
    // Rows are drawn only for a session, so the first row stands in for none found.
    const focused = sessions[ringAt(sessions, ringId)] ?? sessions[0]!
    const reading =
      list.full || sessions.length === 0 ? '' : failed ? ' · 轮次和开场话题没有读出来' : ' · 正在读取轮次和开场话题…'
    const heading =
      sessions.length > 0
        ? `会话 ${sessions.length} 个 · 共 ${formatSize(sessions.reduce((sum, s) => sum + s.kb, 0))}${
            sortBy === 'size' ? ' · 按占用大小' : ''
          }`
        : failed
          ? `读取会话列表失败：${failed}`
          : loading
            ? '正在读取会话…'
            : '没有找到任何会话。'
    const rule = '─'.repeat(width)

    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text weight="semibold">{heading}</Text>
          {reading && <Text dimColor>{reading}</Text>}
        </Text>

        {sessions.length > 0 ? (
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Button key="delete" plain hotkey="x" onPress={async () => deleteTicked($)}>
              删除勾选的{ticked.size > 0 ? ` ${ticked.size} 个` : ''}
            </Button>
            <Button key="tick-all" plain hotkey="a" onPress={async () => tickAll($)}>
              全选
            </Button>
            <Button key="clear" plain hotkey="c" onPress={async () => update($, tickedAtom, () => [])}>
              清空
            </Button>
            <Button key="sort" plain hotkey="s" onPress={async () => resort($)}>
              {sortBy === 'size' ? '按时间' : '按大小'}
            </Button>
          </Box>
        ) : null}

        {sessions.length > 0 ? <Text dimColor wrap="truncate-end">{paneHeader(cols)}</Text> : null}
        {sessions.length > 0 && roomy ? <Text dimColor>{rule}</Text> : null}

        {sessions.map((s, i) => {
          const isOn = ticked.has(s.id)
          const cells = paneRow(s, cols, { ticked: isOn, ring: s.id === focused.id, full: list.full })
          return (
            <Button key={rowKey(generation, s.id)} plain {...(i === 0 ? { autoFocus: true as const } : {})} onPress={async () => toggle($, s)}>
              <Text dimColor>{cells[0]}</Text>
              <Text color={isOn ? 'success' : undefined} weight={isOn ? 'semibold' : 'regular'}>
                {cells[1]}
              </Text>
              <Text dimColor={!s.name && !isOn} weight={isOn ? 'semibold' : 'regular'}>{cells[2]}</Text>
              <Text dimColor>{cells[3]}</Text>
              <Text dimColor>{cells[4]}</Text>
              <Text dimColor>{cells[5]}</Text>
              <Text dimColor>{cells[6]}</Text>
            </Button>
          )
        })}

        {sessions.length > 0 ? (
          <Box flexDirection="column" marginTop={roomy ? 0 : 1}>
            {roomy ? <Text dimColor>{rule}</Text> : null}
            <Text dimColor wrap="truncate-end">
              {tickedRows.length > 0
                ? `已勾选 ${tickedRows.length} 个 · 共 ${formatSize(tickedRows.reduce((sum, s) => sum + s.kb, 0))}   `
                : ''}
              ↑↓ 移动 · 回车或点击 勾选 · 滚轮 翻看 · [=] 运行中 · Esc 关闭
            </Text>
            <Text dimColor wrap="truncate-end">
              {fit(`${focused.cwd}${focused.title ? ` · ${focused.title}` : ''}`, width)}
            </Text>
          </Box>
        ) : null}
      </Box>
    )
  })

  /** Remembers the row the ring landed on, for the marker and the arrows. */
  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const id = rowId(e.element)
    if (id && id !== (await read($, ringAtom))) await update($, ringAtom, () => id)
    return next(e)
  })

  /**
   * The person's arrow keys move the ring a row at a time and the engine keeps
   * that row in view, instead of scrolling the window under a ring that stays
   * put. The wheel, the page keys and every other scroll are left to the engine.
   */
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (e.origin?.kind !== 'person' || e.pointer || Math.abs(e.by) !== 1) return next(e)
    const step = stepping.then(async () => {
      const sessions = await drawn($)
      if (sessions.length === 0) return next(e)
      const { from, to } = stepped(sessions, await read($, ringAtom), e.by)
      if (from === to) {
        // The ring is on the last row the arrow points to: show that row, wherever the window was left.
        await $.ui.scroll({ in: PANE, to: { key: rowKey(generation, from) }, block: 'nearest' })
        return {}
      }
      const moved = await $.ui.focus({ requestId: PANE, key: rowKey(generation, to) })
      return moved.deny ? next(e) : {}
    })
    stepping = step.catch(() => undefined)
    return step
  })
}
