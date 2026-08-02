#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { nextHealthState, positiveInteger } = require('../lib/health-restart-policy');

const URL = String(process.env.DISPATCHER_HEALTHCHECK_URL || 'http://127.0.0.1:18089/healthz');
const STATE_FILE = String(process.env.DISPATCHER_HEALTHCHECK_STATE_FILE || '/run/codex-topics-healthcheck.json');
const SERVICE = String(process.env.DISPATCHER_HEALTHCHECK_SERVICE || 'codex-topics-telegram-bot.service');
const TIMEOUT_MS = positiveInteger(process.env.DISPATCHER_HEALTHCHECK_TIMEOUT_MS, 5000, 500, 60_000);
const THRESHOLD = positiveInteger(process.env.DISPATCHER_HEALTHCHECK_FAILURES, 3, 1, 100);
const COOLDOWN_MS = positiveInteger(process.env.DISPATCHER_HEALTHCHECK_RESTART_COOLDOWN_MS, 10 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
const RESTART_ENABLED = !['0', 'false', 'no', 'off'].includes(
  String(process.env.DISPATCHER_HEALTHCHECK_RESTART_ENABLED ?? '1').trim().toLowerCase()
);

function readState() {
  try {
    const value = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function writeState(value) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const temp = `${STATE_FILE}.${process.pid}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'w', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(value)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, STATE_FILE);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(temp); } catch {}
  }
}

async function checkHealth() {
  try {
    const response = await fetch(URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    let body = null;
    try { body = await response.json(); } catch {}
    const healthy = response.ok && body && body.status === 'ok' && body.ready === true;
    const reasons = Array.isArray(body && body.reasons)
      ? body.reasons.map((value) => String(value).slice(0, 80)).slice(0, 8)
      : [];
    return { healthy, httpStatus: response.status, reasons };
  } catch (error) {
    return {
      healthy: false,
      httpStatus: 0,
      reasons: [String(error && (error.code || error.name) || 'health_request_failed').slice(0, 80)]
    };
  }
}

function restartService() {
  if (!/^[A-Za-z0-9_.@-]+\.service$/.test(SERVICE)) {
    throw new Error('invalid healthcheck service name');
  }
  const result = spawnSync('/usr/bin/systemctl', ['restart', SERVICE], {
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`systemctl restart failed status=${result.status}`);
  }
}

async function main() {
  const check = await checkHealth();
  const decision = nextHealthState(readState(), {
    healthy: check.healthy,
    now: Date.now(),
    threshold: THRESHOLD,
    cooldownMs: COOLDOWN_MS
  });
  writeState({
    ...decision.state,
    lastHealthy: check.healthy,
    lastHttpStatus: check.httpStatus,
    lastReasons: check.reasons
  });

  if (decision.action === 'healthy') {
    console.log(`health ok http=${check.httpStatus}`);
    return;
  }
  console.warn(
    `health ${decision.action} failures=${decision.state.failures}/${THRESHOLD} `
    + `http=${check.httpStatus} reasons=${check.reasons.join(',') || 'none'}`
  );
  if (decision.action !== 'restart') return;
  if (!RESTART_ENABLED) {
    console.warn('health restart suppressed by configuration');
    return;
  }
  restartService();
  console.warn(`health restarted ${SERVICE}`);
}

main().catch((error) => {
  console.error(`healthcheck failed: ${String(error && error.message || error).slice(0, 300)}`);
  process.exitCode = 2;
});
