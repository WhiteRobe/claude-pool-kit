#!/usr/bin/env bash
set -euo pipefail

# claude-pool-kit installer (idempotent, supports both interactive and A2A non-interactive runs)

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_DIR="${CLAUDE_DIR:-$HOME/.claude}"
MODS_DIR="$CLAUDE_DIR/mods"
USER_SETTINGS="$CLAUDE_DIR/settings.json"
POOL_SETTINGS="$CLAUDE_DIR/settings.pool.json"

ALIAS_NAME="cla"
SKIP_PERMS=1
MODIFY_SHELL=1
USE_LINK=0
SYNC_MODELS=0
NON_INTERACTIVE=0

BASE_URL="${POOL_BASE_URL:-}"
AUTH_TOKEN="${POOL_AUTH_TOKEN:-}"
DEFAULT_MODEL="${POOL_DEFAULT_MODEL:-}"
FAST_MODEL="${POOL_FAST_MODEL:-}"
MAX_CONTEXT="${POOL_MAX_CONTEXT:-1000000}"
AUTO_COMPACT="${POOL_AUTO_COMPACT:-512000}"
ZAI_TOKENS="${POOL_ZAI_TOKENS:-}"
MINIMAX_TOKEN="${POOL_MINIMAX_TOKEN:-}"

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Install statusline-pool, model-search, list-session, command-kind & cache-keeper plugins, configure
settings.pool.json, register local marketplaces in ~/.claude/settings.json (disabled for
default claude), and install the `cla` shell alias.

Options:
  --base-url <url>        Gateway base URL (or env POOL_BASE_URL)
  --token <token>         Gateway API key (or env POOL_AUTH_TOKEN)
  --model <id>            Default model ID for cla (or env POOL_DEFAULT_MODEL)
  --fast-model <id>       Haiku / fast model ID (or env POOL_FAST_MODEL)
  --max-context <tokens>  CLAUDE_CODE_MAX_CONTEXT_TOKENS (default: 1000000)
  --auto-compact <tokens> CLAUDE_CODE_AUTO_COMPACT_WINDOW (default: 512000)
  --zai-tokens <tokens>   Optional zai quota keys, comma-separated (or env POOL_ZAI_TOKENS)
  --minimax-token <token> Optional MiniMax quota key (or env POOL_MINIMAX_TOKEN)
  --settings <path>       Pool settings path (default: ~/.claude/settings.pool.json)
  --alias <name>          Shell alias name (default: cla)
  --sync-models           Fetch <base-url>/v1/models and populate modelPicker.options
  --link                  Symlink plugins into ~/.claude/mods/ instead of copying
  --no-skip-permissions   Omit --dangerously-skip-permissions in the generated alias
  --no-shell              Do not edit ~/.zshrc or ~/.bashrc
  --non-interactive       Never prompt on stdin (for A2A / CI deployment)
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url) BASE_URL="$2"; shift 2 ;;
    --token) AUTH_TOKEN="$2"; shift 2 ;;
    --model) DEFAULT_MODEL="$2"; shift 2 ;;
    --fast-model) FAST_MODEL="$2"; shift 2 ;;
    --max-context) MAX_CONTEXT="$2"; shift 2 ;;
    --auto-compact) AUTO_COMPACT="$2"; shift 2 ;;
    --zai-tokens) ZAI_TOKENS="$2"; shift 2 ;;
    --minimax-token) MINIMAX_TOKEN="$2"; shift 2 ;;
    --settings) POOL_SETTINGS="$2"; shift 2 ;;
    --alias) ALIAS_NAME="$2"; shift 2 ;;
    --sync-models) SYNC_MODELS=1; shift ;;
    --link) USE_LINK=1; shift ;;
    --no-skip-permissions) SKIP_PERMS=0; shift ;;
    --no-shell) MODIFY_SHELL=0; shift ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 is required for safe JSON merging." >&2
  exit 1
fi

mkdir -p "$CLAUDE_DIR" "$MODS_DIR" "$(dirname "$POOL_SETTINGS")"

