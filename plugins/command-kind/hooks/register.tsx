import type { Register } from 'claude-code'

export const register: Register = on => {
  let skillNames = new Set<string>()
  let commandFiles = new Set<string>()
  let loaded = false

  on('session.start', async ($, e, next) => {
    const home = (await $.env.get('HOME')) ?? ''
    const cwd = await $.session.cwd()
    const skillDirs = [
      `${home}/.claude/skills`,
      `${home}/.agents/skills`,
      `${cwd}/.claude/skills`,
    ]
    const commandDirs = [`${cwd}/.claude/commands`, `${home}/.claude/commands`]

    // Plugin markdown commands and skills live under each mod folder.
    try {
      const mods = await $.fs.list(`${home}/.claude/mods`)
      for (const entry of mods) {
        if (entry.kind === 'dir' || entry.isLink) {
          skillDirs.push(`${home}/.claude/mods/${entry.name}/skills`)
          commandDirs.push(`${home}/.claude/mods/${entry.name}/commands`)
        }
      }
    } catch {
      // no mods folder
    }

    for (const dir of skillDirs) {
      try {
        for (const entry of await $.fs.list(dir)) {
          if (entry.name.startsWith('.')) continue
          if (await $.fs.exists(`${dir}/${entry.name}/SKILL.md`)) {
            skillNames.add(entry.name)
          }
        }
      } catch {
        // directory missing or unreadable, skip
      }
    }

    for (const dir of commandDirs) {
      try {
        for (const entry of await $.fs.list(dir)) {
          if (entry.kind === 'file' && entry.name.endsWith('.md')) {
            commandFiles.add(entry.name.slice(0, -3))
          }
        }
      } catch {
        // directory missing, skip
      }
    }

    // Skills the session sees that aren't on disk (built-in, plugin, MCP).
    try {
      const usage = await $.session.usage({ breakdown: 'summary' })
      const listed = usage.context.breakdown?.skills?.skillFrontmatter ?? []
      for (const skill of listed) {
        if (skill.source !== 'userSettings' && skill.source !== 'projectSettings') {
          skillNames.add(skill.name)
        }
      }
    } catch {
      // listing unavailable; disk scan still works
    }

    // Markdown commands are listed as skills too; count them as commands.
    for (const name of commandFiles) skillNames.delete(name)

    loaded = true
    $.ui.invalidate('command.describe')
    return next(e)
  })

  on('command.describe', async ($, e, next) => {
    const base = await next(e)
    if (!loaded) return base
    const tag = skillNames.has(e.command) ? '技能' : '命令'
    return { ...base, description: `[${tag}] ${base.description}` }
  })
}
