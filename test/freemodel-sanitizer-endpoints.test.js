'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveUpstream, UPSTREAMS } = require('../tools/freemodel-sanitizer');

test('sanitizer upstream selector allows only the three production GPT endpoints', () => {
  assert.deepEqual([...UPSTREAMS.keys()], ['api', 'vip-sg', 'api-t2-sg']);
  assert.equal(resolveUpstream('').upstream.hostname, 'api.freemodel.dev');
  assert.equal(resolveUpstream('api').upstream.hostname, 'api.freemodel.dev');
  assert.equal(resolveUpstream('vip-sg').upstream.hostname, 'vip-sg.freemodel.dev');
  assert.equal(resolveUpstream('api-t2-sg').upstream.hostname, 'api-t2-sg.freemodel.dev');
});

test('sanitizer refuses WorkBuddy and arbitrary URLs', () => {
  assert.equal(resolveUpstream('work'), null);
  assert.equal(resolveUpstream('https://example.com'), null);
  assert.equal(resolveUpstream('127.0.0.1'), null);
});
