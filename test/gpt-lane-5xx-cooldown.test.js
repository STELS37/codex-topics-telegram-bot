'use strict';

// GPT line: short per-LANE (key + egress) cooldown after a FreeModel container 503.
// The harness follows the project style: slice the real functions out of bot.js and run
// them with injected dependencies, so the test always checks the shipped source.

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

const COOL_MS = 5 * 60 * 1000;
const MAX_MS = 30 * 60 * 1000;

function buildHarness(opts = {}) {
  const body = slice('function freeModelGptLaneId(', '\nfunction recordClaudeProviderServerError(');
  const clock = { t: 1_000_000 };
  const fakeDate = { now: () => clock.t };
  const api = new Function(
    'Date',
    'GPT_LANE_5XX_COOL_ENABLED',
    'GPT_LANE_5XX_COOL_MS',
    'GPT_LANE_5XX_COOL_MAX_MS',
    'GPT_LANE_5XX_MEMORY_MS',
    'GPT_LANE_5XX_PEER_OK_WINDOW_MS',
    'GPT_LANE_5XX_MAX_ACTIVE',
    'freeModelGptLaneCooldown',
    'freeModelGptLastAnySuccessAt',
    'isFreeModelGptRoute',
    'reachProxyTag',
    'maskKey',
    'oneLine',
    `${body}\nreturn {
      freeModelGptLaneId,
      freeModelGptLaneLabel,
      activeFreeModelGptLaneCooldowns,
      isFreeModelGptLaneCoolingDown,
      noteFreeModelGptLaneServerError,
      noteFreeModelGptLaneSuccess
    };`
  )(
    fakeDate,
    opts.enabled === undefined ? true : opts.enabled,
    COOL_MS,
    MAX_MS,
    2 * MAX_MS,
    15 * 60 * 1000,
    opts.maxActive === undefined ? 12 : opts.maxActive,
    new Map(),
    0,
    (route) => Boolean(route && route.gpt),
    (proxyUrl) => (proxyUrl ? String(proxyUrl).replace('http://127.0.0.1:', 'p') : 'direct'),
    (key) => `${String(key).slice(0, 6)}…${String(key).slice(-4)}`,
    (text, max) => String(text || '').slice(0, max)
  );
  return { api, clock };
}

const laneA = { gpt: true, apiKey: 'fe_oa_key_aaaaaaaaaaaa', proxyUrl: 'http://127.0.0.1:25302' };
const laneB = { gpt: true, apiKey: 'fe_oa_key_aaaaaaaaaaaa', proxyUrl: 'http://127.0.0.1:25303' };
const laneDirect = { gpt: true, apiKey: 'fe_oa_key_aaaaaaaaaaaa', proxyUrl: '' };
const claudeRoute = { gpt: false, apiKey: 'fe_oa_key_aaaaaaaaaaaa', proxyUrl: 'http://127.0.0.1:25302' };

test('a lane is key+egress, so one wedged egress never benches the whole key', () => {
  const { api } = buildHarness();
  assert.notEqual(api.freeModelGptLaneId(laneA), api.freeModelGptLaneId(laneB));
  assert.notEqual(api.freeModelGptLaneId(laneA), api.freeModelGptLaneId(laneDirect));
  api.noteFreeModelGptLaneSuccess(laneB); // arms the peer-health signal
  assert.equal(api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503').cooled, true);
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneA), true);
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneB), false);
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneDirect), false);
});

test('provider-wide outage stays inert: without a recent success nothing is cooled', () => {
  const { api, clock } = buildHarness();
  const first = api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503');
  assert.equal(first.tracked, true);
  assert.equal(first.peerHealthy, false);
  assert.equal(first.cooled, false);
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneA), false);

  // A success far in the past must not re-arm the feature either.
  api.noteFreeModelGptLaneSuccess(laneB);
  clock.t += 16 * 60 * 1000;
  assert.equal(api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503').cooled, false);
});

