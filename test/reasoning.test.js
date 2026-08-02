'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REASONING_OPTIONS,
  claudeEffort,
  codexReasoningEffort
} = require('../lib/reasoning');

test('reasoning menu exposes strongest modes first', () => {
  assert.deepEqual(REASONING_OPTIONS, ['ultra', 'max', 'xhigh', 'high', 'medium', 'low']);
});

test('ultra stays enabled for supported GPT-5.6 models and namespaces', () => {
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.6'), 'ultra');
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.6-sol'), 'ultra');
  assert.equal(codexReasoningEffort('ultra', 'codex/gpt-5.6-terra'), 'ultra');
});

test('ultra safely degrades to each model family maximum', () => {
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.6-luna'), 'max');
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.5'), 'xhigh');
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.4'), 'xhigh');
});

test('max is kept only on GPT-5.6 models', () => {
  assert.equal(codexReasoningEffort('max', 'gpt-5.6-sol'), 'max');
  assert.equal(codexReasoningEffort('max', 'gpt-5.6-luna'), 'max');
  assert.equal(codexReasoningEffort('max', 'gpt-5.4'), 'xhigh');
});

test('third-party GPT gateways stay on their supported xhigh ceiling', () => {
  assert.equal(codexReasoningEffort('ultra', 'gpt-5.6-sol', 'freemodel'), 'xhigh');
  assert.equal(codexReasoningEffort('max', 'gpt-5.6-sol', 'freemodel'), 'xhigh');
  assert.equal(codexReasoningEffort('high', 'gpt-5.6-sol', 'freemodel'), 'high');
});

test('standard and invalid Codex levels are normalized', () => {
  assert.equal(codexReasoningEffort('high', 'gpt-5.4'), 'high');
  assert.equal(codexReasoningEffort('bogus', 'gpt-5.6-sol'), 'xhigh');
  assert.equal(codexReasoningEffort('', 'gpt-5.6-sol', 'openai', 'ultra'), 'ultra');
});

test('Claude maps ultra to max without accepting invalid values', () => {
  assert.equal(claudeEffort('ultra'), 'max');
  assert.equal(claudeEffort('max'), 'max');
  assert.equal(claudeEffort('high'), 'high');
  assert.equal(claudeEffort('bogus'), 'xhigh');
});
