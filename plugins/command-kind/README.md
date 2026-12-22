# command-kind：在 `/` 菜单里分清技能和命令

Claude Code 的 `/` 菜单里，技能（`SKILL.md`）和命令（`commands/*.md`）都只显示 `/名字` 加描述，看不出哪个是哪个。这个插件用 `command.describe` hook 给每个条目的描述前面加 `[技能]` 或 `[命令]`，`/` 菜单和 `/help` 都生效。

- **技能**：来自 `~/.claude/skills/`、`~/.agents/skills/`、项目 `.claude/skills/`、插件 `skills/`，以及内置技能（如 `/code-review`、`/simplify`）。
- **命令**：`~/.claude/commands/*.md`、项目 `.claude/commands/*.md`、插件 `commands/*.md`、插件用 `$.command.register` 注册的命令（如 `/list-session`）和内置命令（如 `/memory`）。

## 怎么工作

- `session.start` hook：扫描 `~/.claude/skills/`、`~/.agents/skills/`、项目 `.claude/skills/`、`~/.claude/mods/*/skills/` 里有 `SKILL.md` 的目录得到技能名单；再扫描项目、用户和插件的 `commands/*.md` 得到命令名单。同时用 `$.session.usage({ breakdown: 'summary' })` 补上内置、插件等不在盘上的技能，并把这些 markdown 命令从技能名单里去掉。最后 `$.ui.invalidate('command.describe')` 让菜单重新取描述。
- `command.describe` hook：改写每个命令的 `description`，在名字判定为技能时加 `[技能] `，否则加 `[命令] `。

## 安装

随 `claude-pool-kit` 的 `install.sh` 一起装到 `~/.claude/mods/command-kind`，不需要单独操作：

```bash
./install.sh --non-interactive --link   # 软链安装，之后 git pull 即生效
```

手动安装的话，把本目录复制到 `~/.claude/mods/command-kind`，在 `settings.json` 的 `enabledPlugins` 里加 `"command-kind@command-kind": true`，`extraKnownMarketplaces` 里登记：

```json
{
  "command-kind": {
    "source": { "source": "directory", "path": "~/.claude/mods/command-kind" }
  }
}
```

## 目录结构

- `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`：插件与本地目录市场清单
- `hooks/register.tsx`：`session.start` 扫描名单和 `command.describe` 加标签的实现
- `test/command-kind.test.ts`：hook 行为测试

## 改动之后

```bash
claude plugin validate ~/.claude/mods/command-kind
claude plugin test ~/.claude/mods/command-kind
```

然后在 Claude Code 里 `/reload-plugins`，或者新开一个会话。`.claude-plugin/types/` 是引擎生成的类型文件，已被本目录的 `.gitignore` 挡掉，不提交。
