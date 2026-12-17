import type { EngineInterface, Register } from 'claude-code'

type ListedSession = { id: string; last: string; rounds: number; cwd: string; title: string; mtime: number; project: string }

// Count a transcript's real prompts and pick its opening one. Reads the lines
// the shell step picked with grep -F ($0 = a user line): a "round" is a user
// line whose message content is text and not a slash command, a meta line, a
// sidechain line or a tool result. Prints one TSV row: id, last message time
// (ISO, empty if no round), rounds, cwd (with $HOME shortened to ~, by either
// its spelling or the real path it resolves to), opening prompt, file mtime,
// project folder.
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
  if (cwd == "") cwd = cwd0
  if (cwd == "") {
    cwd = "/" proj
    gsub(/-/, "/", cwd)
    gsub(/\/+/, "/", cwd)
    sub(/\/$/, "", cwd)
  }
  if (home != "" && (cwd == home || index(cwd, home "/") == 1)) cwd = "~" substr(cwd, length(home) + 1)
  else if (rhome != "" && (cwd == rhome || index(cwd, rhome "/") == 1)) cwd = "~" substr(cwd, length(rhome) + 1)
  printf "%s\t%s\t%d\t%s\t%s\t%s\t%s\n", id, last, rounds, cwd, title, mtime, proj
}
`

// Read-only: for every top-level transcript under projects/*/*.jsonl, take the
// newest timestamp from its last 64KB, grep out the prompt lines, and let awk
// count them. grepping first matters: awk alone reads every tool result, which
// took over the hook's 30s limit on 1.5GB of transcripts.
// macOS has BSD stat (-f), Linux GNU stat (-c).
// $HOME may be a symlink (sd2: /home/me -> /data00/home/me) while transcripts
// record the real path, so awk gets both spellings to shorten.
// A session with no prompt line has no cwd among the grepped lines; the tail
// still holds one on its system lines, so that is passed along (cwd0).
const LIST_ALL = `
root="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
[ -d "$root" ] || exit 0
if stat -f %m . >/dev/null 2>&1; then
  m() { stat -L -f %m "$1"; }
else
  m() { stat -L -c %Y "$1"; }
fi
rhome=$(cd "$HOME" 2>/dev/null && pwd -P)
for f in "$root"/*/*.jsonl; do
  [ -f "$f" ] || continue
  base=\${f##*/}
  id=\${base%.jsonl}
  proj=\${f%/*}
  proj=\${proj##*/}
  tail=$(tail -c 65536 "$f")
  last=$(printf '%s\\n' "$tail" | LC_ALL=C grep -a -o '"timestamp":"[^"]*"' | tail -1 | cut -d'"' -f4)
  cwd0=$(printf '%s\\n' "$tail" | LC_ALL=C grep -a -o '"cwd":"[^"]*"' | tail -1 | cut -d'"' -f4)
  LC_ALL=C grep -a -F -e '"message":{"role":"user","content":"' -e '"message":{"role":"user","content":[{"type":"text"' "$f" | awk -v id="$id" -v last="$last" -v cwd0="$cwd0" -v mtime="$(m "$f")" -v proj="$proj" -v home="$HOME" -v rhome="$rhome" '${AWK_ALL}' -
done
`

// The rows, and what the shell step said on stderr when it failed.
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

// A transcript with no prompt line has no cwd to read; rebuild a path from the
// encoded folder name (dashes were every non-alphanumeric character).
const decodeProject = (project: string) =>
  `/${project.replace(/^-/, '').replace(/-/g, '/')}`.replace(/\/+/g, '/').replace(/\/$/, '')

const fmtTime = (iso: string) => {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '-'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const renderTable = (rows: ListedSession[], current: string) => {
  // Newest talk first; sessions with no conversation go last, newest file first.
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

    return next(e)
  })

  on('command.run', { command: 'list-session' }, async ($) => {
    const current = await $.session.id()
    const { rows, error } = await listAllSessions($)

    if (error) return { text: `读取会话列表失败：${error}` }
    if (rows.length === 0) return { text: '没有找到任何会话。' }

    return { text: renderTable(rows, current) }
  })
}
