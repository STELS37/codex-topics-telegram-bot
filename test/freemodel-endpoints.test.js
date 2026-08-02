'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ENDPOINTS,
  emptyStore,
  keyId,
  endpointById,
  endpointRouteIdentity,
  endpointEligibility,
  endpointPaused,
  rankEndpoints,
  recordOutcome,
  failureScope,
  reconcileSuccessfulCredentialHealth,
  mergeAuditReport
} = require('../lib/freemodel-endpoints');

const KEY = 'fe_oa_test_endpoint_key_000001';

test('endpoint catalog contains all advertised routes while WorkBuddy stays client-gated', () => {
  assert.deepEqual(ENDPOINTS.claude.map((x) => x.id), ['cc', 'api-cc', 'cc-t2']);
  assert.deepEqual(ENDPOINTS.gpt.map((x) => x.id), ['api', 'vip-sg', 'api-t2-sg', 'work']);
  assert.equal(endpointById('gpt', 'work').productionEligible, false);
  assert.equal(rankEndpoints(emptyStore(), KEY, 'gpt').some((x) => x.endpoint.id === 'work'), false);
});

test('Tier0 is always eligible and elevated endpoints require measured capability', () => {
  let store = emptyStore();
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'api')), 'eligible');
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'vip-sg')), 'unknown');
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'vip-sg'), { assumeTier1: true }), 'bootstrap');
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'vip-sg', ok: true, durationMs: 4200, at: 1000 });
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'vip-sg'), { now: 2000 }), 'eligible');
});

test('tier rejection disables only that endpoint and never the key', () => {
  let store = emptyStore();
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'api-t2-sg', kind: 'tier2_required', status: 403, at: 1000 });
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'api-t2-sg'), { now: 2000 }), 'ineligible');
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'api'), { now: 2000 }), 'eligible');
  assert.equal(failureScope({ apiKey: KEY, freeModelEndpointFamily: 'gpt', freeModelEndpointId: 'api-t2-sg' }, 'invalid'), 'endpoint');
  assert.equal(failureScope({ apiKey: KEY, freeModelEndpointFamily: 'gpt', freeModelEndpointId: 'api-t2-sg' }, 'rate_limit'), 'endpoint');
});

test('Tier0 rate limits stay endpoint-scoped while confirmed invalid/dead can be global', () => {
  const api = { apiKey: KEY, freeModelEndpointFamily: 'gpt', freeModelEndpointId: 'api' };
  assert.equal(failureScope(api, 'rate_limit'), 'endpoint');
  assert.equal(failureScope(api, 'invalid'), 'key-global');
  assert.equal(failureScope(api, 'dead'), 'key-global');
  assert.equal(failureScope(api, 'server_error'), 'endpoint');
});

test('latency ranking prefers the fastest measured compatible endpoint', () => {
  let store = emptyStore();
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'api', ok: true, durationMs: 9000, at: 1000 });
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'vip-sg', ok: true, durationMs: 5000, at: 1000 });
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'api-t2-sg', ok: true, durationMs: 4200, at: 1000 });
  assert.deepEqual(rankEndpoints(store, KEY, 'gpt', { now: 2000 }).map((x) => x.endpoint.id), ['api-t2-sg', 'vip-sg', 'api']);
});

test('three distinct-key endpoint failures trip only the endpoint breaker', () => {
  let store = emptyStore();
  for (let i = 0; i < 3; i += 1) {
    store = recordOutcome(store, {
      apiKey: `${KEY}-${i}`,
      family: 'gpt', endpointId: 'vip-sg', kind: 'server_error', at: 1000 + i
    });
  }
  assert.equal(endpointPaused(store, endpointById('gpt', 'vip-sg'), 2000), true);
  assert.equal(endpointPaused(store, endpointById('gpt', 'api'), 2000), false);
  assert.deepEqual(rankEndpoints(store, KEY, 'gpt', { now: 2000 }).map((x) => x.endpoint.id), ['api']);
});

test('a successful request immediately clears the endpoint breaker', () => {
  let store = emptyStore();
  for (let i = 0; i < 3; i += 1) {
    store = recordOutcome(store, { apiKey: `${KEY}-breaker-${i}`, family: 'gpt', endpointId: 'vip-sg', kind: 'server_error', at: 1000 + i });
  }
  assert.equal(endpointPaused(store, endpointById('gpt', 'vip-sg'), 2000), true);
  store = recordOutcome(store, { apiKey: KEY, family: 'gpt', endpointId: 'vip-sg', ok: true, durationMs: 4000, at: 3000 });
  assert.equal(endpointPaused(store, endpointById('gpt', 'vip-sg'), 3001), false);
});

test('unknown manually paid Tier1 can bootstrap before Tier0 without enabling unknown Tier2', () => {
  const ranked = rankEndpoints(emptyStore(), KEY, 'claude', { assumeTier1: true, now: 1000 });
  assert.deepEqual(ranked.map((row) => row.endpoint.id), ['api-cc', 'cc']);
});

test('same key on different endpoints has a distinct route identity', () => {
  assert.notEqual(
    endpointRouteIdentity({ apiKey: KEY, freeModelEndpointFamily: 'gpt', freeModelEndpointId: 'api' }),
    endpointRouteIdentity({ apiKey: KEY, freeModelEndpointFamily: 'gpt', freeModelEndpointId: 'vip-sg' })
  );
});

test('successful endpoint auth revives only global credential loss and preserves endpoint-scoped holds', () => {
  const tail = KEY.slice(-12);
  const blacklist = { [tail]: { reason: 'invalid_key' }, other: { reason: 'dead_key_disabled' } };
  const health = {
    [tail]: { kind: 'rate_limit', scope: 'freemodel:global' },
    scoped1: { kind: 'invalid', keyId: tail, scope: 'freemodel:global' },
    scoped2: { kind: 'rate_limit', keyId: tail, scope: 'freemodel:gpt' },
    scoped3: { kind: 'server_error', keyId: tail, scope: 'freemodel:claude' }
  };
  const result = reconcileSuccessfulCredentialHealth(blacklist, health, [KEY]);
  assert.equal(result.blacklistRemoved, 1);
  assert.equal(result.globalHealthRemoved, 2);
  assert.equal(result.keyBlacklist[tail], undefined);
  assert.ok(result.keyBlacklist.other);
  assert.equal(result.routeHealth[tail], undefined);
  assert.equal(result.routeHealth.scoped1, undefined);
  assert.ok(result.routeHealth.scoped2);
  assert.ok(result.routeHealth.scoped3);
});

test('audit merge records compatibility without persisting raw keys', () => {
  const id = keyId(KEY);
  const report = {
    createdAt: '2026-07-29T07:00:00.000Z',
    selectedKeys: [{ id, keyClass: 'ordinary' }],
    rows: [
      { family: 'openai', endpoint: 'vip-sg', keyId: id, ok: true, kind: 'ok', status: 200, totalMs: 5100 },
      { family: 'openai', endpoint: 'api-t2-sg', keyId: id, ok: false, kind: 'tier2_required', status: 403, totalMs: 500 }
    ]
  };
  const store = mergeAuditReport(emptyStore(), report, { resolveKey: (value) => value === id ? KEY : '' });
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'vip-sg'), { now: Date.parse(report.createdAt) + 1 }), 'eligible');
  assert.equal(endpointEligibility(store, KEY, endpointById('gpt', 'api-t2-sg'), { now: Date.parse(report.createdAt) + 1 }), 'ineligible');
  assert.equal(JSON.stringify(store).includes(KEY), false);
});
