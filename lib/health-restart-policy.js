'use strict';

function positiveInteger(value, fallback, min = 1, max = 10_000) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function nextHealthState(previous = {}, input = {}) {
  const now = Math.max(0, Number(input.now || Date.now()));
  const healthy = Boolean(input.healthy);
  const threshold = positiveInteger(input.threshold, 3, 1, 100);
  const cooldownMs = positiveInteger(input.cooldownMs, 10 * 60 * 1000, 1000, 24 * 60 * 60 * 1000);
  const state = {
    failures: Math.max(0, Number(previous.failures || 0)),
    lastRestartAt: Math.max(0, Number(previous.lastRestartAt || 0)),
    lastCheckAt: now
  };

  if (healthy) {
    state.failures = 0;
    return { state, action: 'healthy' };
  }

  state.failures += 1;
  if (state.failures < threshold) return { state, action: 'wait' };
  if (state.lastRestartAt && now - state.lastRestartAt < cooldownMs) {
    return { state, action: 'cooldown' };
  }

  state.failures = 0;
  state.lastRestartAt = now;
  return { state, action: 'restart' };
}

module.exports = {
  nextHealthState,
  positiveInteger
};
