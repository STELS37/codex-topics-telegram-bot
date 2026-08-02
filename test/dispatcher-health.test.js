'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createDispatcherHealthServer } = require('../lib/dispatcher-health');

async function getJson(url) {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

test('health server is unhealthy until recovery marks it ready', async (t) => {
  const health = createDispatcherHealthServer({
    host: '127.0.0.1',
    port: 0,
    maxLagMs: 10_000,
    snapshot: () => ({ activeJobs: 2, queueDepth: 3 }),
    log: { log() {} }
  });
  t.after(() => health.close());
  const address = await health.start();
  const base = `http://127.0.0.1:${address.port}`;

  const before = await getJson(`${base}/healthz`);
  assert.equal(before.status, 503);
  assert.equal(before.body.ready, false);
  assert.deepEqual(before.body.reasons, ['not_ready']);
  assert.equal(before.body.app.activeJobs, 2);

  health.setReady(true);
  const after = await getJson(`${base}/healthz`);
  assert.equal(after.status, 200);
  assert.equal(after.body.status, 'ok');
  assert.equal(after.body.app.queueDepth, 3);
});

test('explicit unhealthy reason fails healthz but keeps livez responsive', async (t) => {
  const health = createDispatcherHealthServer({
    host: '127.0.0.1',
    port: 0,
    snapshot: () => ({ unhealthyReason: 'state_corrupt' }),
    log: { log() {} }
  });
  t.after(() => health.close());
  const address = await health.start();
  health.setReady(true);
  const base = `http://127.0.0.1:${address.port}`;

  const healthz = await getJson(`${base}/healthz`);
  assert.equal(healthz.status, 503);
  assert.ok(healthz.body.reasons.includes('state_corrupt'));

  const livez = await getJson(`${base}/livez`);
  assert.equal(livez.status, 200);
  assert.equal(livez.body.status, 'unhealthy');
});
