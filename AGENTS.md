# AGENTS.md — A2A Deployment Guide for AI Coding Agents

When a user hands you this repository and asks you to deploy / install `cla` (or these Claude Code plugins), follow this exact checklist.

## Goal

Deploy `statusline-pool`, `model-search`, `list-session`, `command-kind` and `cache-keeper` for the user's own Anthropic-compatible model gateway, configure `~/.claude/settings.pool.json` + shell alias `cla`, keep default `claude` untouched, and verify the installation.

## Step 1: Collect user-specific parameters (ask once if missing)

Do **not** invent credentials or gateway URLs. Check whether the user already provided:
1. `ANTHROPIC_BASE_URL` (required) — their gateway base URL, e.g. `https://gateway.example.com`
2. `ANTHROPIC_AUTH_TOKEN` (required) — their gateway API key
3. Preferred default model ID (optional — if omitted and `--sync-models` succeeds, the installer picks the first model from `/v1/models` or asks them)
4. Optional quota keys (only if they want 5H/7D plan quota bars when switching to GLM or MiniMax models):
   - `ZAI_AUTH_TOKENS` (BigModel Coding Plan key(s), comma-separated)
   - `MINIMAX_AUTH_TOKEN` (MiniMax Coding Plan key)
5. Whether the `cla` alias should include `--dangerously-skip-permissions` (default: yes; pass `--no-skip-permissions` if they prefer standard permission prompts)

If the user has not yet given `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, you can still run `./install.sh --non-interactive` first to install the plugins and template, then guide them to edit `~/.claude/settings.pool.json` (or re-run with flags once provided).

## Step 2: Run the idempotent installer

Pass secrets via environment variables when possible so they stay out of shell history:

```bash
POOL_BASE_URL="<user-base-url>" \
POOL_AUTH_TOKEN="<user-token>" \
POOL_DEFAULT_MODEL="<optional-default-model>" \
POOL_FAST_MODEL="<optional-fast-model>" \
POOL_ZAI_TOKENS="<optional-zai-keys>" \
POOL_MINIMAX_TOKEN="<optional-minimax-key>" \
./install.sh --non-interactive --sync-models
```

Useful flags:
- `--alias <name>`: customize the shell alias (default: `cla`)
- `--settings <path>`: customize the pool settings file path (default: `~/.claude/settings.pool.json`)
- `--link`: symlink `plugins/*` into `~/.claude/mods/` instead of copying (good if the user keeps the repo cloned and updates via `git pull`)
- `--no-skip-permissions`: create `alias cla='claude --settings ~/.claude/settings.pool.json'` without `--dangerously-skip-permissions`
- `--no-shell`: skip editing `~/.zshrc` / `~/.bashrc`

## Step 3: Verify before reporting done

Run all of the following checks:

1. **Plugin validation & unit tests**:
   ```bash
   claude plugin validate ~/.claude/mods/statusline-pool
   claude plugin test ~/.claude/mods/statusline-pool
   claude plugin validate ~/.claude/mods/model-search
   claude plugin test ~/.claude/mods/model-search
   claude plugin validate ~/.claude/mods/list-session
   claude plugin test ~/.claude/mods/list-session
   claude plugin validate ~/.claude/mods/command-kind
   claude plugin test ~/.claude/mods/command-kind
   claude plugin validate ~/.claude/mods/cache-keeper
   claude plugin test ~/.claude/mods/cache-keeper
   ```
2. **Settings sanity check**:
   - Confirm `~/.claude/settings.json` has `statusline-pool`, `model-search`, `list-session`, `command-kind` and `cache-keeper` under `extraKnownMarketplaces`, and all set to `false` under `enabledPlugins` (so default `claude` is unaffected).
   - Confirm `~/.claude/settings.pool.json` is valid JSON, mode `600`, has all five plugins set to `true`, has `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set (prevents the `Model "..." isn't recognized` warning), and contains the user's models under `modelPicker.options`.
   - Confirm the user's shell rc (`~/.zshrc` or `~/.bashrc`) has the `cla` alias pointing to `--settings ~/.claude/settings.pool.json`.
3. **Never print or commit raw API keys** in logs, summaries, or git commits.

## Step 4: Report concisely

Tell the user:
- Where plugins and `settings.pool.json` were installed
- How many models were synced from `/v1/models` (or that placeholders need to be filled in)
- How to reload their shell (`source ~/.zshrc`) and launch (`cla`), plus `/model` fuzzy search usage (`/model` or `/model <keyword>`).
