'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFreeModelKeyLeaseManager } = require('../lib/freemodel-key-leases');

const KEY = 'fe_oa_key_lease_test_0001';
const OTHER = 'fe_oa_key_lease_test_0002';

test('one execution owner is allowed and another owner is rejected', () => {
  const leases = createFreeModelKeyLeaseManager();
  assert.equal(leases.reserveExecution(KEY, 'topic-a:job-a'), true);
  assert.equal(leases.reserveExecution(KEY, 'topic-a:job-a'), true);
  assert.equal(leases.reserveExecution(KEY, 'topic-b:job-b'), false);
  assert.equal(leases.isBusy(KEY, 'topic-b:job-b'), true);
  assert.equal(leases.isBusy(KEY, 'topic-a:job-a'), false);
  assert.equal(leases.reserveExecution(OTHER, 'topic-b:job-b'), true);
});

test('probe lease excludes another probe and a physical job', () => {
  const leases = createFreeModelKeyLeaseManager();
  const release = leases.acquireProbe(KEY, 'probe-a');
  assert.equal(typeof release, 'function');
  assert.equal(leases.acquireProbe(KEY, 'probe-b'), null);
  assert.equal(leases.reserveExecution(KEY, 'job-b'), false);
  assert.equal(release(), true);
  assert.equal(leases.reserveExecution(KEY, 'job-b'), true);
  assert.equal(leases.acquireProbe(KEY, 'probe-c'), null);
});

test('busy checks and snapshots never contain raw API keys', () => {
  const leases = createFreeModelKeyLeaseManager();
  leases.reserveExecution(KEY, 'topic-a:job-a', { topicKey: 'topic-a', endpointId: 'cc', proxyTag: '127.0.0.1:25367' });
  const text = JSON.stringify(leases.snapshot());
  assert.equal(text.includes(KEY), false);
  assert.match(text, /"keyId":"[a-f0-9]{12}"/);
});

test('release is owner guarded', () => {
  const leases = createFreeModelKeyLeaseManager();
  leases.reserveExecution(KEY, 'owner-a');
  assert.equal(leases.releaseExecution(KEY, 'owner-b'), false);
  assert.equal(leases.isBusy(KEY, 'owner-b'), true);
  assert.equal(leases.releaseExecution(KEY, 'owner-a'), true);
  assert.equal(leases.isBusy(KEY), false);
});

test('stale and dead-owner leases are pruned', () => {
  let now = 1000;
  const alive = new Set(['alive-owner']);
  const leases = createFreeModelKeyLeaseManager({
    now: () => now,
    maxAgeMs: 5000,
    ownerAlive: (ownerId) => alive.has(ownerId)
  });
  assert.equal(leases.reserveExecution(KEY, 'alive-owner'), true);
  alive.delete('alive-owner');
  assert.equal(leases.reserveExecution(KEY, 'new-owner'), true);
  alive.add('new-owner');
  now += 6000;
  // Age alone cannot steal a live physical execution lease.
  assert.equal(leases.reserveExecution(KEY, 'fresh-owner'), false);
  alive.delete('new-owner');
  assert.equal(leases.reserveExecution(KEY, 'fresh-owner'), true);
});
