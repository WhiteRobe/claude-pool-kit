import type { EngineInterface } from 'claude-code'

import type { Session } from '../types'

// Count a transcript's real prompts and pick its opening one. In the full
// listing it reads the lines the shell step picked with grep -F ($0 = a user
// line, or one naming the session): a "round" is a user line whose message
// content is text and not a slash command, a meta line, a sidechain line or a
// tool result. Prints one TSV row: id, last message time (ISO, empty if no
// round), rounds, cwd (with $HOME shortened to ~, by either its spelling or
// the real path it resolves to), name, opening prompt, file mtime, project
// folder, KB on disk, live, last prompt.
//
// The name is the one the person gave the session, else the title Claude made
// for it, else empty. A given name is read from the session folder's
// custom-title.json (passed in as LS_TITLE_FILE) and, when that file is gone,
// from the transcript's own custom-title lines; the title Claude made is on
// its ai-title lines. Of each, the last line is the current one. The engine
// writes these again as the session goes on, so both listings find them in the
// tail; the full one greps for them only when the tail has none.
//
// The fast listing hands this program no lines at all, so it only runs BEGIN
// and END: rounds 0, no opening prompt, and the last message time, cwd, title
// and last prompt from the transcript's tail the shell step read.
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
# The value of key on the last line of type kind in the tail. Quoted inside
# another line these quotes are escaped, so they only match a line of its own.
function lastof(kind, key,    n, part) {
  n = split(ENVIRON["LS_TAIL"], part, "\"type\":\"" kind "\",")
  if (n < 2) return ""
  sub(/\n.*/, "", part[n])
  return jstr(part[n], key)
}
BEGIN { rounds=0; cwd=""; title=""; given=""; made="" }
{
  line = $0
  head = substr(line, 1, 600)
  if (index(head, "{\"type\":\"custom-title\"") == 1) { given = jstr(line, "\"customTitle\":\""); next }
  if (index(head, "{\"type\":\"ai-title\"") == 1) { made = jstr(line, "\"aiTitle\":\""); next }
  if (index(head, "\"type\":\"user\"") == 0) next
  if (index(head, "\"role\":\"user\"") == 0) next
  if (index(head, "\"type\":\"tool_result\"") > 0) next
  if (index(line, "\"isMeta\":true") > 0 || index(line, "\"isSidechain\":true") > 0 || index(line, "\"isCompactSummary\":true") > 0) next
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
    if (txt ~ /^[ \t]*(<command-name>|<command-message>|<local-command|<system-reminder|<task-notification)/) next
    gsub(/^[ \t]+|[ \t]+$/, "", txt)
    if (txt == "") next
    rounds++
    if (title == "") title = txt
  }
}
END {
  # The tail in LS_TAIL holds the last message time and the folder it was
  # written in: the text after the last of each key, up to its closing quote.
  tail = ENVIRON["LS_TAIL"]
  last = ""
  n = split(tail, part, "\"timestamp\":\"")
  if (n > 1) { last = part[n]; sub(/".*/, "", last) }
  cwd0 = ""
  n = split(tail, part, "\"cwd\":\"")
  if (n > 1) { cwd0 = part[n]; sub(/".*/, "", cwd0) }
  if (rounds == 0 && fast == 0) last = ""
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
  name = jstr(ENVIRON["LS_TITLE_FILE"], "\"customTitle\":\"")
  if (name == "") name = lastof("custom-title", "\"customTitle\":\"")
  if (name == "") name = given
  if (name == "") name = lastof("ai-title", "\"aiTitle\":\"")
  if (name == "") name = made
  recent = lastof("last-prompt", "\"lastPrompt\":\"")
  if (length(recent) > 400) recent = substr(recent, 1, 400)
  gsub(/\t/, " ", recent)
  printf "%s\t%s\t%d\t%s\t%s\t%s\t%s\t%s\t%d\t%d\t%s\n", id, last, rounds, cwd, name, title, mtime, proj, kb, live, recent
}
`

// Every top-level transcript, projects/*/*.jsonl, the largest first.
export const FILES = `
ls -LS "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"/*/*.jsonl 2>/dev/null
exit 0
`

// Read-only: for each of the transcripts it is given, take the
// newest timestamp from its last 64KB, measure what it takes on disk, and see
// whether a live process has it open. The full listing then also greps out the
// prompt lines and the ones that name the session, and lets awk count the
// prompts; the fast listing skips that, which is what takes 36 seconds on
// 1.7GB of transcripts in one process, past the 30s a hook has. So the work is
// split: called as `<mode> <transcript>...`, it reads the files it is given, and
// several run side by side. The files are dealt out from one list (`FILES`): a
// step sorting them by size itself could see a transcript that is being written
// at another place than the next step does, and both or neither would read it.
// grepping first matters too: awk alone reads every tool result, slower still.
// macOS has BSD stat (`-f`), Linux GNU stat (`-c`); both are tried. $HOME may
// be a symlink (/home/me -> /data/home/me) while transcripts record the
// real path, so awk gets both spellings to shorten.
export const LIST = `
home_root="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
full=0
[ "$1" = full ] && full=1
shift
if stat -f %m . >/dev/null 2>&1; then
  m() { stat -L -f %m "$1"; }
else
  m() { stat -L -c %Y "$1"; }
fi
rhome=$(cd "$HOME" 2>/dev/null && pwd -P)
# What the live processes have open, read once: the registry's entry for each
# pid that is still running.
registry=
for reg in "$home_root/sessions"/*.json; do
  [ -f "$reg" ] || continue
  pid=\${reg##*/}; pid=\${pid%.json}
  kill -0 "$pid" 2>/dev/null && registry="$registry $(cat "$reg")"
done
for f in "$@"; do
  [ -f "$f" ] || continue
  base=\${f##*/}
  id=\${base%.jsonl}
  proj=\${f%/*}
  proj=\${proj##*/}
  # Each step here is a process started, and a session costs a few dozen of
  # them: so the size is one du, the registry is not read again, and the tail
  # goes to the awk that prints the row, which reads the time and the folder
  # off it (the shell's own string cuts are slow on 64KB).
  tail=$(tail -c 65536 "$f")
  title_file=$(cat "\${f%.jsonl}/custom-title.json" 2>/dev/null)
  # What the session takes on disk: its transcript and every folder the engine keeps beside it for it.
  short=\${id%-*-*-*-*}
  set --
  for extra in "$f" "\${f%.jsonl}" "$home_root/file-history/$id" "$home_root/session-env/$id" "$home_root/jobs/$short"; do
    [ -e "$extra" ] && set -- "$@" "$extra"
  done
  kb=$(du -sk "$@" 2>/dev/null | awk '{ s += $1 } END { print s + 0 }')
  # A live process has it open when the registry names its id.
  live=0
  case "$registry" in *"$id"*) live=1 ;; esac
  if [ "$full" = 1 ]; then
    # grep tries every pattern on each line it cannot match, so each one added
    # costs another pass over the file. The lines that name a session are only
    # worth picking out when neither its folder nor the tail has a name to give.
    set -- -e '"message":{"role":"user","content":"' -e '"message":{"role":"user","content":[{"type":"text"'
    named=$title_file
    case "$tail" in *'"type":"custom-title",'* | *'"type":"ai-title",'*) named=1 ;; esac
    [ -n "$named" ] || set -- "$@" -e '"type":"custom-title"' -e '"type":"ai-title"'
    LC_ALL=C grep -a -F "$@" "$f"
  fi | LS_TAIL="$tail" LS_TITLE_FILE="$title_file" LC_ALL=C awk -v id="$id" -v mtime="$(m "$f")" -v proj="$proj" -v home="$HOME" -v rhome="$rhome" -v kb="\${kb:-0}" -v live="$live" -v fast="\$((1 - full))" '${AWK_ALL}' -
done
`

// Moves what belongs to each session into one folder, keeping the layout it
// had under the config folder, then hands that folder to the system's Trash
// when there is one; without one it stays where it is, under .session-trash.
// The ids come as arguments. Prints the folder's name, how many things moved,
// and "system" or "kept" for where the folder ended up.
export const TRASH = `
root="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
[ -d "$root" ] || exit 1
name=list-session-$(date +%Y%m%d-%H%M%S)
stage="$root/.session-trash/$name"
mkdir -p "$stage" || exit 1
moved=0
for id in "$@"; do
  short=\${id%-*-*-*-*}
  for p in "$root"/projects/*/"$id.jsonl" "$root"/projects/*/"$id" "$root/file-history/$id" "$root/session-env/$id" "$root/jobs/$short" "$root/daemon/gateway-routed/$short"; do
    [ -e "$p" ] || continue
    rel=\${p#"$root"/}
    mkdir -p "$stage/\$(dirname "$rel")"
    mv "$p" "$stage/$rel" || { echo "could not move $rel" >&2; exit 1; }
    moved=\$((moved + 1))
  done
done
where=kept
if command -v trash >/dev/null 2>&1; then trash "$stage" && where=system
elif command -v trash-put >/dev/null 2>&1; then trash-put "$stage" && where=system
elif command -v gio >/dev/null 2>&1; then gio trash "$stage" && where=system
fi
echo "$name"
echo "$moved"
echo "$where"
`

const parseSession = (line: string): Session => {
  const [id = '', last = '', rounds = '0', cwd = '', name = '', title = '', , , kb = '0', live = '0', recent = ''] =
    line.split('\t')
  return {
    id,
    last,
    rounds: Number(rounds) || 0,
    cwd,
    name: name.replace(/\s+/g, ' ').trim(),
    title: title.replace(/�+$/g, ''),
    recent: recent.replace(/�+$/g, '').replace(/\s+/g, ' ').trim(),
    kb: Number(kb) || 0,
    live: live === '1',
  }
}

/** How many shell steps share the listing, each on its own part of the transcripts. */
export const SHARDS = 6

/** `files`, largest first, dealt out in turn into at most `n` shares, none of them empty. */
export const dealt = (files: readonly string[], n: number): string[][] =>
  Array.from({ length: Math.min(n, files.length) }, (_, i) => files.filter((_f, k) => k % n === i))

/**
 * List every project's sessions. `fast` reads each transcript's tail and its
 * size only; `full` also counts its prompts and reads its opening one, which
 * walks all of it.
 */
export async function runListing($: EngineInterface, mode: 'fast' | 'full'): Promise<Session[]> {
  const files = (await $.process.run(['/bin/sh', '-c', FILES, 'list-session', 'files'])).stdout.split('\n').filter(Boolean)
  const parts = await Promise.all(
    dealt(files, SHARDS).map(async share => {
      const { stdout, stderr, exitCode } = await $.process.run(['/bin/sh', '-c', LIST, 'list-session', mode, ...share])
      if (exitCode !== 0 || stderr.trim()) throw new Error(`exit ${exitCode}: ${stderr.trim()}`)
      return stdout.split('\n').filter(Boolean).map(parseSession)
    }),
  )
  return parts.flat()
}

/** What came of moving sessions to the Trash. `error` is empty when it went through. */
export type TrashResult = {
  moved: number
  /** The folder they were gathered into. */
  name: string
  /** `system`: that folder is in the system's Trash. `kept`: it is still under the config folder. */
  where: 'system' | 'kept' | ''
  error: string
}

export async function trashSessions($: EngineInterface, ids: readonly string[]): Promise<TrashResult> {
  if (ids.length === 0) return { moved: 0, name: '', where: '', error: '' }
  const { stdout, stderr, exitCode } = await $.process.run(['/bin/sh', '-c', TRASH, 'list-session', ...ids])
  const [name = '', moved = '0', where = ''] = stdout.split('\n').filter(Boolean)
  return {
    moved: Number(moved) || 0,
    name,
    where: where === 'system' ? 'system' : where === 'kept' ? 'kept' : '',
    error: exitCode === 0 ? '' : `exit ${exitCode}: ${stderr.trim()}`,
  }
}
