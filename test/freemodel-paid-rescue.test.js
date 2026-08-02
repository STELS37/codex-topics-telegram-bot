'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const start = source.indexOf('function pickFreeModelReachBatch(');
const end = source.indexOf('\nasync function spreadReachRoutesAcrossFreeIps(', start);
assert.ok(start >= 0 && end > start, 'reach picker missing');
const body = source.slice(start, end);
const pick = new Function(
  'parsePositiveInteger', 'OPUS_REACH_MAX_PROBES', 'reachRouteEgressTag', 'OPUS_REACH_POOL_SAMPLE',
  `${body}\nreturn pickFreeModelReachBatch;`
)(
  (value, fallback) => Math.max(1, Math.floor(Number(value || fallback))),
  6,
  (route) => route.egress || 'direct',
  4
);
const route = (id, egress = id) => ({ apiKey: `key-${id}`, egress, _reachFamily: 'freemodel' });

test('ordinary Opus batch keeps paid keys behind available free routes', () => {
  const paid = [route('paid-a')];
  const free = [route('free-a'), route('free-b')];
  const result = pick({ priority: paid, pool: free, reserves: [], cool: [] }, {
    priorityLast: true,
    maxProbes: 2
  });
  assert.deepEqual(result.map((r) => r.apiKey), ['key-free-a', 'key-free-b']);
});

test('confirmed outage rescue admits exactly one rotating paid key', () => {
  const paid = [route('paid-a'), route('paid-b'), route('paid-c')];
  const free = [route('free-a'), route('free-b'), route('free-c')];
  const result = pick({ priority: paid, pool: free, reserves: [], cool: [] }, {
    priorityLast: true,
    priorityRescue: true,
    priorityRescueOffset: 1,
    maxProbes: 4
  });
  const paidPicked = result.filter((r) => r.apiKey.startsWith('key-paid'));
  assert.equal(paidPicked.length, 1);
  assert.equal(paidPicked[0].apiKey, 'key-paid-b');
  assert.ok(result.some((r) => r.apiKey.startsWith('key-free')));
});

test('paid rescue still works with a one-slot batch', () => {
  const result = pick({ priority: [route('paid-a')], pool: [route('free-a')], reserves: [], cool: [] }, {
    priorityLast: true,
    priorityRescue: true,
    maxProbes: 1
  });
  assert.deepEqual(result.map((r) => r.apiKey), ['key-paid-a']);
});

test('Fable/non-priority-last behavior remains unchanged', () => {
  const result = pick({ priority: [route('paid-a')], pool: [route('free-a')], reserves: [], cool: [] }, {
    priorityLast: false,
    maxProbes: 2
  });
  assert.equal(result[0].apiKey, 'key-paid-a');
});
