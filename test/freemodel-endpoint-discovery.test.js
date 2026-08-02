'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyStore, recordOutcome, keyId } = require('../lib/freemodel-endpoints');
const { DISCOVERY_ENDPOINTS, discoveryNeed, selectDiscoveryKeyIds } = require('../lib/freemodel-endpoint-discovery');

const A = 'fe_oa_discovery_a';
const B = 'fe_oa_discovery_b';

test('discovery covers only elevated production endpoints and excludes WorkBuddy', () => {
  assert.deepEqual(DISCOVERY_ENDPOINTS, [
    ['claude', 'api-cc'], ['claude', 'cc-t2'], ['gpt', 'vip-sg'], ['gpt', 'api-t2-sg']
  ]);
  assert.equal(DISCOVERY_ENDPOINTS.flat().includes('work'), false);
});

test('unknown and expired endpoint capabilities are selected while fresh results are skipped', () => {
  let store = emptyStore();
  assert.equal(discoveryNeed(store, A, 2000).length, 4);
  for (const [family, endpointId] of DISCOVERY_ENDPOINTS) {
    store = recordOutcome(store, { apiKey: A, family, endpointId, ok: true, durationMs: 1000, at: 1000 });
  }
  assert.equal(discoveryNeed(store, A, 2000).length, 0);
  assert.equal(discoveryNeed(store, A, 40 * 24 * 60 * 60 * 1000).length, 4);
});

test('selection excludes keys owned by active or durable bot jobs', () => {
  const selected = selectDiscoveryKeyIds(emptyStore(), [A, B], {}, {
    batchSize: 8,
    now: 2000,
    excludeKeyIds: [keyId(A)]
  });
  assert.deepEqual(selected.map((row) => row.id), [keyId(B)]);
});

test('selection prioritizes most unknown and least recently attempted keys without raw key output', () => {
  let store = emptyStore();
  store = recordOutcome(store, { apiKey: A, family: 'gpt', endpointId: 'vip-sg', kind: 'tier1_required', at: 1000 });
  const state = { keys: { [keyId(B)]: { lastAttemptAt: 5000 } } };
  const selected = selectDiscoveryKeyIds(store, [A, B], state, { batchSize: 2, now: 2000 });
  assert.deepEqual(selected.map((x) => x.id), [keyId(B), keyId(A)]);
  assert.equal(JSON.stringify(selected).includes(A), false);
  assert.equal(JSON.stringify(selected).includes(B), false);
});
