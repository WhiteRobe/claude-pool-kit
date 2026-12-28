# claude-pool-kit

面向 **自定义模型网关 / 多模型聚合池** 的 Claude Code 增强插件套件与一键部署方案，包含五个解耦插件：

1. **`statusline-pool`**（动态多模型状态栏）
   - 自动从 `<ANTHROPIC_BASE_URL>/v1/models` 拉取各模型的真实上下文窗口与最大输出上限，按当前模型实时计算 `CTX` 占比并标注真实窗口（如 `1.0M`、`800k`、`224k`）。
   - **按当前模型自动切换对应实现**：
     - 切到智谱 GLM 模型（若配置了 `ZAI_AUTH_TOKENS`）：实时显示智谱 Coding Plan 5H / 7D 额度进度条（支持多 key 聚合）；未配 key 时自动优雅降级。
     - 切到 MiniMax 模型（若配置了 `MINIMAX_AUTH_TOKEN`）：实时显示 MiniMax Coding Plan 5H / 7D 额度进度条；未配 key 时自动优雅降级。
     - 切到其他聚合池模型：显示最大输出上限 `OUT <maxOut>`，不发起多余额度请求。
   - 按模型独立统计实时生成速度（`TPS` 与中位 `TTFT`）。
2. **`model-search`**（`/model` 模糊搜索面板）
   - 拦截 `/model` 命令：
     - 输入 `/model`：打开聚焦的交互式模糊搜索面板，实时拉取网关 `/v1/models`（以网关目录为准，本地配置仅补充同名模型信息。拉取失败时优先使用本次会话上次成功的目录，其次使用本地配置），支持多词 AND 与子序列模糊匹配（如 `62a`、`m4`、`glm 54`、`neon`），`↑↓/Tab` 移动选中行、`Enter` 切到选中项、`Esc` 关闭。
     - 输入 `/model <关键词>`：**唯一命中时直接一步切换不弹窗**；命中多项时自动预填关键词打开面板；输入精确模型 ID 或 `default` 直接透传原生命令。
3. **`list-session`**（会话列表）
   - `/list-session`：把所有项目的会话按最近对话时间从新到旧排成表，列出名称、占用大小、最近对话时间、轮次和会话 ID。可以勾选多个会话按 `x` 移到废纸篓（能找回，运行中的删不了），按 `s` 切换按大小或时间排序。`/list-session plain` 只输出纯文本表格。
4. **`command-kind`**（`/` 菜单标注技能和命令）
   - 在 `/` 菜单和 `/help` 里给每个条目的描述前加 `[技能]` 或 `[命令]`：来自 `skills/` 的（含内置技能）标「技能」，`commands/*.md`、插件注册的命令和内置命令标「命令」，不用再猜哪个是哪个。
5. **`cache-keeper`**（空闲时延长提示词缓存）
   - 主对话空闲时，赶在缓存到期前重放一次请求，让缓存重新计时，不写进对话。Claude 的 1 小时缓存每 54 分钟续一次，最多 8 次；GLM 默认不续，可以在插件选项里打开；其他模型不续。

前两个插件通过 `--settings ~/.claude/settings.pool.json` **仅对 `cla` 生效**，在 `~/.claude/settings.json` 中默认关闭，完全不干扰原版 `claude`；`list-session`、`command-kind` 和 `cache-keeper` 不依赖网关，默认也在 `cla` 下启用。平时用原版 `claude` 跑 Claude 模型的，建议在 `~/.claude/settings.json` 里把 `cache-keeper@cache-keeper` 改成 `true`，它对 Claude 最有用。

---

## 方式一：A2A 一键部署（推荐，交给你的 AI Agent 自动完成）

直接把本仓库地址发给你的 Claude Code / OpenCode / Codex，附上一句：

> 帮我 clone 这个仓库并按里面的 `AGENTS.md` 部署 `cla`，我的网关地址是 `https://...`，API Key 是 `...`。

仓库自带的 [`AGENTS.md`](./AGENTS.md) 已写明完整部署与校验流程，Agent 会自动完成插件安装、同步 `/v1/models`、写入 `settings.pool.json`、配置 `cla` 命令别名并跑完 `claude plugin validate` 与 `test`。

---

## 方式二：脚本一键安装

