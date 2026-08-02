'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { claudeStallTimeoutMs, ordinaryStallTimeoutMs } = require('../lib/claude-stall-window');

test('ordinary streaming uses the route timeout when no recent thinking heartbeat', () => {
  assert.equal(ordinaryStallTimeoutMs({
    routeStallTimeoutMs: 120000,
    thinkingWindowMs: 300000,
    recentlyThinking: false
  }), 120000);
});

test('a recent thinking heartbeat widens the ordinary window, never narrows it', () => {
  assert.equal(ordinaryStallTimeoutMs({
    routeStallTimeoutMs: 120000,
    thinkingWindowMs: 300000,
    recentlyThinking: true
  }), 300000);
  assert.equal(ordinaryStallTimeoutMs({
    routeStallTimeoutMs: 3600000,
    thinkingWindowMs: 300000,
    recentlyThinking: true
  }), 3600000);
});

test('compaction uses its own budget and is NOT capped by the reasoning window', () => {
  const budget = claudeStallTimeoutMs({
    compactingActive: true,
    compactionStallTimeoutMs: 420000,
    routeStallTimeoutMs: 120000,
    thinkingWindowMs: 300000,
    recentlyThinking: true
  });
  assert.equal(budget, 420000, 'the configured compaction budget must be honoured in full');
});

test('compaction budget also applies when it is stricter than the ordinary window', () => {
  assert.equal(claudeStallTimeoutMs({
    compactingActive: true,
    compactionStallTimeoutMs: 90000,
    routeStallTimeoutMs: 3600000,
    thinkingWindowMs: 3600000,
    recentlyThinking: true
  }), 90000);
});

test('a missing or invalid compaction budget falls back to the ordinary window', () => {
  for (const bad of [0, -1, null, undefined, 'x', NaN]) {
    assert.equal(claudeStallTimeoutMs({
      compactingActive: true,
      compactionStallTimeoutMs: bad,
      routeStallTimeoutMs: 120000,
      thinkingWindowMs: 300000,
      recentlyThinking: true
    }), 300000, `fallback failed for ${String(bad)}`);
  }
});

test('outside compaction the compaction budget is ignored entirely', () => {
  assert.equal(claudeStallTimeoutMs({
    compactingActive: false,
    compactionStallTimeoutMs: 420000,
    routeStallTimeoutMs: 120000,
    thinkingWindowMs: 300000,
    recentlyThinking: false
  }), 120000);
});

test('bot.js no longer caps the compaction budget with Math.min', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.ok(source.includes("require('./lib/claude-stall-window')"), 'stall-window module must be wired in');
  assert.ok(
    !/Math\.min\(normalEffectiveTimeout,\s*CLAUDE_COMPACTION_STALL_TIMEOUT_MS\)/.test(source),
    'the old min() cap must be gone'
  );
  assert.ok(
    /compactionStallTimeoutMs: CLAUDE_COMPACTION_STALL_TIMEOUT_MS/.test(source),
    'the watchdog must pass the configured compaction budget through'
  );
});
