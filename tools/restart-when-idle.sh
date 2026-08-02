#!/usr/bin/env bash
# Restart the Telegram bot service ONLY when no agent job is running, so a code
# update never kills a live user turn. Waits for all codex-agent-*.scope units to
# disappear, then restarts and verifies the service actually came back up.
# Usage: restart-when-idle.sh [max_wait_seconds] [poll_seconds]
set -uo pipefail

SERVICE="codex-topics-telegram-bot"
LOG="/opt/codex-topics-telegram-bot/data/restart-when-idle.log"
MAX_WAIT="${1:-7200}"
POLL="${2:-30}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }

active_scopes() {
  systemctl list-units --type=scope --no-legend --no-pager 2>/dev/null \
    | grep -c 'codex-agent-' || true
}

log "waiter started maxWait=${MAX_WAIT}s poll=${POLL}s scopes=$(active_scopes)"

waited=0
while [ "$waited" -lt "$MAX_WAIT" ]; do
  n="$(active_scopes)"
  if [ "${n:-0}" -eq 0 ]; then
    log "idle detected after ${waited}s — restarting ${SERVICE}"
    if systemctl restart "$SERVICE"; then
      sleep 8
      if systemctl is-active --quiet "$SERVICE"; then
        log "restart OK: $(systemctl show -p MainPID --value "$SERVICE") active"
      else
        log "restart FAILED: service not active after restart"
      fi
    else
      log "restart command FAILED (exit $?)"
    fi
    exit 0
  fi
  sleep "$POLL"
  waited=$((waited + POLL))
done

log "gave up after ${MAX_WAIT}s — still ${n:-?} agent scopes active; service NOT restarted"
exit 1
