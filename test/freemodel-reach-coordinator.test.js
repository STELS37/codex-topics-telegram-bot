'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'bot.js'), 'utf8');

function coordinatorHarness() {
  const start = source.indexOf('function freeModelReachEpisodeKey(');
  const end = source.indexOf('function reachWinnerMatchesSelection(', start);
  assert.ok(start >= 0 && end > start, 'reach coordinator source must exist');
  const coordinatorSource = source.slice(start, end);

  const episodes = new Map();
  const active = new Map();
  const logs = [];
  const timers = [];
  let runCount = 0;
  let resolveLeader;
  const leaderGate = new Promise((resolve) => { resolveLeader = resolve; });

  const fakeSetTimeout = (fn, ms) => {
    const handle = { fn, ms, unref() {} };
    timers.push(handle);
    return handle;
  };

  const api = new Function(
    'freeModelReachEpisodes',
    'active',
    'ENGINE_CLAUDE',
    'OPUS_REACH_SAGA_TTL_MS',
    'OPUS_REACH_PROBE_TIMEOUT_MS',
    'OPUS_REACH_RETRY_MS',
    'appendProgress',
    'persistJobState',
    'editProgressNow',
    'formatShortDurationMs',
    'rearmRecoveredModelRetryAfterFailure',
    'runOpusReachThrough',
    'setTimeout',
    'clearTimeout',
    'console',
    `${coordinatorSource}
return {
  runFreeModelReachThrough,
  currentFreeModelReachEpisode,
  resetFreeModelReachEpisodeForRoute
};`
  )(
    episodes,
    active,
    'claude',
    300000,
    15000,
    8000,
    (state, line) => { state.progress = [...(state.progress || []), line]; },
    () => {},
    async () => {},
    (ms) => `${ms}ms`,
    () => {},
    async (_key, _state, item) => {
      runCount += 1;
      item.opusReachTriedRoutes = ['freemodel:confirmed-route'];
      return leaderGate;
    },
    fakeSetTimeout,
    () => {},
    {
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(args.join(' '))
    }
  );

  return {
    api,
    active,
    episodes,
    logs,
    timers,
    get runCount() { return runCount; },
    resolveLeader
  };
}

test('one Opus reach leader suppresses a concurrent duplicate sweep', async () => {
  const h = coordinatorHarness();
  const leaderKey = 'topic-leader';
  const followerKey = 'topic-follower';
  const leaderItem = { codexRouteModel: 'claude-opus-5' };
  const followerItem = { codexRouteModel: 'claude-opus-5' };
  const leaderState = {
    jobId: 'job-leader',
    engine: 'claude',
    codexRouteModel: 'claude-opus-5',
    stopping: false,
    finalizing: false
  };
  const followerState = {
    jobId: 'job-follower',
    engine: 'claude',
    codexRouteModel: 'claude-opus-5',
    stopping: false,
    finalizing: false
  };
  h.active.set(leaderKey, leaderState);
  h.active.set(followerKey, followerState);

  const leaderPromise = h.api.runFreeModelReachThrough(
    leaderKey,
    leaderState,
    leaderItem,
    {},
    { waitMs: 8000 }
  );
  await Promise.resolve();
  assert.equal(h.runCount, 1);
  assert.ok(leaderState.freeModelReachInFlight);

  const followerHandled = await h.api.runFreeModelReachThrough(
    followerKey,
    followerState,
    followerItem,
    {},
    { waitMs: 8000 }
  );
  assert.equal(followerHandled, true);
  assert.equal(h.runCount, 1, 'follower must not start a second pool sweep');
  assert.equal(followerState.lastEvent, 'model.provider_outage_wait');
  assert.equal(h.timers.length, 1);
  assert.match(h.logs.join('\n'), /freemodel reach follower wait/);

  h.resolveLeader(true);
  assert.equal(await leaderPromise, true);
  const episode = h.episodes.get('claude:claude-opus-5');
  assert.ok(episode);
  assert.deepEqual(episode.triedRoutes, ['freemodel:confirmed-route']);
  assert.equal(episode.leaderTopic, '');
  assert.equal(episode.leaderJobId, '');
});

test('payload recovery clears shared pause and stale route evidence', () => {
  const h = coordinatorHarness();
  const episode = h.api.currentFreeModelReachEpisode(
    { engine: 'claude', codexRouteModel: 'claude-opus-5' },
    {}
  ).episode;
  episode.pauseUntil = Date.now() + 30000;
  episode.pauseReason = '503 storm';
  episode.triedRoutes = ['freemodel:old-route'];
  const generation = episode.generation;

  assert.equal(h.api.resetFreeModelReachEpisodeForRoute({
    engine: 'claude',
    model: 'claude-opus-5'
  }), true);
  assert.equal(episode.pauseUntil, 0);
  assert.equal(episode.pauseReason, '');
  assert.deepEqual(episode.triedRoutes, []);
  assert.equal(episode.generation, generation + 1);
});
