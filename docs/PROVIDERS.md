# Model providers

## The short version

Out of the box the bot uses **the Codex CLI exactly as you already use it**: your own
ChatGPT login or your own OpenAI-compatible API key. Nothing else is required, and no
third-party service is contacted.

Everything described below is **optional**, **off by default**, and requires you to bring
your own endpoint and your own credentials. No keys ship with this repository.

---

## 1. Primary: Codex CLI (default)

```dotenv
CODEX_BIN=/usr/bin/codex
CODEX_MODEL=gpt-5.1-codex
CODEX_REASONING_EFFORT=high
CODEX_MODEL_PROVIDER=openai
CODEX_PREFERRED_AUTH_METHOD=chatgpt     # or: apikey
# CODEX_API_KEY=sk-...                  # when using apikey
# CODEX_BASE_URL=https://api.openai.com/v1
```

With `chatgpt` the CLI uses the login you performed with `codex login`.
With `apikey` it uses `CODEX_API_KEY` against `CODEX_BASE_URL`.

Any OpenAI-compatible endpoint works here — self-hosted vLLM, LiteLLM, OpenRouter,
Azure OpenAI, whatever you have — as long as it speaks the wire protocol you select with
`CODEX_WIRE_API` (`responses` or `chat`).

## 2. Optional engine: Claude Code CLI

If the `claude` binary is present, Anthropic models become selectable per topic.

```dotenv
CLAUDE_CODE_BIN=/usr/bin/claude
ANTHROPIC_API_KEY=sk-ant-...
# ANTHROPIC_BASE_URL=https://api.anthropic.com
CLAUDE_CODE_PERMISSION_MODE=acceptEdits
```

Leave `CLAUDE_CODE_BIN` unset to run the bot Codex-only.

## 3. Optional reserves: additional compatible gateways

The routing engine can hold several *reserve routes* and switch to them when the primary
provider returns a rate limit, a 5xx, or goes silent. A reserve is just:

- a base URL of an OpenAI-compatible or Anthropic-compatible endpoint, and
- one or more API keys **you** own.

```dotenv
# OpenAI-compatible reserve
OMNIROUTE_FALLBACK_BASE_URL=https://your-gateway.example.com/v1
OMNIROUTE_FALLBACK_API_KEY=your-key
OMNIROUTE_FALLBACK_WIRE_API=chat

# Anthropic-compatible reserve
CLAUDE_RELAY_BASE_URL=https://your-anthropic-gateway.example.com
CLAUDE_RELAY_API_KEYS=key1,key2,key3
```

If a base URL or key is missing, that route is never built and never contacted.

### What the routing engine does for you

- **Key rotation.** A pool of keys is tried in order; a key that returns "invalid",
  "dead" or a rate limit is held for a cool-down instead of being retried in a loop.
- **Endpoint health.** Latency and failure rates are tracked per endpoint; a failing
  endpoint is temporarily removed from selection.
- **Circuit breakers.** Repeated 5xx, access errors or silent runs inside a window pause
  a provider rather than burning the whole pool.
- **Transparent notices.** When the bot switches route it says so in the topic.

Tuning knobs are listed in [`CONFIGURATION.md`](CONFIGURATION.md).

---

## Choosing responsibly

Third-party gateways that resell access to commercial models can violate the upstream
provider's terms of service, and they can read every prompt you send. This project gives
you the plumbing; the choice of endpoint and the compliance of that choice are yours.
For anything confidential, use a first-party API or a model you host yourself.
