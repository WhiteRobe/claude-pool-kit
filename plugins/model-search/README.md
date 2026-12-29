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
  window / max output annotations, and a `●` marker for the current model.
- **`[provider] model` rows**: provider and name are two aligned columns, one
  provider's models together. The provider is read from the id:
  `pool/alice:glm-5.4` is `[alice]`, `pool/gpt-6` is `[共享]` (shared),
  `group/auto` is `[路由组]` (routing group), `openrouter/openai/gpt-6` is
  `[openrouter]`. `owned_by` is only used for ids without a prefix.
- **One catalog per endpoint**: the list comes from whichever gateway the session
  uses. The last good list is cached per address and key under
  `~/.claude/cache/model-search/`, and a settings file whose `env` names another
  address or key lends neither its models nor its rates.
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
- **Every row is numbered**, past the ninth too, right-aligned so the names line
  up. A number is only a label, never a hotkey.
- **Pink multiplier chip**: every row can show the billing deduction coefficient
  right after the name, e.g. `glm-5.4 x11.5`. The built-in table is the
  ByteDance / Coze rate card; models absent from it render a dim `x?` rather than
  a guessed number. The rate source is pluggable (see below).

## Pluggable rate / billing source

The multiplier layer is fully decoupled from matching and rendering:

- `hooks/rates.ts` — the `RateProvider` interface, exact normalized-name lookup,
  multiplier formatting and `modelRates` config parsing.
- `hooks/rates-bytedance.ts` — the ByteDance / Coze rate card as one provider.
- `hooks/rates-registry.ts` — the single registration point; only ByteDance is
  registered today.

To support a different billing vendor, add `hooks/rates-<vendor>.ts` (a plain
`name -> multiplier` table via `tableProvider`) and append it to
`RATE_PROVIDERS` in `rates-registry.ts`. No pane, matching, or test changes.

You can also override the table without touching code via a `modelRates` block in
the pool settings file. `MODEL_RATE_PROVIDER` (env) selects a source and wins
over settings:

```json
"modelRates": {
  "enabled": true,
  "provider": "bytedance",
  "rates": { "df-b": 3.5, "glm-5.4": 11.5 }
}
```

`rates` is the highest-priority inline override table and can add coefficients for
models the built-in card lacks (keys match the normalized core name, so
`pool/dai:glm-5.4` matches `glm-5.4`). Set `enabled: false` to hide the column.
The chip color is the hex `#ff79c6` because this engine silently drops the color
name `pink` (verified in a real pty); custom accents must use hex.

### Remote rate card (update coefficients without shipping code)

Besides the built-in table and inline `rates`, the pane can fetch a published
JSON card and cache it under `~/.claude/cache/model-search/rates.json` (6 h TTL).
Resolution order is: inline `rates` → remote card → built-in providers. The
generic plugin ships no default remote URL; configure one with
`modelRates.remoteUrl` or the `MODEL_RATE_URL` env var:

```json
"modelRates": { "remoteUrl": "https://example.com/rates.json" }
```

The card is `{ "rates": { "glm-5.4": 11.5, "gpt-6-astra": 45.0 } }`. A
`remote: false` / `remoteEnabled: false` turns fetching off; any network/parse
failure falls back to the cache and then the built-in table. The pane footer
shows the card's item count and `updatedAt`, and a **刷新云端倍率** button forces
a refetch.

### Self-update of the plugin code

When the plugin folder is a git checkout (the `--link` install or a stow
directory symlink), the footer **检查插件更新** button or `/model update` runs
`git fetch origin <branch>` and `git merge --ff-only`, reports the toast result,
and never overwrites local changes (a blocking dirty tree is reported with git's
message). Reload plugins / restart to apply. A copied, non-git install is told it
is unsupported.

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
- `hooks/rates.ts`, `rates-bytedance.ts`, `rates-registry.ts`: pluggable
  multiplier layer (core interface, ByteDance card, registry)
- `test/model-search.test.tsx`: unit and pane interaction tests
- `test/rates.test.ts`: rate-card, provider-swap and config parsing tests

## Validate and test

```bash
claude plugin validate /path/to/model-search
claude plugin test /path/to/model-search
```

## License

MIT
