'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildProbeProcess,
  classifyProbeFailure,
  mapUpdateDecision,
  preservableOldRoutes
} = require('../tools/opus-pool-parallel');

test('pool probes bypass the OmniRoute wrapper and isolate FreeModel credentials', () => {
  const command = buildProbeProcess('http://127.0.0.1:2001', 'free-key', {
    HOME: '/root',
    PATH: '/usr/local/bin:/usr/bin',
    ANTHROPIC_API_KEY: 'wrong-key',
    ANTHROPIC_BASE_URL: 'https://wrong.example',
    CLAUDE_CODE_OAUTH_TOKEN: 'wrong-oauth'
  });

  assert.equal(command.file, '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
  assert.equal(command.options.env.FREEMODEL_CLAUDE_CODE_API_KEY, 'free-key');
  assert.equal(command.options.env.HTTPS_PROXY, 'http://127.0.0.1:2001');
  assert.equal(command.options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(command.options.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(command.options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

function routes(count) {
  return Array.from({ length: count }, (_, index) => ({ ip: `198.51.100.${index + 1}`, key: `key-${index + 1}` }));
}

test('a mass-failure candidate cannot replace a fresh healthy map', () => {
  const now = Date.now();
  const decision = mapUpdateDecision(
    { generated_at: new Date(now - 60_000).toISOString() },
    routes(20),
    routes(1),
    now,
    { minOldRoutes: 4, minRatio: 0.5, maxOldAgeMs: 12 * 60 * 60 * 1000 }
  );

  assert.equal(decision.write, false);
  assert.equal(decision.reason, 'collapse_guard');
  assert.equal(decision.ratio, 0.05);
});

test('a sufficiently complete candidate replaces the old map', () => {
  const now = Date.now();
  const decision = mapUpdateDecision(
    { generated_at: new Date(now - 60_000).toISOString() },
    routes(20),
    routes(12),
    now,
    { minOldRoutes: 4, minRatio: 0.5, maxOldAgeMs: 12 * 60 * 60 * 1000 }
  );

  assert.equal(decision.write, true);
  assert.equal(decision.reason, 'candidate_accepted');
});

test('zero successful probes never erase the current map', () => {
  const decision = mapUpdateDecision({}, routes(20), [], Date.now());
  assert.equal(decision.write, false);
  assert.equal(decision.reason, 'zero_candidate');
});

test('old sticky pairs are retained only while their IP and key remain usable', () => {
  const oldMap = {
    routes: [
      { ip: '198.51.100.10', endpoint: 'http://127.0.0.1:1001', key: 'key-a', node: 'old-a' },
      { ip: '198.51.100.11', endpoint: 'http://127.0.0.1:1002', key: 'key-b', node: 'old-b' },
      { ip: '198.51.100.12', endpoint: 'http://127.0.0.1:1003', key: 'key-c', node: 'old-c' }
    ]
  };
  const live = [
    { ip: '198.51.100.10', proxy: 'http://127.0.0.1:2001', label: 'live-a' },
    { ip: '198.51.100.11', proxy: 'http://127.0.0.1:2002', label: 'live-b' }
  ];

  const kept = preservableOldRoutes(oldMap, live, ['key-a', 'key-c']);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].key, 'key-a');
  assert.equal(kept[0].endpoint, 'http://127.0.0.1:2001');
  assert.equal(kept[0].node, 'old-a');
});

test('probe failures are aggregated without exposing raw responses', () => {
  assert.equal(classifyProbeFailure(new Error('request timed out'), '', ''), 'timeout');
  assert.equal(classifyProbeFailure(null, 'API Error: 503 overloaded', ''), 'server_error');
  assert.equal(classifyProbeFailure(null, 'API Error: 403 forbidden', ''), 'access');
  assert.equal(classifyProbeFailure(null, '', 'proxy connection reset'), 'proxy_error');
});
