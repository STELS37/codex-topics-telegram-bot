# Configuration reference

All configuration is environment variables. Locally the bot reads `.env`; under systemd
use `EnvironmentFile=`. Unset variables fall back to the defaults listed here.

The bot exposes a large number of tuning knobs (400+). This page documents the ones you
are actually expected to touch, grouped by purpose. Anything not listed here is an
internal tuning value with a safe default — change it only with a specific reason.

---

## Required

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | — | Token from @BotFather. |
| `CODEX_BIN` | `codex` | Path to the Codex CLI binary. |
| `CODEX_WORKDIR` | process cwd | Default directory the agent works in. |

## Access control

| Variable | Default | Description |
| --- | --- | --- |
| `ALLOWED_USER_IDS` | *(empty = everyone)* | Comma-separated numeric user ids. **Set this.** |
| `ALLOWED_CHAT_IDS` | *(empty = any chat)* | Comma-separated chat ids. |
| `IGNORED_TOPIC_IDS` | `0` | Topic ids to stay silent in. `0` = forum *General*. |

## Telegram transport

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_API_BASE_URL` | Telegram cloud | Base URL of a self-hosted Bot API server. |
| `TELEGRAM_LOCAL_MODE` | `0` | `1` when using a local Bot API server. |
| `TELEGRAM_DOWNLOAD_LIMIT_BYTES` | `20971520` | `0` = unlimited (local mode only). |
| `TELEGRAM_UPLOAD_LIMIT_BYTES` | Telegram default | Max size of files the bot sends. |

## Agent / model

| Variable | Default | Description |
| --- | --- | --- |
| `CODEX_MODEL` | `gpt-5.1-codex` | Default model id. |
| `CODEX_MODEL_OPTIONS` | — | Comma-separated model ids offered in `/settings`. |
| `CODEX_REASONING_EFFORT` | `high` | `low` \| `medium` \| `high` \| `xhigh`. |
| `CODEX_MODEL_PROVIDER` | `openai` | Provider id passed to the CLI. |
| `CODEX_BASE_URL` | — | Custom OpenAI-compatible base URL. |
| `CODEX_API_KEY` | — | Key used when `CODEX_PREFERRED_AUTH_METHOD=apikey`. |
| `CODEX_PREFERRED_AUTH_METHOD` | `chatgpt` | `chatgpt` \| `apikey`. |
| `CODEX_WIRE_API` | `responses` | `responses` \| `chat`. |
| `CODEX_APPROVAL_POLICY` | `never` | `never` \| `on-request` \| `untrusted`. **See SECURITY.md.** |
| `CODEX_HOME` | `~/.codex` | Codex CLI state directory. |

## Storage

| Variable | Default | Description |
| --- | --- | --- |
| `DATA_DIR` | `./data` | Sessions, transcripts, downloads, memory. Must be writable and persistent. |
| `TOPIC_MEMORY_ENABLED` | `1` | Long-term per-topic notes. |
| `TOPIC_MEMORY_DIR` | `$DATA_DIR/topic-memory` | Where those notes live. |
| `TOPIC_MEMORY_INJECT_MAX_CHARS` | `24000` | Max memory slice injected per turn. |
| `TOPIC_MEMORY_FILE_MAX_CHARS` | — | Hard cap of one memory file. |

## User experience

| Variable | Default | Description |
| --- | --- | --- |
| `MAX_RESPONSE_CHARS` | `12000` | Above this the answer is delivered as a file. |
| `STATUS_INTERVAL_MS` | `45000` | "Still working" refresh interval. |
| `TYPING_INTERVAL_MS` | `4000` | `typing…` refresh interval. |
| `PROGRESS_EDIT_MIN_INTERVAL_MS` | `1500` | Minimum gap between progress-message edits. |
| `AGENT_MESSAGE_MIN_INTERVAL_MS` | — | Rate limit for agent-initiated messages. |
| `MESSAGE_AGGREGATE_WINDOW_MS` | — | Merge messages sent within this window into one request. |
| `QUEUE_PIN_ENABLED` | — | Pin the queue status message in the topic. |
| `LIMITS_TIME_ZONE` | system | Time zone used when rendering quota resets. |

## Timeouts and resilience

| Variable | Default | Description |
| --- | --- | --- |
| `CODEX_FIRST_PROGRESS_TIMEOUT_MS` | `180000` | Abort a run that never produced output. |
| `AGENT_STALL_TIMEOUT_MS` | `900000` | Abort a run that stopped producing output. |
| `AGENT_THINKING_STALL_TIMEOUT_MS` | — | Separate limit while the model is only thinking. |
| `CODEX_STALL_TIMEOUT_MS` | — | Codex-specific stall limit. |
| `JOB_POLL_INTERVAL_MS` | — | How often job state is polled. |
| `MODEL_RATE_LIMIT_RETRY_MS` | `60000` | Wait before retrying after a rate limit. |
| `MODEL_RATE_LIMIT_NOTICE_AFTER` | `3` | Retries before telling the user. |
| `CODEX_REQUEST_MAX_RETRIES` | — | HTTP-level retries. |
| `CODEX_STREAM_MAX_RETRIES` | — | Stream reconnect attempts. |
| `CODEX_FALLBACK_AFTER_ERROR_ATTEMPTS` | — | Errors before switching to a reserve route. |
| `CODEX_FALLBACK_AFTER_RATE_LIMIT_ATTEMPTS` | — | Rate limits before switching route. |

## Context management

| Variable | Default | Description |
| --- | --- | --- |
| `CODEX_AUTO_COMPACT_TOKEN_LIMIT` | — | Compact the session past this many tokens. |
| `CODEX_RESUME_MAX_SESSION_BYTES` | — | Refuse to resume sessions larger than this. |
| `CODEX_RESUME_TOKEN_PREFLIGHT` | — | Estimate tokens before resuming. |
| `CODEX_RESUME_WINDOW_FRACTION` | — | Fraction of the context window a resume may use. |
| `CONTEXT_OVERFLOW_RESET_RETRY_MS` | — | Retry delay after a context-overflow reset. |

## Key-pool hygiene (only relevant with extra providers)

| Variable | Default | Description |
| --- | --- | --- |
| `KEY_BLACKLIST_ENABLED` | — | Park keys that keep failing. |
| `KEY_BLACKLIST_MIN_FAILS` | — | Consecutive failures before parking. |
| `KEY_BLACKLIST_TTL_MS` | — | How long a key stays parked. |
| `KEY_USAGE_STATS_ENABLED` | — | Track per-key usage for `/keys`. |
| `ROUTE_HOLD_RATELIMIT_MS` | — | Cool-down for a rate-limited route. |
| `ROUTE_HOLD_DEAD_MS` | — | Cool-down for a dead route. |
| `ROUTE_COOLDOWN_MS` | — | Generic route cool-down. |

## Optional Claude Code engine

| Variable | Default | Description |
| --- | --- | --- |
| `CLAUDE_CODE_BIN` | — | Path to the `claude` CLI. Unset = Codex-only. |
| `ANTHROPIC_API_KEY` | — | Anthropic key. |
| `ANTHROPIC_BASE_URL` | — | Anthropic-compatible base URL. |
| `CLAUDE_CODE_PERMISSION_MODE` | — | `acceptEdits`, `plan`, … |
| `CLAUDE_CODE_ALLOWED_TOOLS` | — | Tool allow-list. |
| `CLAUDE_MCP_ENABLED` | — | Enable MCP servers for Claude runs. |
| `CLAUDE_MCP_CONFIG_FILE` | — | MCP server definitions. |

## Reserve gateways

See [`PROVIDERS.md`](PROVIDERS.md). Every reserve is inert until both a base URL and a
key are supplied.

## Health endpoint

| Variable | Default | Description |
| --- | --- | --- |
| `DISPATCHER_HEALTH_ENABLED` | `0` | Expose a local HTTP health endpoint. |
| `DISPATCHER_HEALTH_HOST` | `127.0.0.1` | Bind address. **Do not expose publicly.** |
| `DISPATCHER_HEALTH_PORT` | `18089` | Port. |
| `DISPATCHER_HEALTH_MAX_LAG_MS` | `5000` | Lag above which the dispatcher is unhealthy. |
