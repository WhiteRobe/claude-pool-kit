# list-session：列出会话，并可删除当前项目的会话

`/resume` 的选择器里删不了会话，也看不到跨项目总览（它是内置界面，插件改不了），这个插件补上这两块：

- `/list-session`：把所有项目的会话按最近对话时间从新到旧排成一张表。
- `/rm-session`：列出当前项目的会话，按序号、id 前缀或标题关键词把一个移到废纸篓。

## /list-session

```text
 #  最近对话     轮次  会话ID    目录                          开场话题
--  -----------  ----  --------  ----------------------------  ------------------------------
 1  12-18 01:10     2  b7b89326  ~                             看一下claude现在有多少个会话  (当前会话)
 2  12-18 00:11   140  dc85322e  ~                             openlark
...
```

- 序号：按最近对话时间从新到旧；没有对话的空会话排在最后。
- 最近对话：该会话最后一条 user / assistant 消息的时间（本地时区，`月-日 时:分`）；没有消息显示 `-`。
- 轮次：你真正发过的提问数，不算 `/model`、`/clear` 这类命令、工具结果、meta 和子代理记录。
- 会话 ID：取前 8 位。
- 目录：会话的工作目录，家目录缩写为 `~`；记录里没有 `cwd` 时按项目目录名还原。
- 开场话题：第一条真实提问，单行、过长截断。

## /rm-session

- `/rm-session`：按从新到旧列出当前项目的会话，每行是序号、标题、时间、大小、id 前 8 位，当前会话会标出来。
- `/rm-session 3`：删除列表里的第 3 个。序号以最近一次列表为准，删过一个之后要先重新列表。
- `/rm-session 网关`：按标题关键词删除。
- `/rm-session f872e561`：按 id 前缀删除，至少 4 位。

### 防误删

- 关键词匹配到多个会话时一个都不删，只列出候选，要换序号或 id 前缀。
- 不删当前正在用的会话。
- 删除是移到废纸篓，不是直接抹掉：macOS 是 `~/.Trash`，Linux 是 `$XDG_DATA_HOME/Trash/files`（没设就是 `~/.local/share/Trash/files`）。会话的同名文件夹（子代理记录、工具输出）一起移走。
- 恢复：把文件移回 `~/.claude/projects/<项目目录>/`，去掉名字末尾的时间戳（`-20261212121438`）。

## 怎么工作

- 会话记录在 `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<目录编码>/<会话id>.jsonl`。目录编码是把项目目录里的非字母数字一律换成 `-`，比如 `/Users/me/a.b` 是 `-Users-me-a-b`。
- `/rm-session` 的标题取记录里最后一条 `customTitle`，没有就取 `aiTitle`，再没有取 `lastPrompt`。标题里带英文双引号时只会显示到引号前，不影响删除。
- `/list-session` 用 awk 扫每个会话文件，按 `type`、`isMeta`、`isSidechain`、`message.role`、`content` 的形态区分真实提问和工具结果；表格按终端显示宽度（中文算 2 格）对齐。
- 只用 `/bin/sh` 和 macOS、Linux 自带的工具（`awk`、`stat`）。macOS 的 `stat` 是 BSD 版（`-f`），Linux 是 GNU 版（`-c`），两套都试了。

## 安装

随 `claude-pool-kit` 的 `install.sh` 一起装到 `~/.claude/mods/list-session`，不需要单独 `claude plugin install`：

```bash
./install.sh --non-interactive --link   # 软链安装，之后 git pull 即生效
```

手动安装的话，把本目录复制到 `~/.claude/mods/list-session`，在 `settings.json` 的 `enabledPlugins` 里加 `"list-session@list-session": true`，`extraKnownMarketplaces` 里登记：

```json
{
  "list-session": {
    "source": { "source": "directory", "path": "~/.claude/mods/list-session" }
  }
}
```

## 改动之后

```bash
claude plugin validate ~/.claude/mods/list-session
claude plugin test ~/.claude/mods/list-session
```

然后在 Claude Code 里 `/reload-plugins`，或者新开一个会话。`.claude-plugin/types/` 是引擎生成的类型文件，已被本目录的 `.gitignore` 挡掉，不提交。
