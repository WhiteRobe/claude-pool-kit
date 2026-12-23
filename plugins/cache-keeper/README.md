# cache-keeper：空闲时延长提示词缓存

主对话空闲时，赶在提示词缓存到期前用 `$.model.fork` 重放最后一次请求，读一遍缓存让它重新计时。重放不写进对话，回复读完就丢弃。

## 默认行为

| 模型 | 行为 |
| --- | --- |
| Claude，1 小时缓存 | 第 54、108、162 分钟各续一次，按官方的计时规则，缓存最多保留到约 3 小时 42 分钟 |
| GLM | 默认不续，把选项 `glmTimes` 改成 1 以上打开 |
| 5 分钟缓存的 Claude，以及其他模型 | 不续 |

Claude 要有 1 小时缓存，需要在 `env` 里设置 `"ENABLE_PROMPT_CACHING_1H": "1"`（本仓库的模板已经带上）。会话要一直开着；电脑休眠到缓存过期之后，不会再补续。

GLM 默认不续，是因为 GLM-5.4 编程套餐里读缓存的积分系数是输入的 24%（1.1 比 4.6），一段空闲续超过 3 次就一定亏。它的缓存时长取决于上游：实测有的约 6 分钟就过期，有的 90 分钟后还在，打开之前先测一下自己的上游。

## 不续期的情况

- 上下文不到 50,000 token。
- 醒来时缓存已经过期。
- 换了模型、换了会话，或者对话已经压缩。
- 连续两次未命中，主对话再次命中后恢复。GLM 未命中一次，这段空闲就停。

Claude 续期期间会把 `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` 调到够不着，免得 Claude Code 自带的空闲压缩在第 54 分钟左右抢先执行；停下后还原。

## 选项

在 `/plugin` 里打开 cache-keeper 修改，或写进 settings 的 `pluginConfigs["cache-keeper@cache-keeper"].options`：

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `minTokens` | 50000 | 上下文少于这么多 token 时不续 |
| `claudeIdleMinutes` | 54 | Claude 的续期间隔 |
| `claudeTimes` | 3 | Claude 每段空闲最多续几次，0 表示不续 |
| `glmIdleMinutes` | 5 | GLM 的续期间隔 |
| `glmTtlMinutes` | 6 | GLM 的缓存时长，超过就当作已经过期 |
| `glmTimes` | 0 | GLM 每段空闲最多续几次，0 表示不续 |

## 排查

续期后状态栏显示「缓存已续 1/3 次，保留到 21:42」。用 `claude --debug-file <路径>` 启动，日志里搜 `cache-keeper:`，能看到每次续期读取、写入和未缓存的 token 数，以及停止的原因。

## 安装

随 `claude-pool-kit` 的 `install.sh` 一起装到 `~/.claude/mods/cache-keeper`，在 `cla` 下启用：

```bash
./install.sh --non-interactive --link   # 软链安装，之后 git pull 即生效
```

手动安装的话，把本目录复制到 `~/.claude/mods/cache-keeper`，在 `settings.json` 的 `enabledPlugins` 里加 `"cache-keeper@cache-keeper": true`，`extraKnownMarketplaces` 里登记：

```json
{
  "cache-keeper": {
    "source": { "source": "directory", "path": "~/.claude/mods/cache-keeper" }
  }
}
```

## 改动之后

```bash
claude plugin validate ~/.claude/mods/cache-keeper
claude plugin test ~/.claude/mods/cache-keeper
```

然后在 Claude Code 里 `/reload-plugins`，或者新开一个会话。
