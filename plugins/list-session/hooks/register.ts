import type { EngineInterface, Register } from 'claude-code'

type Session = { id: string; mtime: number; size: number; title: string }
type ListedSession = { id: string; last: string; rounds: number; cwd: string; title: string; mtime: number; project: string }

// Claude Code names a project's folder under projects/ after its directory,
// every character that is not a letter or a digit becoming a dash.
const encode = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-')

// One row per transcript of a project ($1 = its folder under projects/, which
// may not exist yet): id, mtime, size, title (custom > ai > last prompt).
// macOS has BSD stat (-f), Linux GNU stat (-c).
const LIST = `
[ -d "$1" ] || exit 0
cd "$1" || exit 3
if stat -f %m . >/dev/null 2>&1; then
  m() { stat -L -f %m "$1"; }
  s() { stat -L -f %z "$1"; }
else
  m() { stat -L -c %Y "$1"; }
  s() { stat -L -c %s "$1"; }
fi
for f in *.jsonl; do
  [ -f "$f" ] || continue
  t=$(LC_ALL=C grep -a -o '"customTitle":"[^"]*"' "$f" | tail -1 | cut -d'"' -f4)
  [ -n "$t" ] || t=$(LC_ALL=C grep -a -o '"aiTitle":"[^"]*"' "$f" | tail -1 | cut -d'"' -f4)
  [ -n "$t" ] || t=$(LC_ALL=C grep -a -o '"lastPrompt":"[^"]*"' "$f" | tail -1 | cut -d'"' -f4)
  printf '%s\\t%s\\t%s\\t%s\\n' "\${f%.jsonl}" "$(m "$f")" "$(s "$f")" "$t"
done
`

// Move the transcript and its sibling folder (subagents, tool results) to the
// Trash: ~/.Trash on macOS, the freedesktop one elsewhere ($1 = the project's
// folder, $2 = the session id).
const TRASH = `
cd "$1" 2>/dev/null || { echo "进不去 $1" >&2; exit 1; }
[ -e "$2.jsonl" ] || { echo "没有 $2.jsonl" >&2; exit 1; }
case "$(uname -s)" in
  Darwin) trash="$HOME/.Trash" ;;
  *) trash="\${XDG_DATA_HOME:-$HOME/.local/share}/Trash/files" ;;
esac
mkdir -p "$trash" || exit 1
dst="$trash/$2-$(date +%Y%m%d%H%M%S)"
fail=0
mv "$2.jsonl" "$dst.jsonl" || fail=1
[ -d "$2" ] && { mv "$2" "$dst" || fail=1; }
exit $fail
`

// Scan every top-level transcript under projects/*/*.jsonl and print one TSV
// row: id, last message time (ISO, empty if none), rounds (real user prompts),
// cwd (with $HOME shortened to ~), opening prompt, file mtime, project folder.
// A "round" is a user line whose message content is plain text and not a
// slash command, meta line, sidechain line or tool result.
const AWK_ALL = String.raw`
function jstr(line, key,    i, n, c, out) {
  i = index(line, key)
  if (i == 0) return ""
  i += length(key)
  n = length(line)
  out = ""
  while (i <= n) {
    c = substr(line, i, 1)
    if (c == "\\") {
      i++
      c = substr(line, i, 1)
      if (c == "n" || c == "r" || c == "t") out = out " "
      else if (c == "u") { out = out "?"; i += 4 }
      else out = out c
    } else if (c == "\"") break
    else out = out c
    i++
  }
  return out
}
BEGIN { rounds=0; cwd=""; title="" }
{
  line = $0
  head = substr(line, 1, 600)
  if (index(head, "\"type\":\"user\"") == 0) next
  if (index(head, "\"role\":\"user\"") == 0) next
  if (index(head, "\"type\":\"tool_result\"") > 0) next
  if (index(line, "\"isMeta\":true") > 0 || index(line, "\"isSidechain\":true") > 0) next
  if (cwd == "") {
    c = jstr(line, "\"cwd\":\"")
    if (c != "") cwd = c
  }
  txt = ""
  if (index(head, "\"content\":\"") > 0) {
    txt = jstr(line, "\"message\":{\"role\":\"user\",\"content\":\"")
  } else if (index(head, "\"content\":[{") > 0) {
    txt = jstr(line, "\"text\":\"")
  }
  if (txt != "") {
    if (txt ~ /^[ \t]*(<command-name>|<command-message>|<local-command|<system-reminder)/) next
    gsub(/^[ \t]+|[ \t]+$/, "", txt)
    if (txt == "") next
    rounds++
    if (title == "") title = txt
  }
}
END {
  if (rounds == 0) last = ""
  if (length(title) > 400) title = substr(title, 1, 400)
  if (cwd == "") {
    cwd = "/" proj
    gsub(/-/, "/", cwd)
    gsub(/\/+/, "/", cwd)
    sub(/\/$/, "", cwd)
  }
  if (home != "" && (cwd == home || index(cwd, home "/") == 1)) cwd = "~" substr(cwd, length(home) + 1)
  printf "%s\t%s\t%d\t%s\t%s\t%s\t%s\n", id, last, rounds, cwd, title, mtime, proj
}
`

