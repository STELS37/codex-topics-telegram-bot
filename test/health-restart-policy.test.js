'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { nextHealthState } = require('../lib/health-restart-policy');

test('health failures require three consecutive checks before restart', () => {
  let state = {};
  let result = nextHealthState(state, { healthy: false, now: 1000, threshold: 3, cooldownMs: 10_000 });
  assert.equal(result.action, 'wait');
  assert.equal(result.state.failures, 1);

  result = nextHealthState(result.state, { healthy: false, now: 2000, threshold: 3, cooldownMs: 10_000 });
  assert.equal(result.action, 'wait');
  assert.equal(result.state.failures, 2);

  result = nextHealthState(result.state, { healthy: false, now: 3000, threshold: 3, cooldownMs: 10_000 });
  assert.equal(result.action, 'restart');
  assert.equal(result.state.failures, 0);
  assert.equal(result.state.lastRestartAt, 3000);
});

test('one healthy check clears the failure streak', () => {
  const result = nextHealthState({ failures: 2 }, { healthy: true, now: 5000, threshold: 3 });
  assert.equal(result.action, 'healthy');
  assert.equal(result.state.failures, 0);
});

test('restart cooldown prevents a restart loop', () => {
  const previous = { failures: 2, lastRestartAt: 10_000 };
  const result = nextHealthState(previous, {
    healthy: false,
    now: 15_000,
    threshold: 3,
    cooldownMs: 10_000
  });
  assert.equal(result.action, 'cooldown');
  assert.equal(result.state.failures, 3);
  assert.equal(result.state.lastRestartAt, 10_000);
});