install_plugin() {
  local name="$1"
  local src="$REPO_DIR/plugins/$name"
  local dst="$MODS_DIR/$name"

  if [[ ! -d "$src" ]]; then
    echo "Error: plugin source missing: $src" >&2
    exit 1
  fi

  if [[ "$USE_LINK" -eq 1 ]]; then
    if [[ -e "$dst" && ! -L "$dst" ]]; then
      rm -rf "$dst"
    fi
    ln -sfn "$src" "$dst"
    echo "[ok] Linked plugin $name -> $dst"
  else
    rm -rf "$dst"
    mkdir -p "$dst"
    # Copy plugin files while excluding generated editor types or OS junk
    tar -C "$src" --exclude='.claude-plugin/types' --exclude='.DS_Store' --exclude='node_modules' -cf - . | tar -C "$dst" -xf -
    echo "[ok] Installed plugin $name -> $dst"
  fi
}

install_plugin "statusline-pool"
install_plugin "model-search"
install_plugin "list-session"
install_plugin "command-kind"
install_plugin "cache-keeper"

# Interactive prompts only when attached to a TTY and not --non-interactive
if [[ "$NON_INTERACTIVE" -eq 0 && -t 0 && ! -f "$POOL_SETTINGS" ]]; then
  if [[ -z "$BASE_URL" ]]; then
    read -r -p "Gateway ANTHROPIC_BASE_URL (leave empty to configure later): " BASE_URL || true
  fi
  if [[ -n "$BASE_URL" && -z "$AUTH_TOKEN" ]]; then
    read -r -s -p "Gateway ANTHROPIC_AUTH_TOKEN (hidden, optional): " AUTH_TOKEN || true
    echo ""
  fi
  if [[ -n "$BASE_URL" && -n "$AUTH_TOKEN" && "$SYNC_MODELS" -eq 0 ]]; then
    read -r -p "Fetch /v1/models now to populate modelPicker? [Y/n]: " ans || true
    if [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]]; then
      SYNC_MODELS=1
    fi
  fi
fi

# Safely merge user settings.json (follows symlink if settings.json is symlinked)
# and create/update settings.pool.json (preserving existing keys and secrets).
export INSTALL_USER_SETTINGS="$USER_SETTINGS"
export INSTALL_POOL_SETTINGS="$POOL_SETTINGS"
export INSTALL_TEMPLATE="$REPO_DIR/templates/settings.pool.example.json"
export INSTALL_BASE_URL="$BASE_URL"
export INSTALL_AUTH_TOKEN="$AUTH_TOKEN"
export INSTALL_DEFAULT_MODEL="$DEFAULT_MODEL"
export INSTALL_FAST_MODEL="$FAST_MODEL"
export INSTALL_MAX_CONTEXT="$MAX_CONTEXT"
export INSTALL_AUTO_COMPACT="$AUTO_COMPACT"
export INSTALL_ZAI_TOKENS="$ZAI_TOKENS"
export INSTALL_MINIMAX_TOKEN="$MINIMAX_TOKEN"
export INSTALL_SYNC_MODELS="$SYNC_MODELS"

python3 - <<'PY'
import json, os, urllib.request, urllib.error

def read_json(path):
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        text = f.read().strip()
        return json.loads(text) if text else {}

def write_json_preserving_symlink(path, data, mode=None):
    target = os.path.realpath(path) if os.path.islink(path) else path
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp = f"{target}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, target)

def fmt_k(n):
    if not isinstance(n, (int, float)) or n <= 0:
        return None
    k = round(n / 1000)
    if k >= 1000:
        val = n / 1_000_000
        return f"{val:.0f}M" if abs(val - round(val)) < 0.06 else f"{val:.1f}M"
    return f"{k}k" if n >= 1000 else str(int(n))

# 1) Update ~/.claude/settings.json: register marketplaces, keep plugins disabled for default claude
user_path = os.environ["INSTALL_USER_SETTINGS"]
user_cfg = read_json(user_path)

mkts = user_cfg.setdefault("extraKnownMarketplaces", {})
for name in ("statusline-pool", "model-search", "list-session", "command-kind", "cache-keeper"):
    mkts[name] = {
        "source": {
            "source": "directory",
            "path": f"~/.claude/mods/{name}",
        }
    }

enabled = user_cfg.setdefault("enabledPlugins", {})
for name in ("statusline-pool", "model-search", "list-session", "command-kind", "cache-keeper"):
    key = f"{name}@{name}"
    if key not in enabled:
        enabled[key] = False

