'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const start = source.indexOf('function selectFreeClaudeRouteBeforePaidRetry(');
const end = source.indexOf('\nfunction getCodexRoute(', start);
assert.ok(start >= 0 && end > start, 'paid Opus retry helper missing');
const body = source.slice(start, end);
const select = new Function(
  'isFableModel', 'isPriorityClaudeKey', 'isFreeModelClaudeRoute', 'isRouteCoolingDown',
  `${body}\nreturn selectFreeClaudeRouteBeforePaidRetry;`
)(
  (model) => model === 'claude-fable-5',
  (key) => String(key || '').startsWith('paid-'),
  (route) => route && route.family === 'freemodel-claude',
  (route) => Boolean(route && route.cooling)
);

test('Opus technical retry drains from paid FreeModel to a ready free key', () => {
  const paid = { apiKey: 'paid-a', family: 'freemodel-claude' };
  const free = { apiKey: 'free-a', family: 'freemodel-claude', index: 0 };
  assert.equal(select([paid, free], {
    modelRetryAttempts: 1,
    codexRouteModel: 'claude-opus-5',
    routeApiKey: 'paid-a'
  }), free);
});

test('Opus compaction recovery also drains from paid key', () => {
  const free = { apiKey: 'free-a', family: 'freemodel-claude' };
  assert.equal(select([free], {
    compactionSessionResetRetryPending: true,
    codexRouteModel: 'claude-opus-5',
    routeApiKey: 'paid-a'
  }), free);
});

test('Fable keeps its paid primary route', () => {
  const free = { apiKey: 'free-a', family: 'freemodel-claude' };
  assert.equal(select([free], {
    modelRetryAttempts: 1,
    codexRouteModel: 'claude-fable-5',
    routeApiKey: 'paid-a'
  }), null);
});

test('paid route remains available when every free route is cooling', () => {
  const free = { apiKey: 'free-a', family: 'freemodel-claude', cooling: true };
  assert.equal(select([free], {
    modelRetryAttempts: 1,
    codexRouteModel: 'claude-opus-5',
    routeApiKey: 'paid-a'
  }), null);
});

test('fresh Opus turn is not rewritten by retry-only drain', () => {
  const free = { apiKey: 'free-a', family: 'freemodel-claude' };
  assert.equal(select([free], {
    modelRetryAttempts: 0,
    codexRouteModel: 'claude-opus-5',
    routeApiKey: 'paid-a'
  }), null);
});