const LIST_ALL = `
root="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
[ -d "$root" ] || exit 0
if stat -f %m . >/dev/null 2>&1; then
  m() { stat -L -f %m "$1"; }
else
  m() { stat -L -c %Y "$1"; }
fi
for f in "$root"/*/*.jsonl; do
  [ -f "$f" ] || continue
  base=\${f##*/}
  id=\${base%.jsonl}
  proj=\${f%/*}
  proj=\${proj##*/}
  last=$(tail -c 65536 "$f" | LC_ALL=C grep -a -o '"timestamp":"[^"]*"' | tail -1 | cut -d'"' -f4)
  LC_ALL=C grep -a -F -e '"message":{"role":"user","content":"' -e '"message":{"role":"user","content":[{"type":"text"' "$f" | awk -v id="$id" -v last="$last" -v mtime="$(m "$f")" -v proj="$proj" -v home="$HOME" '${AWK_ALL}' -
done
`

const projectDir = async ($: EngineInterface) => {
  const root = await $.session.root()
  const { stdout } = await $.process.run([
    '/bin/sh',
    '-c',
    'printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$1"',
    'sh',
    encode(root),
  ])

  return stdout
}

// The rows, and what the shell step said on stderr when it failed.
const listSessions = async ($: EngineInterface, dir: string) => {
  const { stdout, stderr, exitCode } = await $.process.run(['/bin/sh', '-c', LIST, 'sh', dir])
  const rows = stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [id = '', mtime = '0', size = '0', title = ''] = line.split('\t')
      return { id, mtime: Number(mtime), size: Number(size), title: title || '(无标题)' }
    })
    .sort((a, b) => b.mtime - a.mtime)

  return { rows, error: exitCode === 0 && !stderr.trim() ? '' : `exit ${exitCode}: ${stderr.trim()}` }
}

const listAllSessions = async ($: EngineInterface) => {
  const { stdout, stderr, exitCode } = await $.process.run(['/bin/sh', '-c', LIST_ALL])
  const rows: ListedSession[] = stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [id = '', last = '', rounds = '0', cwd = '', title = '', mtime = '0', project = ''] = line.split('\t')
      return {
        id,
        last,
        rounds: Number(rounds) || 0,
        cwd,
        title: (title || '').replace(/�+$/g, ''),
        mtime: Number(mtime) * 1000,
        project,
      }
    })

  return { rows, error: exitCode === 0 && !stderr.trim() ? '' : `exit ${exitCode}: ${stderr.trim()}` }
}

const ago = (sec: number) => {
  const d = Date.now() / 1000 - sec
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))} 分钟前`
  if (d < 86400) return `${Math.round(d / 3600)} 小时前`
  return `${Math.round(d / 86400)} 天前`
}

const kb = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${(n / 1024).toFixed(1)}KB`)

const describe = (list: Session[], current: string) =>
  list
    .map(
      (s, i) =>
        `${String(i + 1).padStart(3)}. ${s.title}  ·  ${ago(s.mtime)} · ${kb(s.size)} · ${s.id.slice(0, 8)}${s.id === current ? '  (当前会话)' : ''}`,
    )
    .join('\n')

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

const dwidth = (s: string) => {
  let w = 0
  for (const ch of s) w += charWidth(ch.codePointAt(0)!)
  return w
}

const fit = (s: string, max: number) => {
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

const padR = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - dwidth(s)))
const padL = (s: string, w: number) => ' '.repeat(Math.max(0, w - dwidth(s))) + s

