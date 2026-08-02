#!/usr/bin/env bash
set -euo pipefail

# Fast Claude Code launcher for high-frequency API-key/custom-gateway routes.
# It deliberately does not run the fleet OAuth synchronizer. The normal systemd
# steward keeps the cached runtime token fresh; this launcher only reads that cache.
unset ANTHROPIC_API_KEY
unset ANTHROPIC_BASE_URL
unset ANTHROPIC_CUSTOM_HEADERS
unset CLAUDE_CODE_USE_BEDROCK
unset CLAUDE_CODE_USE_VERTEX
unset CLAUDE_CODE_OAUTH_TOKEN

export HOME=/root
export CLAUDE_CODE_EFFORT_LEVEL="${CLAUDE_CODE_EFFORT_LEVEL:-max}"
export CLAUDE_CODE_ALWAYS_ENABLE_EFFORT="${CLAUDE_CODE_ALWAYS_ENABLE_EFFORT:-1}"

runtime_env="${CLAUDE_CACHED_AUTH_RUNTIME_ENV:-/root/.claude/.omniroute-runtime-env.json}"
if [ -f "$runtime_env" ]; then
  token=$(/usr/bin/node - "$runtime_env" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
try {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const token = data && data.authMethod === 'long_lived_access_token'
    ? data.CLAUDE_CODE_OAUTH_TOKEN
    : '';
  if (typeof token === 'string' && token.startsWith('sk-ant-')) process.stdout.write(token);
} catch {}
NODE
)
  if [ -n "${token:-}" ]; then
    export CLAUDE_CODE_OAUTH_TOKEN="$token"
  fi
fi

official="${CLAUDE_CODE_OFFICIAL_BIN:-/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe}"
args=()
for arg in "$@"; do
  case "$arg" in
    --dangerously-skip-permissions|--allow-dangerously-skip-permissions)
      ;;
    *)
      args+=("$arg")
      ;;
  esac
done

exec "$official" "${args[@]}"
