'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { progressModeLines } = require('../lib/progress-mode');

test('Auto OFF clearly describes one current turn and no next autonomous turn', () => {
  const lines = progressModeLines({ autoEnabled: false });
  assert.match(lines.join('\n'), /Auto выключено/);
  assert.match(lines.join('\n'), /один текущий ход/);
  assert.match(lines.join('\n'), /новый автономный ход не запускается/);
});

test('technical retry with Auto OFF is labeled as the same unfinished turn', () => {
  const lines = progressModeLines({ autoEnabled: false, retryingCurrentTurn: true });
  assert.match(lines.join('\n'), /тот же незавершённый ход/);
  assert.match(lines.join('\n'), /после непустого финального ответа бот остановится/i);
});

test('compaction recovery is explicitly not a new autonomous turn', () => {
  const lines = progressModeLines({ autoEnabled: false, compactionRecovery: true });
  assert.match(lines.join('\n'), /тот же пользовательский ход/);
  assert.match(lines.join('\n'), /задача и накопленный прогресс сохранены/);
  assert.match(lines.join('\n'), /новый автономный ход не создаётся/);
});

test('managed Auto campaign exposes its verified completion gate', () => {
  const lines = progressModeLines({ autoEnabled: true, managedCampaign: true, perpetual: false });
  assert.match(lines.join('\n'), /Auto включено/);
  assert.match(lines.join('\n'), /COMPLETE/);
  assert.match(lines.join('\n'), /проверка требований/);
});


test('perpetual Auto reports that verified completion starts another improvement cycle', () => {
  const lines = progressModeLines({ autoEnabled: true, managedCampaign: true, perpetual: true });
  assert.match(lines.join('\n'), /Конец текущего цикла/);
  assert.match(lines.join('\n'), /автоматически начнётся новый цикл улучшений/);
});
