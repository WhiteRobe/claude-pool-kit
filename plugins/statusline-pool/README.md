# statusline-pool

A model-aware Claude Code status line plugin for custom Anthropic-compatible gateways and multi-model pools. Ships with zero hard-coded model lists or private endpoints.

## Install

```bash
/plugin install statusline-pool --marketplace claude-pool-kit/claude-pool-kit
```

## Examples

- **Generic pool model** (with `/v1/models` metadata):
  ```
  gpt-5 CTX █░░░░ 20% 800k · 共享池 OUT 128k · TPS 150 TTFT 0.8s
  ```
- **GLM model with `ZAI_AUTH_TOKENS` configured**:
  ```
  alice:glm-5.4 CTX █░░░░ 20% 1.0M · zai 2/2 5H █░░░░ 12% 15:00 · 7D █░░░░ 20% 12-18 · TPS 200 TTFT 0.5s
  ```
- **MiniMax model with `MINIMAX_AUTH_TOKEN` configured**:
  ```
  alice:minimax-m4 CTX -- 1.0M · MM 5H ░░░░░ 1% 15:00 · 7D ██░░░ 38% 12-18 · TPS 112 TTFT 0.9s
  ```
- **GLM / MiniMax model without quota keys configured** (graceful degradation, zero quota requests):
  ```
  alice:glm-5.4 CTX █░░░░ 20% 1.0M · OUT 128k · TPS 200 TTFT 0.5s
  ```

## Features

1. **Custom gateway activation (`hooks/models.ts`)**:
   - When `STATUSLINE_POOL_HOSTS` is unset, activates on any valid `http:` / `https:` `ANTHROPIC_BASE_URL` whose hostname is not `api.anthropic.com`.
   - When `STATUSLINE_POOL_HOSTS` is set (comma- or whitespace-separated hostnames or hostname substrings, e.g. `my-gateway.com,pool-gw`), activates only when `ANTHROPIC_BASE_URL`'s hostname matches one of the entries.
   - Outside an active gateway, passes `ui.render` straight through with zero network traffic.
2. **Dynamic `/v1/models` metadata**:
   - Requests `<ANTHROPIC_BASE_URL>/v1/models` (automatically handles URLs with or without a trailing `/v1`, using `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`) to discover real `context_window` and `max_output_tokens`.
   - Before `/v1/models` arrives, falls back cleanly to the engine's `usage.context.window`.
3. **Quotas reported by the gateway**: a gateway that answers `<base>/v1/magpie/quotas`
   (magpie does) needs no extra keys. Plans show 5H / 7D, prepaid providers show the
   balance, matched by the first part of the model id. Without that endpoint it is
   asked again only every 30 minutes.
4. **Optional provider quota meters with graceful degradation (`hooks/quota.ts`)**:
   - Matches Zhipu GLM models (e.g. `glm-5.4`, `pool/alice:glm-5.4`, `zhipu/glm-5.4`, excluding Volcengine Ark routed `ark-glm*`) to `zai`, and MiniMax models (`minimax-m4`, `MiniMax-M4`, `pool/alice:minimax-m4`) to `minimax`.
   - Only queries and renders 5H/7D quota bars when `ZAI_AUTH_TOKENS` or `MINIMAX_AUTH_TOKEN` is configured; otherwise degrades cleanly to `OUT <maxOut>` (or omits the middle block if unavailable) and makes zero quota API calls.
5. **Per-model TPS and median TTFT**:
   - Measures generation speed per model within the current session; switching models immediately displays that model's own figures without leaking previous models' numbers.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `ANTHROPIC_BASE_URL` | Yes | Custom gateway base URL (used for activation and `/v1/models`) |
| `ANTHROPIC_AUTH_TOKEN` | Yes* | Bearer token for `/v1/models` (*or `ANTHROPIC_API_KEY`) |
| `STATUSLINE_POOL_HOSTS` | No | Comma/whitespace-separated hostname substrings to restrict activation |
| `ZAI_AUTH_TOKENS` | No | BigModel Coding Plan key(s) (comma/semicolon/newline-separated, optional `name=key`) |
| `MINIMAX_AUTH_TOKEN` | No | MiniMax Coding Plan Bearer token |

## Validate and test

```bash
claude plugin validate /path/to/statusline-pool
claude plugin test /path/to/statusline-pool
```

## License

MIT
