/**
 * Plugin self-update via the git repo that ships this plugin.
 *
 * The plugin is normally installed from a git working tree (Mac/sd: the stow
 * repo through `~/.claude`; sd2: `mods` is a directory symlink into stow;
 * `install.sh --link`: the pool-kit checkout). This module checks the upstream
 * and fast-forwards the branch — never a merge commit, never a reset. A copied
 * (non-git) install is reported as `unsupported` instead of touching anything.
 *
 * Git invocation is injected (`$.process.run` in the pane, a fake in tests) so
 * the parsing and policy are fully unit tested.
 */

export type ProcResult = { exitCode: number; stdout: string; stderr: string }
export type ProcRunner = (argv: readonly string[], init?: { cwd?: string; timeoutMs?: number }) => Promise<ProcResult>

export type UpdateOutcome =
  | { state: 'unsupported'; detail: string }
  | { state: 'check-failed'; detail: string }
  | { state: 'current'; branch: string; head: string }
  | { state: 'behind'; branch: string; behind: number; commits: string[] }
  | { state: 'updated'; branch: string; behind: number; commits: string[] }
  | { state: 'update-failed'; branch: string; detail: string }

/** Parse `git rev-list --left-right --count HEAD...origin/<branch>` -> counts. */
export function parseLeftRightCount(output: string): { ahead: number; behind: number } {
  const m = output.trim().match(/(\d+)\s+(\d+)/)
  if (!m) return { ahead: 0, behind: 0 }
  // Left side = commits on HEAD not in upstream (ahead); right = behind.
  return { ahead: Number(m[1]), behind: Number(m[2]) }
}

/** Extract the short subject lines from `git log --oneline`. */
export function parseOneline(output: string, limit = 5): string[] {
  return output
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, limit)
}

function tail(text: string, n = 300): string {
  const t = text.trim()
  return t.length > n ? `…${t.slice(-n)}` : t
}

async function git(run: ProcRunner, root: string, argv: readonly string[], timeoutMs = 30_000) {
  try {
    return await run(['git', ...argv], { cwd: root, timeoutMs })
  } catch (err) {
    return { exitCode: 127, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Check for upstream commits. Does not modify the tree beyond the fetch.
 * `remote` defaults to `origin`; the branch is read from HEAD.
 */
export async function checkPluginUpdate(run: ProcRunner, root: string): Promise<UpdateOutcome> {
  if (!root) return { state: 'unsupported', detail: '找不到插件目录' }

  const top = await git(run, root, ['rev-parse', '--show-toplevel'])
  if (top.exitCode !== 0) {
    return {
      state: 'unsupported',
      detail: '当前插件目录不是 git 仓库（可能是复制安装），请用 git pull 或重新安装',
    }
  }

  const branchRes = await git(run, root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const branch = branchRes.stdout.trim()
  if (branchRes.exitCode !== 0 || !branch || branch === 'HEAD') {
    return { state: 'check-failed', detail: '当前处于 detached HEAD，无法按分支更新' }
  }

  const fetch = await git(run, root, ['fetch', 'origin', branch], 60_000)
  if (fetch.exitCode !== 0) {
    return { state: 'check-failed', detail: `git fetch 失败：${tail(fetch.stderr || fetch.stdout)}` }
  }

  const count = await git(run, root, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`])
  if (count.exitCode !== 0) {
    return { state: 'check-failed', detail: `无法比较版本：${tail(count.stderr)}` }
  }
  const { behind } = parseLeftRightCount(count.stdout)

  const headRes = await git(run, root, ['rev-parse', '--short', 'HEAD'])
  const head = headRes.stdout.trim()

  if (behind <= 0) {
    return { state: 'current', branch, head }
  }

  const log = await git(run, root, ['log', '--oneline', `HEAD..origin/${branch}`])
  const commits = parseOneline(log.stdout)
  return { state: 'behind', branch, behind, commits }
}

/**
 * Fast-forward the branch to its upstream. Only a ff is allowed, so local
 * commits / divergent history are never overwritten. A dirty tree that blocks
 * the merge is reported with git's message.
 */
export async function applyPluginUpdate(
  run: ProcRunner,
  root: string,
  branch: string,
): Promise<UpdateOutcome> {
  const merge = await git(run, root, ['merge', '--ff-only', `origin/${branch}`], 60_000)
  if (merge.exitCode !== 0) {
    return {
      state: 'update-failed',
      branch,
      detail: tail(merge.stderr || merge.stdout) || '快进合并被拒绝',
    }
  }
  const log = await git(run, root, ['log', '--oneline', `HEAD@{1}..HEAD`])
  const commits = parseOneline(log.stdout, 8)
  const count = await git(run, root, ['rev-list', '--count', `HEAD@{1}..HEAD`])
  const moved = Number(count.stdout.trim()) || commits.length
  return { state: 'updated', branch, behind: moved, commits }
}

/** Human-readable line for a check outcome (used in toast / footer). */
export function describeOutcome(o: UpdateOutcome): string {
  switch (o.state) {
    case 'current':
      return `插件已是最新（${o.branch} @ ${o.head}）`
    case 'behind':
      return `发现 ${o.behind} 个新提交（${o.branch}）`
    case 'updated':
      return `已更新 ${o.behind} 个提交，/reload-plugins 或重开会话后生效`
    case 'unsupported':
      return o.detail
    case 'check-failed':
      return o.detail
    case 'update-failed':
      return `更新被挡住：${o.detail}`
  }
}
