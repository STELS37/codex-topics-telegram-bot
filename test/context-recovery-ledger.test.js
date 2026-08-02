'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractRecoveryItems,
  filterRecoveryItemsForTask,
  mergeContextRecoveryLedger,
  normalizedRecoveryItem,
  sanitizeRecoveryItem,
  selectLedgerItems
} = require('../lib/context-recovery-ledger');

function summary(...items) {
  return {
    text: [
      'Automatic compact context from retired Claude Code session:',
      '- Source session: test',
      '',
      'Relevant continuation context:',
      ...items.map((item) => `- ${item}`)
    ].join('\n'),
    itemCount: items.length
  };
}

test('recovery item normalization ignores timestamps and volatile session ids', () => {
  const first = normalizedRecoveryItem('2026-07-28 08:54 Claude: Исправил session 11111111-1111-1111-1111-111111111111');
  const second = normalizedRecoveryItem('2026-07-28 09:10 Claude: Исправил session 22222222-2222-2222-2222-222222222222');
  assert.equal(first, second);
});

test('summary parser extracts only continuation items, not metadata headers', () => {
  assert.deepEqual(
    extractRecoveryItems(summary('Пользователь: сделать обмен файлами', 'Claude: начал работу')),
    ['Пользователь: сделать обмен файлами', 'Claude: начал работу']
  );
});

test('ledger sanitizer strips nested control notices and binary provider garbage', () => {
  assert.equal(
    sanitizeRecoveryItem('2026-07-28 08:47 Пользователь: улучшить файлы Telegram bot context notice: retired session'),
    '2026-07-28 08:47 Пользователь: улучшить файлы'
  );
  assert.equal(sanitizeRecoveryItem('Failed to authenticate � � � � binary'), '');
  assert.equal(sanitizeRecoveryItem('No response requested.'), '');

  assert.equal(
    sanitizeRecoveryItem('Результат инструмента: код выше User message: повтор исходной задачи'),
    'Результат инструмента: код выше'
  );
});

test('ledger sanitizer drops repeated plan-resume preambles but keeps concrete findings', () => {
  assert.equal(
    sanitizeRecoveryItem("I'll read the working plan file first to see exactly which checklist item is next."),
    ''
  );
  assert.equal(
    sanitizeRecoveryItem('Продолжаю кампанию 2. В дереве есть незакоммиченные правки стенда T102–T103 — читаю их целиком.'),
    ''
  );
  assert.equal(
    sanitizeRecoveryItem('Продолжаю кампанию 2: нашёл причину в retireClaudeSessionAfterCompactionStall() и исправил цикл.'),
    'Продолжаю кампанию 2: нашёл причину в retireClaudeSessionAfterCompactionStall() и исправил цикл.'
  );
});

test('task filter drops pre-turn history and the duplicated current user request', () => {
  const item = {
    createdAt: '2026-07-28T08:00:00Z',
    messageText: 'Реши вопрос с обменом файлов'
  };
  assert.deepEqual(
    filterRecoveryItemsForTask([
      '2026-07-28 07:55 Claude: завершил старую задачу',
      '2026-07-28 08:00 Пользователь: Реши вопрос с обменом файлов',
      '2026-07-28 08:01 Claude: нашёл обработчик вложений'
    ], item),
    ['2026-07-28 08:01 Claude: нашёл обработчик вложений']
  );
});

test('ledger accumulates unique context across retired sessions without nesting prompts', () => {
  const item = { prompt: 'ORIGINAL REQUEST' };
  const first = mergeContextRecoveryLedger(item, summary(
    'Пользователь: улучшить обмен файлами',
    'Claude: нашёл обработчик входящих вложений',
    'Действие: открыл downloadAttachments'
  ), { sessionId: 'session-a', reason: 'compaction_stall', at: '2026-07-28T08:00:00Z' });

  const second = mergeContextRecoveryLedger(item, summary(
    '2026-07-28 08:30 Claude: нашёл обработчик входящих вложений',
    'Claude: реализовал меню файлов',
    'Результат инструмента: 300 tests passed'
  ), { sessionId: 'session-b', reason: 'compaction_stall', at: '2026-07-28T09:00:00Z' });

  assert.equal(first.sessionCount, 1);
  assert.equal(second.sessionCount, 2);
  assert.match(second.text, /улучшить обмен файлами/);
  assert.match(second.text, /реализовал меню файлов/);
  assert.match(second.text, /300 tests passed/);
  assert.equal(item.contextRecoveryLedgerSessions.length, 2);
  assert.equal(item.contextRecoveryLedgerItems.filter((value) => /нашёл обработчик входящих вложений/.test(value)).length, 1);
  assert.equal(item.prompt, 'ORIGINAL REQUEST');
});

test('same retired session is idempotent while a later session extends the ledger', () => {
  const item = { prompt: 'REQUEST' };
  mergeContextRecoveryLedger(item, summary('Claude: реализовал шаг A'), { sessionId: 'session-a' });
  mergeContextRecoveryLedger(item, summary('Claude: реализовал шаг A'), { sessionId: 'session-a' });
  assert.equal(item.contextRecoveryLedgerSessions.length, 1);
  assert.equal(item.contextRecoveryLedgerItems.length, 1);

  mergeContextRecoveryLedger(item, summary('Claude: реализовал шаг B'), { sessionId: 'session-b' });
  assert.equal(item.contextRecoveryLedgerSessions.length, 2);
  assert.equal(item.contextRecoveryLedgerItems.length, 2);
});

test('ledger stays bounded while preserving important older facts and recent tail', () => {
  const older = Array.from({ length: 30 }, (_, index) => `Claude: проверяю текущий участок ${index}`);
  older[1] = 'Пользователь: критически важно сохранить раннее решение';
  older[2] = 'Claude: исправил ранний дефект и тесты PASS';
  const recent = Array.from({ length: 20 }, (_, index) => `Результат инструмента: новый результат ${index}`);
  const selected = selectLedgerItems([...older, ...recent], {
    maxItems: 24,
    recentItems: 12,
    maxChars: 5_000
  });

  assert.ok(selected.length <= 24);
  assert.match(selected.join('\n'), /критически важно сохранить раннее решение/);
  assert.match(selected.join('\n'), /исправил ранний дефект/);
  assert.match(selected.join('\n'), /новый результат 19/);
  assert.ok(selected.reduce((sum, value) => sum + value.length + 3, 0) <= 5_000);
});

test('ledger selection preserves chronological order after priority trimming', () => {
  const selected = selectLedgerItems([
    '2026-07-28 08:01 Claude: исправил важный ранний дефект',
    '2026-07-28 08:02 Результат инструмента: обычный результат',
    '2026-07-28 08:03 Claude: реализовал следующий шаг',
    '2026-07-28 08:04 Результат инструмента: тесты PASS'
  ], { maxItems: 3, recentItems: 2, maxChars: 5_000 });
  const timestamps = selected.map((value) => value.slice(0, 16));
  assert.deepEqual(timestamps, [...timestamps].sort());
});

test('merge records the logical task anchor for future rotations', () => {
  const item = {
    createdAt: '2026-07-28T08:00:00Z',
    messageText: 'Сделать понятный обмен файлами',
    prompt: 'BASE'
  };
  mergeContextRecoveryLedger(
    item,
    summary('2026-07-28 08:01 Claude: нашёл deliverAgentFiles'),
    { sessionId: 'session-a' }
  );
  assert.equal(item.contextRecoveryLedgerVersion, 2);
  assert.equal(item.contextRecoveryTaskStartedAt, item.createdAt);
  assert.equal(item.contextRecoveryTaskText, item.messageText);
});