write_json_preserving_symlink(user_path, user_cfg)
print(f"[ok] Registered marketplaces in {user_path} (disabled for default claude)")

# 2) Create or merge settings.pool.json
pool_path = os.environ["INSTALL_POOL_SETTINGS"]
template_cfg = read_json(os.environ["INSTALL_TEMPLATE"])
pool_cfg = read_json(pool_path) if os.path.exists(pool_path) else template_cfg

pool_enabled = pool_cfg.setdefault("enabledPlugins", {})
pool_enabled.setdefault("statusline@statusline", False)
pool_enabled.setdefault("statusline-zai@statusline-zai", False)
pool_enabled["statusline-pool@statusline-pool"] = True
pool_enabled["model-search@model-search"] = True
pool_enabled["list-session@list-session"] = True
pool_enabled["command-kind@command-kind"] = True
pool_enabled["cache-keeper@cache-keeper"] = True

env = pool_cfg.setdefault("env", {})
base_url = os.environ["INSTALL_BASE_URL"].strip()
auth_token = os.environ["INSTALL_AUTH_TOKEN"].strip()
default_model = os.environ["INSTALL_DEFAULT_MODEL"].strip()
fast_model = os.environ["INSTALL_FAST_MODEL"].strip()
max_ctx = os.environ["INSTALL_MAX_CONTEXT"].strip()
auto_compact = os.environ["INSTALL_AUTO_COMPACT"].strip()
zai_tokens = os.environ["INSTALL_ZAI_TOKENS"].strip()
minimax_token = os.environ["INSTALL_MINIMAX_TOKEN"].strip()

if base_url:
    env["ANTHROPIC_BASE_URL"] = base_url
if auth_token:
    env["ANTHROPIC_AUTH_TOKEN"] = auth_token
if max_ctx:
    env.setdefault("CLAUDE_CODE_MAX_CONTEXT_TOKENS", max_ctx)
if auto_compact:
    env.setdefault("CLAUDE_CODE_AUTO_COMPACT_WINDOW", auto_compact)
env.setdefault("CLAUDE_CODE_MAX_RETRIES", "3")
env.setdefault("API_TIMEOUT_MS", "3000000")
env.setdefault("DISABLE_TELEMETRY", "1")
env.setdefault("ENABLE_PROMPT_CACHING_1H", "1")
env.setdefault("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")

if zai_tokens:
    env["ZAI_AUTH_TOKENS"] = zai_tokens
if minimax_token:
    env["MINIMAX_AUTH_TOKEN"] = minimax_token