test('repeat offences grow the hold and stop at the configured ceiling', () => {
  const { api, clock } = buildHarness();
  api.noteFreeModelGptLaneSuccess(laneB);
  const first = api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503');
  assert.equal(first.holdMs, COOL_MS);

  clock.t += COOL_MS + 1;
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneA), false, 'hold must expire on its own');
  api.noteFreeModelGptLaneSuccess(laneB);
  const second = api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503');
  assert.equal(second.holdMs, 2 * COOL_MS);

  let last = second;
  for (let i = 0; i < 8; i += 1) {
    clock.t += last.holdMs + 1;
    api.noteFreeModelGptLaneSuccess(laneB);
    last = api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503');
  }
  assert.equal(last.holdMs, MAX_MS, 'growth is capped, the lane is never parked forever');
});

test('a storm can never bench more than the cap, so the rotator keeps live lanes', () => {
  const { api } = buildHarness({ maxActive: 3 });
  api.noteFreeModelGptLaneSuccess(laneDirect);
  const lanes = [];
  for (let i = 0; i < 6; i += 1) {
    lanes.push({ gpt: true, apiKey: 'fe_oa_key_aaaaaaaaaaaa', proxyUrl: `http://127.0.0.1:2530${i}` });
  }
  const results = lanes.map((lane) => api.noteFreeModelGptLaneServerError(lane, lane.proxyUrl, '503'));
  assert.equal(results.filter((r) => r.cooled).length, 3);
  assert.equal(results.filter((r) => r.atCap).length, 3);
  assert.equal(api.activeFreeModelGptLaneCooldowns(), 3);
  // Lanes refused by the cap stay fully first-class candidates.
  assert.equal(api.isFreeModelGptLaneCoolingDown(lanes[5]), false);
});

test('a completed turn clears the lane immediately', () => {
  const { api } = buildHarness();
  api.noteFreeModelGptLaneSuccess(laneB);
  api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503');
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneA), true);
  assert.equal(api.noteFreeModelGptLaneSuccess(laneA, laneA.proxyUrl), true);
  assert.equal(api.isFreeModelGptLaneCoolingDown(laneA), false);
});

test('the feature touches only FreeModel GPT routes and can be switched off', () => {
  const { api } = buildHarness();
  api.noteFreeModelGptLaneSuccess(laneB);
  assert.equal(api.noteFreeModelGptLaneServerError(claudeRoute, claudeRoute.proxyUrl, '503').tracked, false);
  assert.equal(api.isFreeModelGptLaneCoolingDown(claudeRoute), false);

  const off = buildHarness({ enabled: false });
  off.api.noteFreeModelGptLaneSuccess(laneB);
  assert.equal(off.api.noteFreeModelGptLaneServerError(laneA, laneA.proxyUrl, '503').tracked, false);
  assert.equal(off.api.isFreeModelGptLaneCoolingDown(laneA), false);
});

test('lane labels never leak a raw key', () => {
  const { api } = buildHarness();
  const label = api.freeModelGptLaneLabel(laneA, laneA.proxyUrl);
  assert.equal(label.includes('aaaaaaaaaaaa'), false);
  assert.equal(label.includes('@p25302'), true);
});

test('the cooldown is wired into routing and stays a SOFT hold', () => {
  const cooling = slice('function isRouteCoolingDown(', '\n// --- Long-term blacklist');
  assert.match(cooling, /isFreeModelGptLaneCoolingDown\(route\)/);

  // Soft by construction: no route-health entry is written, so hard-hold checks
  // (which drive the "everything is closed" verdict) must not see lane cooldowns.
  const hardHold = slice('function routeHasHardActiveHold(', '\nfunction ');
  assert.equal(hardHold.includes('isFreeModelGptLaneCoolingDown'), false);

  // The 503 handler feeds the lane recorder, the success path clears it.
  assert.match(source, /kind === 'server_error' && state\.engine !== ENGINE_CLAUDE && isFreeModelGptRoute\(routeRef\)/);
  assert.match(source, /noteFreeModelGptLaneServerError\(routeRef, laneProxyUrl, reason\)/);
  assert.match(source, /noteFreeModelGptLaneSuccess\(successRoute, item\.activeProxyUrl \|\| ''\)/);
});
