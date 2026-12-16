# model-search

A Claude Code plugin that adds fuzzy search to the `/model` command. It works
with any Anthropic-compatible gateway and ships with no built-in model list:
the catalog comes from your gateway and/or your local pool settings.

## Install

```bash
/plugin install model-search --marketplace claude-pool-kit/claude-pool-kit
```

## Features

- **Intercept `/model` and open a focused search pane**: live filtering, context
  window / max output annotations, a dedicated member tag (`[alice]`), and a
  `●` marker for the current model.
- **One-step switch on a unique match**: `/model 62a`, `/model neon`,
  `/model glm 54`, `/model m4` switch directly when exactly one model matches;
  zero or multiple matches open the pane with the query pre-filled.
- **Exact ids and `default` pass straight through**: `/model default` and any
  exact model id (case-insensitive) are forwarded to the native command.
- **Smart fuzzy matching**:
  - case-insensitive
  - whitespace-tokenized AND matching (`glm 54`, `gpt astra`)
  - word-boundary / prefix substring boosts plus DP optimal-subsequence matching
    (`m4`, `g4n`, `62a`, `ds4`, `d21t`)
- **Dynamic model sources**: fetched from `GET <ANTHROPIC_BASE_URL>/v1/models`
  defines the available IDs, including an empty list. Local settings fill missing
  metadata for matching IDs. If a refresh fails, the last successful in-memory
  catalog takes priority over local settings.
- **No accidental numeric hotkeys**: model rows never bind a digit `hotkey`, so
  typing `5.4`, `6.2`, or `m4` after focus leaves the input cannot switch models.
  Use `↑↓` / `Tab` to move the selection and `Enter` to switch to the selected
  row, or click a row.

## Model sources

Models are discovered automatically; nothing is hard-coded.

1. **Live gateway** — when `ANTHROPIC_BASE_URL` is set, the plugin requests
   `${ANTHROPIC_BASE_URL}/v1/models` (a trailing `/v1` is handled). Auth uses
   `ANTHROPIC_AUTH_TOKEN` as a bearer token, or `ANTHROPIC_API_KEY` as
   `x-api-key`.
2. **Local settings** — the plugin reads `modelPicker.options` from
   `CLAUDE_POOL_SETTINGS_PATH` when set, otherwise from
   `~/.claude/settings.pool.json`.

```json
{
  "modelPicker": {
    "options": [
      { "model": "pool/alice:glm-5.4" },
      { "model": "pool/gpt-6.2-astra" }
    ]
  }
}
```

Model ids may use `<namespace>/<member>:<model>` (for example
`pool/alice:glm-5.4`), `<member>:<model>`, or a plain id. A dedicated member
prefix is shown as `[member]`; the full `pool/...` path is never repeated in the
list. If neither source returns models, the pane shows a hint and a
**刷新模型列表** button.

## Directory layout

- `.claude-plugin/plugin.json` & `.claude-plugin/marketplace.json`: plugin and
  local marketplace manifests
- `types/index.d.ts`: `PluginState` contract and model types
- `hooks/fuzzy.ts`: pure fuzzy matching and ranking
- `hooks/models.ts`: model-id parsing, `/v1/models` and settings parsing, and
  formatting helpers
- `hooks/register.tsx`: `/model` interception and the interactive search pane
- `hooks/selection.ts`: pure selection and windowing, so the arrows no longer
  depend on the engine's focus ring
- `test/model-search.test.tsx`: unit and pane interaction tests

## Validate and test

```bash
claude plugin validate /path/to/model-search
claude plugin test /path/to/model-search
```

## License

MIT
