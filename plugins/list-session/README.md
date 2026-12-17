# list-session：把所有项目的会话排成一张表

`/resume` 的选择器只列当前目录下的会话（它是内置界面，插件改不了），这个插件补上跨项目总览：`/list-session` 把所有项目的会话按最近对话时间从新到旧排成一张表。只读，不改也不删任何会话文件。

## 用法

`/list-session`：

```text
 #  最近对话     轮次  会话ID    目录                          开场话题
--  -----------  ----  --------  ----------------------------  ------------------------------
 1  12-18 01:10     2  b7b89326  ~                             看一下claude现在有多少个会话  (当前会话)
 2  12-18 00:11   140  dc85322e  ~                             ls
 3  12-17 21:44    26  09ae18a9  ~/orz/workspaces/discovery_ho…  https://bytedance.larkoffice.com/…
...
```

- 序号：按最近对话时间从新到旧；没有对话的空会话排在最后。
- 最近对话：记录里最后一个时间戳（本地时区，`月-日 时:分`）；没有对话显示 `-`。
- 轮次：你真正发过的提问数，不算 `/model`、`/clear` 这类命令、工具结果、meta 和子代理记录。
- 会话 ID：取前 8 位。
- 目录：会话的工作目录，家目录缩写为 `~`，最长 30 格；记录里找不到 `cwd` 时按项目目录名还原（会把目录名里的 `.` 等也还原成 `/`，只是兜底）。`$HOME` 是软链时（sd2 的 `/home/daihong.95`）记录里写的是真实路径，两种写法都认。
- 开场话题：第一条真实提问，压成一行，最长 46 格。
- 表格按终端显示宽度对齐，中文算 2 格。

要删会话的话，从表里拿到会话 ID，把 `~/.claude/projects/<项目目录>/<会话id>.jsonl`（连同同名文件夹）移走即可。

## 怎么工作

- 会话记录在 `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<目录编码>/<会话id>.jsonl`，只看这一层的文件，子代理记录（`<会话id>/` 文件夹里）不算。目录编码是把项目目录里的非字母数字一律换成 `-`，比如 `/Users/me/a.b` 是 `-Users-me-a-b`。
- 每个文件分三步取数：
  1. `tail -c 65536` 取末尾 64KB 里最后一个 `timestamp`，当最近对话时间；同一个尾巴里取 `cwd`，给没有提问行的空会话用。
  2. `grep -F` 只挑出真实提问所在的行（`"message":{"role":"user","content":"…"`，或 `content:[{"type":"text"…`）。
  3. `awk` 去掉 `/model` 这类命令、meta、sidechain 后计数，取第一条当开场话题。
- 先用 `grep` 挑行是必须的：工具结果动辄几 MB 一行，让 awk 逐行读完整文件，1.5GB 的记录要 20 多秒，超过钩子 30 秒的上限。
- 只用 `/bin/sh` 和 macOS、Linux 自带的工具（`grep`、`awk`、`stat`、`tail`）。macOS 的 `stat` 是 BSD 版（`-f`），Linux 是 GNU 版（`-c`），两套都试了。

## 安装

随 `claude-pool-kit` 的 `install.sh` 一起装到 `~/.claude/mods/list-session`，不需要单独操作：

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
