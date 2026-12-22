import { mock, test } from 'claude-code/testing'
import { expect } from 'claude-code/testing'
import type { On } from 'claude-code'

const HOME = '/home/tester'
const START = { cwd: '/work', surface: null, isInteractive: false } as const

const listing: Record<string, ReturnType<typeof entries>> = {}

function entries(names: string[], kind: 'file' | 'dir' = 'dir') {
  return names.map(name => ({ name, kind, size: 0, mtimeMs: 0, isLink: false }))
}

listing[`${HOME}/.claude/mods`] = entries(['my-mod'])
listing[`${HOME}/.claude/skills`] = entries(['alpha-skill', '.hidden'])
listing['/work/.claude/skills'] = entries(['proj-skill'])
listing[`${HOME}/.claude/mods/my-mod/skills`] = entries(['mod-skill'])
listing[`${HOME}/.claude/mods/my-mod/commands`] = entries(['mod-cmd.md'], 'file')
listing['/work/.claude/commands'] = entries(['demo-cmd.md'], 'file')
listing[`${HOME}/.claude/commands`] = []

const hasSkillMd = new Set([
  `${HOME}/.claude/skills/alpha-skill/SKILL.md`,
  '/work/.claude/skills/proj-skill/SKILL.md',
  `${HOME}/.claude/mods/my-mod/skills/mod-skill/SKILL.md`,
])

function setup(on: On) {
  const invalidated: string[] = []
  mock.env(on, { HOME })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', (_$, e) => {
    const list = listing[e.path]
    return list ? { value: list } : { deny: 'ENOENT' }
  })
  on('fs.exists', (_$, e) => ({ value: hasSkillMd.has(e.path) }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: {
        window: 200_000,
        breakdown: {
          skills: {
            totalSkills: 6,
            includedSkills: 6,
            tokens: 0,
            skillFrontmatter: [
              { name: 'alpha-skill', source: 'userSettings', tokens: 1 },
              { name: 'proj-skill', source: 'projectSettings', tokens: 1 },
              { name: 'mod-skill', source: 'plugin', pluginName: 'my-mod', tokens: 1 },
              { name: 'demo-cmd', source: 'projectSettings', tokens: 1 },
              { name: 'builtin-skill', source: 'built-in', tokens: 1 },
              { name: 'other-plugin-skill', source: 'plugin', pluginName: 'other', tokens: 1 },
            ],
          },
        },
      },
      rateLimits: [],
    },
  }))
  on('ui.invalidate', (_$, e) => {
    invalidated.push(e.event)
    return { value: undefined }
  })
  on('command.describe', (_$, e) => ({
    description: e.description,
    argumentHint: e.argumentHint,
    isHidden: e.isHidden,
  }))
  return { invalidated }
}

const describe = (command: string, description = 'does something') =>
  ({
    command,
    description,
    isHidden: false,
    immediate: false,
    provider: { plugin: 'project', tier: 'user' },
  }) as const

test('tags skills and commands in the slash menu description', async ($, on) => {
  const { invalidated } = setup(on)
  await $.session.start(START)

  expect((await $.command.describe(describe('alpha-skill'))).description).toBe('[技能] does something')
  expect((await $.command.describe(describe('proj-skill'))).description).toBe('[技能] does something')
  expect((await $.command.describe(describe('mod-skill'))).description).toBe('[技能] does something')
  expect((await $.command.describe(describe('builtin-skill'))).description).toBe('[技能] does something')
  expect((await $.command.describe(describe('other-plugin-skill'))).description).toBe('[技能] does something')

  expect((await $.command.describe(describe('demo-cmd'))).description).toBe('[命令] does something')
  expect((await $.command.describe(describe('mod-cmd'))).description).toBe('[命令] does something')
  expect((await $.command.describe(describe('list-session'))).description).toBe('[命令] does something')
  expect(invalidated).toEqual(['command.describe'])
})

test('a markdown command listed as a skill is still tagged 命令', async ($, on) => {
  setup(on)
  await $.session.start(START)

  expect((await $.command.describe(describe('demo-cmd'))).description).toBe('[命令] does something')
})

test('leaves descriptions untouched before session.start', async ($, on) => {
  setup(on)

  expect((await $.command.describe(describe('alpha-skill'))).description).toBe('does something')
})
