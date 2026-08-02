'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionIdFromPath, technicalRunStem } = require('../tools/context-storage-cleanup');

test('technical run artifacts share one protected job stem', () => {
  const file = '-1001234567890_103061-20260728-121845464-ad17d76f.prompt.txt';
  assert.equal(technicalRunStem(file), '-1001234567890_103061-20260728-121845464-ad17d76f');
  assert.equal(technicalRunStem('GREEN_CHAT_RELEASE_PLAN.md'), '');
});

test('native session id is extracted from nested Codex and Claude paths', () => {
  const id = '019fa894-2e11-75a1-bf9d-c0fe5f2e38cc';
  assert.equal(sessionIdFromPath(`/root/.codex/sessions/2026/07/rollout-${id}.jsonl`), id);
  assert.equal(sessionIdFromPath(`/root/.claude/projects/x/${id}.jsonl`), id);
});
