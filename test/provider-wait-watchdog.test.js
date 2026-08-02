'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
function functionSource(name, next) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `${name} source missing`);
  return source.slice(start, end);
}

test('expired provider wait is rearmed even when stale finalizing blocked its old timer', () => {
  const body = functionSource('rearmExpiredProviderWaitState', '\nfunction rearmExpiredProviderWaits');
  const active = new Map();
  const persisted = [];
  const scheduled = [];
  const progress = [];
  const state = {
    pid: null,
    stopping: false,
    finalizing: true,
    completed: true,
    lastEvent: 'model.provider_outage_wait',
    modelRetryAttempts: 1,
    modelRetryNextAt: 10_000,
    modelRetryTimer: { old: true },
    jobId: 'job-green'
  };
  active.set('green', state);
  const rearm = new Function(
    'active','PROVIDER_WAIT_STALE_GRACE_MS','isModelRetryWaiting','clearTimeout',
    'appendProgress','persistJobState','scheduleRecoveredModelRetry','console','safeErrorMessage',
    `${body}\nreturn rearmExpiredProviderWaitState;`
  )(
    active, 5000, () => true, () => {},
    (_state, line) => progress.push(line),
    (...args) => persisted.push(args),
    (...args) => scheduled.push(args),
    { warn() {}, error() {} },
    (error) => String(error && error.message || error)
  );
  assert.equal(rearm('green', state, 'test', 20_001), true);
  assert.equal(state.finalizing, false);
  assert.equal(state.completed, false);
  assert.equal(state.modelRetryTimer, null);
  assert.equal(state.modelRetryNextAt, 21_001);
  assert.equal(persisted.length, 1);
  assert.equal(scheduled.length, 1);
  assert.match(progress[0], /просрочился/);
});

test('fresh provider wait is not disturbed', () => {
  const body = functionSource('rearmExpiredProviderWaitState', '\nfunction rearmExpiredProviderWaits');
  const active = new Map();
  const state = {
    pid: null, stopping: false, finalizing: false,
    lastEvent: 'model.provider_outage_wait', modelRetryAttempts: 1,
    modelRetryNextAt: 20_000, modelRetryTimer: null
  };
  active.set('green', state);
  const rearm = new Function(
    'active','PROVIDER_WAIT_STALE_GRACE_MS','isModelRetryWaiting','clearTimeout',
    'appendProgress','persistJobState','scheduleRecoveredModelRetry','console','safeErrorMessage',
    `${body}\nreturn rearmExpiredProviderWaitState;`
  )(active, 5000, () => true, () => {}, () => {}, () => { throw new Error('persist'); },
    () => { throw new Error('schedule'); }, { warn() {}, error() {} }, String);
  assert.equal(rearm('green', state, 'test', 16_000), false);
});

test('provider follower wait clears finalizing before durable persistence', () => {
  const body = functionSource('parkBehindFreeModelReachLeader', '\nasync function runFreeModelReachThrough');
  const resetAt = body.indexOf('state.finalizing = false');
  const persistAt = body.indexOf('persistJobState');
  assert.ok(resetAt >= 0 && persistAt > resetAt);
  assert.match(body, /state\.completed = false/);
});

test('startup and shutdown own the provider wait watchdog lifecycle', () => {
  const startup = source.slice(source.indexOf('try {\n  recoverActiveJobs();'), source.indexOf('\n} catch (error)', source.indexOf('try {\n  recoverActiveJobs();')));
  assert.match(startup, /rearmExpiredProviderWaits\('startup-post-recovery'\)/);
  assert.match(startup, /startProviderWaitWatchdog\(\)/);
  const shutdown = functionSource('shutdown', '\nrepairSessionMappings');
  assert.match(shutdown, /clearInterval\(providerWaitWatchdogTimer\)/);
});
