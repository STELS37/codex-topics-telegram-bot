'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} source missing`);
  return source.slice(start, end);
}

test('529 timeout and transport failures stay soft while hard evidence remains separate', () => {
  const helpers = slice('function mergeOpusReachSoftTimes(', '\nfunction mergeFreeModelReachEpisodeIntoItem');
  const body = slice('function reachProbeFailureIsSoft(', '\nfunction automaticClaudeReachModel');
  const api = new Function('OPUS_REACH_EXHAUSTIVE', 'OPUS_REACH_SOFT_ROUTE_TTL_MS', 'opusReachRouteKey', `${helpers}\n${body}\nreturn { reachProbeFailureIsSoft, rememberOpusReachSoftProbeBatch, rememberOpusReachProbeBatch, activeOpusReachSoftRouteSet };`)(true, 60000, (r) => r.key);
  const item = {};
  assert.equal(api.rememberOpusReachSoftProbeBatch(item, [
    { route: { key: 'soft-529' }, res: { ok: false, kind: 'server_error' } },
    { route: { key: 'soft-timeout' }, res: { ok: false, kind: 'error' } },
    { route: { key: 'busy' }, res: { ok: false, kind: 'busy' } },
    { route: { key: 'aborted' }, res: { ok: false, kind: 'aborted' } },
    { route: { key: 'hard-invalid' }, res: { ok: false, kind: 'invalid' } }
  ]), 2);
  assert.deepEqual(item.opusReachSoftTriedRoutes.sort(), ['soft-529', 'soft-timeout']);
  assert.deepEqual(item.opusReachTriedRoutes, undefined);
  api.rememberOpusReachProbeBatch(item, [{ key: 'hard-invalid' }]);
  assert.deepEqual(item.opusReachTriedRoutes, ['hard-invalid']);
  assert.deepEqual(item.opusReachSoftTriedRoutes.sort(), ['soft-529', 'soft-timeout']);
  api.rememberOpusReachProbeBatch(item, [{ key: 'soft-529' }]);
  assert.ok(item.opusReachTriedRoutes.includes('soft-529'));
  assert.ok(!item.opusReachSoftTriedRoutes.includes('soft-529'));
});


test('soft evidence expires by TTL while legacy untimestamped evidence is immediately reusable', () => {
  const helpers = slice('function mergeOpusReachSoftTimes(', '\nfunction mergeFreeModelReachEpisodeIntoItem');
  const api = new Function('OPUS_REACH_SOFT_ROUTE_TTL_MS', `${helpers}\nreturn { activeOpusReachSoftRouteSet };`)(60000);
  const now = Date.now();
  const legacy = { opusReachSoftTriedRoutes: ['legacy-route'] };
  assert.deepEqual([...api.activeOpusReachSoftRouteSet(legacy)], []);
  assert.deepEqual(legacy.opusReachSoftTriedRoutes, []);
  const fresh = { opusReachSoftTriedAt: { fresh: now - 1000, expired: now - 61000 } };
  assert.deepEqual([...api.activeOpusReachSoftRouteSet(fresh)], ['fresh']);
  assert.deepEqual(fresh.opusReachSoftTriedAt, { fresh: now - 1000 });
});

test('completed soft cycle clears only temporary evidence and schedules another pass', async () => {
  const body = slice('async function parkAfterFreeModelSoftCycle(', '\nasync function runFreeModelReachThrough');
  const active = new Map();
  const timers = [];
  const persisted = [];
  const progress = [];
  const episode = { generation: 4, softTriedRoutes: ['soft-a', 'soft-b'], softCycle: 2, triedRoutes: ['hard-x'] };
  const item = { opusReachSoftTriedRoutes: ['soft-a', 'soft-b'], opusReachSoftCycle: 2, opusReachTriedRoutes: ['hard-x'], routeApiKey: 'temporary-key' };
  const state = { jobId: 'job', stopping: false, finalizing: true, completed: true, modelRetryAttempts: 1, progressLines: [] };
  active.set('topic', state);
  const fakeSetTimeout = (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; };
  const park = new Function(
    'currentFreeModelReachEpisode','Date','OPUS_REACH_ORIGIN_OUTAGE_RETRY_MS','formatShortDurationMs','appendProgress','persistJobState','editProgressNow','active','setTimeout','clearTimeout','runFreeModelReachThrough','rearmRecoveredModelRetryAfterFailure','console',
    `${body}\nreturn parkAfterFreeModelSoftCycle;`
  )(
    () => ({ episode }), Date, 30000, (ms) => `${ms}ms`, (_s, line) => progress.push(line), (...args) => persisted.push(args), async () => {}, active, fakeSetTimeout, () => {}, async () => {}, () => {}, { warn() {} }
  );
  await park('topic', state, item, {}, {}, { _reachSoftSkipped: 2, _reachHardSkipped: 1, _reachTotalCandidates: 3 });
  assert.deepEqual(item.opusReachTriedRoutes, ['hard-x'], 'hard evidence must survive a soft-cycle reset');
  assert.deepEqual(item.opusReachSoftTriedRoutes, []);
  assert.equal(item.opusReachSoftCycle, 3);
  assert.equal(item.routeApiKey, '');
  assert.deepEqual(episode.triedRoutes, ['hard-x']);
  assert.deepEqual(episode.softTriedRoutes, []);
  assert.equal(episode.softCycle, 3);
  assert.equal(state.finalizing, false);
  assert.equal(state.completed, false);
  assert.equal(state.lastEvent, 'model.provider_outage_wait');
  assert.equal(persisted.length, 1);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms >= 30000);
  assert.match(progress[0], /ни один ключ не объявляю исчерпанным/);
});

test('soft-cycle completion is handled before hard all-path exhaustion', () => {
  const run = slice('async function runOpusReachThrough(', '\nasync function retryModelRateLimitedTurn');
  const softAt = run.indexOf('probeRoutes._reachSoftCycleComplete');
  const hardAt = run.indexOf("giveUp('all_paths_exhausted')");
  assert.ok(softAt >= 0 && hardAt > softAt);
  assert.match(run, /rememberOpusReachSoftProbeBatch\(item, outcome\.results \|\| \[\]\)/);
  assert.doesNotMatch(run, /if \(outcome\.route\) exhaustedRoutes\.push/);
});

test('productive Opus payload clears hard and soft episode evidence', () => {
  const body = slice('function noteClaudeRouteProductiveProgress(', '\nfunction sortClaudeRoutesByReadiness');
  const itemReset = body.indexOf('resetOpusReachExhaustion(state.item)');
  const episodeReset = body.indexOf('resetFreeModelReachEpisodeForRoute(route)');
  assert.ok(itemReset >= 0 && episodeReset > itemReset);
  const resetBody = slice('function resetOpusReachExhaustion(', '\nfunction reachProbeFailureProvesExhaustion');
  assert.match(resetBody, /item\.opusReachTriedRoutes = \[\]/);
  assert.match(resetBody, /item\.opusReachSoftTriedRoutes = \[\]/);
});