const decodeProject = (project: string) => `/${project.replace(/^-/, '').replace(/-/g, '/')}`

const fmtTime = (iso: string) => {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '-'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const renderTable = (rows: ListedSession[], current: string) => {
  const sorted = [...rows].sort((a, b) => {
    if (!a.last && !b.last) return b.mtime - a.mtime
    if (!a.last) return 1
    if (!b.last) return -1
    return b.last.localeCompare(a.last)
  })

  const table = sorted.map(s => ({
    id: s.id.slice(0, 8),
    time: fmtTime(s.last),
    rounds: String(s.rounds),
    dir: s.cwd || decodeProject(s.project),
    title: s.title || '(无标题)',
    current: s.id === current,
  }))

  const wIdx = Math.max(2, String(table.length).length)
  const wTime = 11
  const wRounds = Math.max(dwidth('轮次'), ...table.map(r => dwidth(r.rounds)))
  const wDir = Math.min(30, Math.max(dwidth('目录'), ...table.map(r => dwidth(r.dir))))
  const wTitle = Math.min(46, Math.max(dwidth('开场话题'), ...table.map(r => dwidth(r.title))))

  const header = [
    padL('#', wIdx),
    padR('最近对话', wTime),
    padL('轮次', wRounds),
    padR('会话ID', 8),
    padR('目录', wDir),
    '开场话题',
  ].join('  ')
  const rule = [wIdx, wTime, wRounds, 8, wDir, wTitle].map(w => '-'.repeat(w)).join('  ')

  const lines = table.map((r, i) =>
    [
      padL(String(i + 1), wIdx),
      padR(r.time, wTime),
      padL(r.rounds, wRounds),
      padR(r.id, 8),
      padR(fit(r.dir, wDir), wDir),
      fit(r.title, wTitle),
    ].join('  ') + (r.current ? '  (当前会话)' : ''),
  )

  return [`${header}\n${rule}\n${lines.join('\n')}`, `共 ${table.length} 个会话（新→旧）`].join('\n\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'list-session',
      description: '列出所有项目的会话（新→旧）：最近对话时间、轮次、会话 ID、目录、开场话题',
      argumentHint: '',
    })
    await $.command.register({
      name: 'rm-session',
      description: '删除当前项目的会话（移到废纸篓）：/rm-session [序号 | id 前缀 | 标题关键词]',
      argumentHint: '[序号 | id 前缀 | 关键词]',
    })

    return next(e)
  })

  on('command.run', { command: 'list-session' }, async ($) => {
    const current = await $.session.id()
    const { rows, error } = await listAllSessions($)

    if (error) return { text: `读取会话列表失败：${error}` }
    if (rows.length === 0) return { text: '没有找到任何会话。' }

    return { text: renderTable(rows, current) }
  })

  on('command.run', { command: 'rm-session' }, async ($, e) => {
    const dir = await projectDir($)
    const current = await $.session.id()
    const { rows: list, error } = await listSessions($, dir)
    const query = e.args.trim()

    if (error) return { text: `读取会话列表失败：${error}` }
    if (list.length === 0) return { text: `${dir} 下没有会话。` }
    if (!query) {
      return { text: `当前项目的会话（新→旧）：\n${describe(list, current)}\n\n用 /rm-session <序号|id前缀|关键词> 删除一个。` }
    }

    const index = /^\d+$/.test(query) ? Number(query) : 0
    const needle = query.toLowerCase()
    const matches =
      index > 0
        ? list.slice(index - 1, index)
        : list.filter(s => (needle.length >= 4 && s.id.startsWith(needle)) || s.title.toLowerCase().includes(needle))

    if (matches.length === 0) return { text: `没有匹配「${query}」的会话。` }
    if (matches.length > 1) {
      return { text: `「${query}」匹配到 ${matches.length} 个会话，请用序号或 id 前缀指定：\n${describe(matches, current)}` }
    }

    const [target] = matches as [Session]
    if (target.id === current) return { text: '不能删除当前正在使用的会话。' }

    const { exitCode, stderr } = await $.process.run(['/bin/sh', '-c', TRASH, 'sh', dir, target.id])
    if (exitCode !== 0) return { text: `删除失败：${stderr.trim()}` }

    return { text: `已把「${target.title}」(${target.id.slice(0, 8)}) 移到废纸篓。` }
  })
}
