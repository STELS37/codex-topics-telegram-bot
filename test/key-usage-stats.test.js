'use strict';

// Долговременный журнал использования ключей (key usage ledger).
// Проверяем главное отличие от claude-key-success.json: журнал РАЗДЕЛЯЕТ
// «ключ ответил на прозвон» и «ключ довёл до конца реальный запрос», и по этому
// различию помечает балласт — ключи, которые формально живы, но пользы не дают.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in bot.js`);
  const end = nextMarker ? source.indexOf(nextMarker, start) : -1;
  return source.slice(start, end > start ? end : undefined);
}

const DAY_MS = 24 * 60 * 60 * 1000;

function buildUsageHarness({ staleDays = 7 } = {}) {
  const keyUsageStats = { startedAt: Date.now(), keys: {} };
  const saves = [];
  const helpers = new Function(
    'keyUsageStats',
    'KEY_USAGE_STATS_ENABLED',
    'KEY_USAGE_STALE_MS',
    'KEY_USAGE_REASON_MAX',
    'oneLine',
    'scheduleKeyUsageSave',
    `${functionSource('keyUsageRecord', '\n// Единая точка учёта')}
${functionSource('noteKeyUsage', '\n// Старт:')}
${functionSource('classifyKeyUsage', '\nconst KEY_USAGE_CLASS_LABELS')}
return { keyUsageRecord, noteKeyUsage, classifyKeyUsage };`
  )(
    keyUsageStats,
    true,
    staleDays * DAY_MS,
    120,
    (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max),
    () => saves.push(Date.now())
  );
  return { keyUsageStats, saves, helpers };
}

const ROUTE = {
  apiKey: 'fe_oa_usage-ledger-key-abcdef123456',
  label: 'FreeModel резерв #7',
  aiProvider: 'freemodel-claude',
  model: 'claude-opus-4-8'
};
const ROUTE_ID = ROUTE.apiKey.slice(-12);

test('runtime and probe successes are counted separately', () => {
  const { keyUsageStats, helpers, saves } = buildUsageHarness();
  helpers.noteKeyUsage(ROUTE, 'probe_ok', { source: 'prestart' });
  helpers.noteKeyUsage(ROUTE, 'probe_ok', { source: 'prestart' });
  helpers.noteKeyUsage(ROUTE, 'runtime_ok', { source: 'finalize' });

  const rec = keyUsageStats.keys[ROUTE_ID];
  assert.ok(rec, 'запись создаётся по последним 12 символам ключа');
  assert.equal(rec.probeOkCount, 2);
  assert.equal(rec.runtimeOkCount, 1);
  assert.ok(rec.lastProbeOkAt > 0 && rec.lastRuntimeOkAt > 0);
  assert.equal(rec.label, ROUTE.label);
  assert.equal(rec.provider, 'freemodel-claude');
  assert.ok(saves.length >= 3, 'каждое событие планирует сохранение журнала');
});

test('failures are counted by kind and keep a one-line reason', () => {
  const { keyUsageStats, helpers } = buildUsageHarness();
  helpers.noteKeyUsage(ROUTE, 'fail', { kind: 'server_error', reason: 'HTTP 503\n  upstream' });
  helpers.noteKeyUsage(ROUTE, 'fail', { kind: 'server_error', reason: 'HTTP 503' });
  helpers.noteKeyUsage(ROUTE, 'fail', { kind: 'invalid', reason: 'HTTP 401' });

  const rec = keyUsageStats.keys[ROUTE_ID];
  assert.equal(rec.failCount, 3);
  assert.deepEqual(rec.byKind, { server_error: 2, invalid: 1 });
  assert.equal(rec.lastFailKind, 'invalid');
  assert.equal(rec.lastFailReason, 'HTTP 401');
  assert.ok(!/\n/.test(rec.lastFailReason));
});

test('a key with fresh probes but no real turn is classified as ballast', () => {
  const { helpers } = buildUsageHarness();
  const now = Date.now();
  const probeOnly = { lastProbeOkAt: now - 60_000, probeOkCount: 40, lastAttemptAt: now - 60_000 };
  assert.equal(helpers.classifyKeyUsage(probeOnly, now), 'probe_only');
});

test('real work inside the window wins over any probe history', () => {
  const { helpers } = buildUsageHarness();
  const now = Date.now();
  const working = { lastRuntimeOkAt: now - 2 * DAY_MS, lastProbeOkAt: now - 30 * DAY_MS };
  assert.equal(helpers.classifyKeyUsage(working, now), 'working');
});

test('a key that worked long ago becomes stale_worker, not working', () => {
  const { helpers } = buildUsageHarness();
  const now = Date.now();
  const stale = { lastRuntimeOkAt: now - 9 * DAY_MS, lastProbeOkAt: now - 60_000 };
  assert.equal(helpers.classifyKeyUsage(stale, now), 'stale_worker');
});

test('only-failing and never-tried keys are distinguished', () => {
  const { helpers } = buildUsageHarness();
  const now = Date.now();
  assert.equal(helpers.classifyKeyUsage({ failCount: 5, lastFailAt: now - 1000 }, now), 'failing_only');
  assert.equal(helpers.classifyKeyUsage(null, now), 'never_tried');
  assert.equal(helpers.classifyKeyUsage({ poolSinceAt: now - 3 * DAY_MS }, now), 'never_tried');
});

test('markRouteSuccess feeds the ledger with runtime vs probe, markRouteFailure with fail', () => {
  const success = source.slice(source.indexOf('function markRouteSuccess('), source.indexOf('\nfunction isRouteCoolingDown'));
  assert.match(success, /noteKeyUsage\(route, isClaudeRuntimeSuccessSource\(source\) \? 'runtime_ok' : 'probe_ok'/);
  const failure = source.slice(source.indexOf('function markRouteFailure('), source.indexOf('\nfunction markRouteSuccess'));
  assert.match(failure, /noteKeyUsage\(route, 'fail'/);
});

test('the ledger is synced with the pool on startup and flushed on shutdown', () => {
  assert.match(source, /syncKeyUsageStatsWithPool\('startup'\)/);
  assert.match(source, /flushKeyUsageStats\(\)/);
});