# Optional: fetch /v1/models to populate modelPicker.options
fetched_models = []
if os.environ["INSTALL_SYNC_MODELS"] == "1":
    effective_base = (env.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/")
    effective_token = (env.get("ANTHROPIC_AUTH_TOKEN") or "").strip()
    if effective_base and effective_token and "YOUR_" not in effective_token and "your-gateway" not in effective_base:
        models_url = f"{effective_base}/models" if effective_base.lower().endswith("/v1") else f"{effective_base}/v1/models"
        try:
            req = urllib.request.Request(
                models_url,
                headers={"Authorization": f"Bearer {effective_token}", "Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            items = payload.get("data") if isinstance(payload, dict) else payload
            if isinstance(items, list):
                for item in items:
                    if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                        continue
                    mid = item["id"].strip()
                    if not mid:
                        continue
                    ctx = item.get("context_window") or item.get("contextWindow") or item.get("context_length")
                    out = item.get("max_output_tokens") or item.get("maxOutputTokens") or item.get("max_tokens")
                    parts = []
                    if fmt_k(ctx):
                        parts.append(f"{fmt_k(ctx)} ctx")
                    if fmt_k(out):
                        parts.append(f"{fmt_k(out)} out")
                    entry = {"model": mid, "label": mid}
                    if parts:
                        entry["description"] = " · ".join(parts)
                    fetched_models.append(entry)
                fetched_models.sort(key=lambda x: x["model"])
                print(f"[ok] Synced {len(fetched_models)} models from {models_url}")
        except Exception as exc:
            print(f"[warn] Failed to fetch {models_url}: {exc}")

if fetched_models:
    pool_cfg["modelPicker"] = {
        "replaceBuiltInOptions": True,
        "options": fetched_models,
    }
    if not default_model and (not pool_cfg.get("model") or "YOUR_" in str(pool_cfg.get("model"))):
        default_model = fetched_models[0]["model"]

if default_model:
    pool_cfg["model"] = default_model
    for k in ("ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL"):
        env[k] = default_model
    if not fast_model and (not env.get("ANTHROPIC_DEFAULT_HAIKU_MODEL") or "YOUR_" in str(env.get("ANTHROPIC_DEFAULT_HAIKU_MODEL"))):
        env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = default_model

if fast_model:
    env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = fast_model

write_json_preserving_symlink(pool_path, pool_cfg, mode=0o600)
print(f"[ok] Wrote pool settings to {pool_path} (chmod 600)")
PY

# 3) Write idempotent shell alias
if [[ "$MODIFY_SHELL" -eq 1 ]]; then
  # Expand ~ nicely for the alias line
  ALIAS_SETTINGS="$POOL_SETTINGS"
  if [[ "$ALIAS_SETTINGS" == "$HOME/"* ]]; then
    ALIAS_SETTINGS="~/${ALIAS_SETTINGS#"$HOME/"}"
  fi

  if [[ "$SKIP_PERMS" -eq 1 ]]; then
    ALIAS_CMD="claude --dangerously-skip-permissions --settings $ALIAS_SETTINGS"
  else
    ALIAS_CMD="claude --settings $ALIAS_SETTINGS"
  fi

  RC_FILE=""
  case "${SHELL:-}" in
    */zsh) RC_FILE="$HOME/.zshrc" ;;
    */bash) RC_FILE="$HOME/.bashrc" ;;
    *)
      if [[ -f "$HOME/.zshrc" ]]; then RC_FILE="$HOME/.zshrc"
      elif [[ -f "$HOME/.bashrc" ]]; then RC_FILE="$HOME/.bashrc"
      else RC_FILE="$HOME/.zshrc"
      fi
      ;;
  esac

  export INSTALL_RC_FILE="$RC_FILE"
  export INSTALL_ALIAS_NAME="$ALIAS_NAME"
  export INSTALL_ALIAS_CMD="$ALIAS_CMD"

  python3 - <<'PY'
import os, re

rc = os.environ["INSTALL_RC_FILE"]
name = os.environ["INSTALL_ALIAS_NAME"]
cmd = os.environ["INSTALL_ALIAS_CMD"]

start = f"# >>> claude-pool-kit ({name}) >>>"
end = f"# <<< claude-pool-kit ({name}) <<<"
block = f"{start}\nalias {name}='{cmd}'\n{end}\n"

content = open(rc, "r", encoding="utf-8").read() if os.path.exists(rc) else ""
pattern = re.compile(rf"{re.escape(start)}.*?{re.escape(end)}\n?", re.S)
if pattern.search(content):
    updated = pattern.sub(block, content)
else:
    sep = "" if (not content or content.endswith("\n")) else "\n"
    updated = f"{content}{sep}\n{block}"

with open(rc, "w", encoding="utf-8") as f:
    f.write(updated)
print(f"[ok] Installed alias `{name}` in {rc}")
PY
fi

# 4) Validate plugins if `claude` CLI is available
if command -v claude >/dev/null 2>&1; then
  echo "[..] Validating installed plugins..."
  claude plugin validate "$MODS_DIR/statusline-pool" >/dev/null && echo "[ok] statusline-pool validated"
  claude plugin validate "$MODS_DIR/model-search" >/dev/null && echo "[ok] model-search validated"
  claude plugin validate "$MODS_DIR/list-session" >/dev/null && echo "[ok] list-session validated"
  claude plugin validate "$MODS_DIR/command-kind" >/dev/null && echo "[ok] command-kind validated"
  claude plugin validate "$MODS_DIR/cache-keeper" >/dev/null && echo "[ok] cache-keeper validated"
else
  echo "[warn] `claude` CLI not found on PATH; skipped plugin validation."
fi

cat <<EOF

Done! Next steps:
  1. Edit $POOL_SETTINGS to fill in your ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, and models (if not passed via flags).
  2. Reload your shell (e.g. \`source ~/.zshrc\`) and start with:
       $ALIAS_NAME
EOF