```bash
git clone <repo-url> claude-pool-kit
cd claude-pool-kit

# 交互式安装（会自动询问网关地址、Key 及是否同步 /v1/models）
./install.sh

# 或非交互一行完成（推荐通过环境变量传 Key，避免留在 shell 历史里）
POOL_BASE_URL="https://your-gateway.example.com" \
POOL_AUTH_TOKEN="sk-your-gateway-key" \
./install.sh --non-interactive --sync-models
```

常用参数：
- `--sync-models`：自动请求 `<base-url>/v1/models` 并把所有模型和窗口描述写入 `~/.claude/settings.pool.json` 的 `modelPicker.options`
- `--model <id>` / `--fast-model <id>`：指定默认主模型与 Haiku 槽位模型
- `--zai-tokens <k1,k2>` / `--minimax-token <k>`：可选，开启智谱 / MiniMax 模型的实时 5H/7D 额度展示
- `--alias <name>`：自定义启动命令别名（默认 `cla`）
- `--no-skip-permissions`：不在别名里加 `--dangerously-skip-permissions`
- `--link`：软链安装（后续在仓库目录 `git pull` 即可同步更新插件）

安装完成后重载 shell 即可启动：

```bash
source ~/.zshrc   # bash 用户为 source ~/.bashrc
cla
```

---

## 方式三：手动配置与 `cla` 启动命令

1. 将需要的插件目录（`plugins/statusline-pool`、`plugins/model-search`、`plugins/list-session`、`plugins/command-kind`、`plugins/cache-keeper`）复制到 `~/.claude/mods/`。
2. 在 `~/.claude/settings.json` 中登记本地目录市场（并保持默认关闭，不影响原版 `claude`）：
   ```json
   {
     "enabledPlugins": {
       "statusline-pool@statusline-pool": false,
       "model-search@model-search": false
     },
     "extraKnownMarketplaces": {
       "statusline-pool": {
         "source": { "source": "directory", "path": "~/.claude/mods/statusline-pool" }
       },
       "model-search": {
         "source": { "source": "directory", "path": "~/.claude/mods/model-search" }
       }
     }
   }
   ```
3. 复制 `templates/settings.pool.example.json` 到 `~/.claude/settings.pool.json`，填入你自己的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`model` 和 `modelPicker.options`（以及按需设置 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 消除未知模型警告）。
4. 在 `~/.zshrc`（或 `~/.bashrc`）里添加启动别名：
   ```bash
   alias cla='claude --dangerously-skip-permissions --settings ~/.claude/settings.pool.json'
   ```
   （如果不想跳过权限确认，去掉 `--dangerously-skip-permissions` 即可。）

---

## 常用环境变量（配在 `settings.pool.json` 的 `env` 中）

| 变量 | 必填 | 作用 |
| --- | --- | --- |
| `ANTHROPIC_BASE_URL` | 是 | 你的网关地址（用于发请求与拉取 `/v1/models`） |
| `ANTHROPIC_AUTH_TOKEN` | 是 | 网关 API Key |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | 建议 | 声明默认最大上下文（如 `1000000`），可消除未知模型警告 |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 建议 | 自动压缩阈值（如 `512000`） |
| `STATUSLINE_POOL_HOSTS` | 否 | 限制 `statusline-pool` 仅在指定主机名下激活（逗号分隔）；不填则对所有非 `api.anthropic.com` 网关生效 |
| `CLAUDE_POOL_SETTINGS_PATH` | 否 | 自定义 `model-search` 读取的离线兜底配置文件路径（默认 `~/.claude/settings.pool.json`） |
| `ZAI_AUTH_TOKENS` | 否 | 智谱 Coding Plan key（支持逗号分隔多把 key），切到 GLM 模型时展示 5H/7D 额度 |
| `MINIMAX_AUTH_TOKEN` | 否 | MiniMax Coding Plan key，切到 MiniMax 模型时展示 5H/7D 额度 |

---

## 后续同步模型清单

如果网关新增或下线了模型：
- `model-search` 和 `statusline-pool` 运行时会自动请求 `/v1/models`，无需改插件代码；
- 如需同步刷新 `settings.pool.json` 里的 `modelPicker.options`，重新执行一次 `./install.sh --non-interactive --sync-models` 即可（会保留你已有的 Key 和环境变量）。

## License

MIT
