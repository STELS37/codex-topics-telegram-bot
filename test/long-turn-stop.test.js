'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BLOCKED_MARKER,
  DONE_MARKER,
  PLAN_SENTINEL,
  buildInitialLongTurnState,
  buildLongTurnHookConfig,
  buildLongTurnPlanTemplate,
  buildLongTurnPromptContract,
  contentFingerprint,
  evaluateLongTurnDirect,
  evaluateLongTurnStop,
  hasLongTurnControlMarker,
  longTurnDirectValidationOutcome,
  longTurnHookValidationOutcome,
  longTurnControlOutcome,
  normalizeLongTurnClarifications,
  pendingLongTurnClarifications,
  parseLongTurnPlan,
  stripLongTurnControlMarkers
} = require('../lib/long-turn-stop');

const HOOK_SCRIPT = path.join(__dirname, '..', 'tools', 'codex-long-turn-stop-hook.js');
const TOPIC_KEY = '-1001234567890:4002';

function plan(status, items = [], options = {}) {
  return [
    PLAN_SENTINEL,
    '# План длинного хода',
    '',
    `LONG_TURN_STATUS: ${status}`,
    `LONG_TURN_VERIFICATION: ${options.verification || (status === 'COMPLETE' ? 'PASS' : 'PENDING')}`,
    `LONG_TURN_VERIFICATION_REASON: ${options.verificationReason || ''}`,
    ...(status === 'BLOCKED' ? [`LONG_TURN_BLOCKER: ${options.blocker || 'Нужно решение владельца'}`] : []),
    '',
    ...items
  ].join('\n');
}

function evaluate(overrides = {}) {
  return evaluateLongTurnStop({
    autoContinueEnabled: true,
    lastAssistantMessage: 'Промежуточный итог',
    maxNoProgress: 8,
    planText: plan('IN_PROGRESS', ['- [ ] Закончить реализацию']),
    previousState: {},
    turnId: 'turn-1',
    ...overrides
  });
}

function hookFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-long-turn-stop-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const planFile = path.join(dir, 'task plan.md');
  const stateFile = path.join(dir, 'hook state.json');
  const autoContinueFile = path.join(dir, 'auto continue.json');
  const clarificationFile = path.join(dir, 'clarifications.json');
  if (options.planText !== null) fs.writeFileSync(planFile, options.planText || plan('IN_PROGRESS', ['- [ ] Код']));
  if (options.clarificationText !== null) {
    fs.writeFileSync(clarificationFile, options.clarificationText || JSON.stringify({ version: 1, items: [] }));
  }
  fs.writeFileSync(autoContinueFile, options.autoContinueText || JSON.stringify({
    [TOPIC_KEY]: { enabled: options.enabled !== false }
  }));
  return { autoContinueFile, clarificationFile, dir, planFile, stateFile };
}

function runHook(files, input, extraArgs = []) {
  return spawnSync(process.execPath, [
    HOOK_SCRIPT,
    '--plan', files.planFile,
    '--state', files.stateFile,
    '--auto-continue', files.autoContinueFile,
    '--clarifications', files.clarificationFile,
    '--topic-key', TOPIC_KEY,
    '--max-no-progress', '8',
    ...extraArgs
  ], {
    encoding: 'utf8',
    input: typeof input === 'string' ? input : JSON.stringify(input)
  });
}

test('plan parser requires the managed sentinel and finds nested unchecked items', () => {
  const parsed = parseLongTurnPlan(plan('IN_PROGRESS', [
    '- [x] Собрать требования',
    '```md',
    '- [ ] Это только пример, не реальная работа',
    '```',
    '  - [ ] Обновить документацию',
    '- [ ] Запустить тесты'
  ]));

  assert.equal(parsed.managed, true);
  assert.equal(parsed.status, 'IN_PROGRESS');
  assert.deepEqual(parsed.uncheckedItems, ['Обновить документацию', 'Запустить тесты']);
  assert.equal(parseLongTurnPlan('LONG_TURN_STATUS: COMPLETE').managed, false);
  assert.equal(parseLongTurnPlan(`# Посторонний заголовок\n${plan('IN_PROGRESS', ['- [ ] Код'])}`).managed, false);
});

test('managed template and prompt contract force task-specific requirements and verification', () => {
  const template = buildLongTurnPlanTemplate();
  const parsed = parseLongTurnPlan(template);
  const contract = buildLongTurnPromptContract('/tmp/task plan.md');

  assert.equal(parsed.managed, true);
  assert.equal(parsed.status, 'IN_PROGRESS');
  assert.ok(parsed.uncheckedItems.length >= 3);
  assert.match(contract, /планы, спецификации и документацию/i);
  assert.match(contract, /\/tmp\/task plan\.md/);
  assert.match(contract, /LONG_TURN_VERIFICATION/);
  assert.match(contract, /AUTO_CONTINUE_DONE/);
});

test('hook config shell-quotes every path and produces one Stop override', () => {
  const config = buildLongTurnHookConfig({
    autoContinueFile: '/tmp/auto continue.json',
    botTurnId: "turn'id",
    clarificationFile: "/tmp/inbox $(touch nope).json",
    hookScript: '/tmp/tools/stop hook.js',
    maxNoProgress: 8,
    nodeBin: '/usr/bin/node',
    planFile: "/tmp/task plan's.md",
    stateFile: '/tmp/state.json',
    timeoutSeconds: 15,
    topicKey: '-100:4002'
  });

  assert.match(config.command, /'\/tmp\/task plan'\\''s\.md'/);
  assert.ok(config.command.includes("'--bot-turn-id' 'turn'\\''id'"));
  assert.ok(config.command.includes("'--clarifications' '/tmp/inbox $(touch nope).json'"));
  assert.match(config.override, /^hooks\.Stop=/);
  assert.match(config.override, /statusMessage/);
  assert.doesNotMatch(config.override, /\n/);
});

test('generated shell command treats metacharacters as path text, not code', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-long-turn-quote-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const planFile = path.join(dir, "plan '; touch PWNED; '.md");
  const stateFile = path.join(dir, 'state.json');
  const autoContinueFile = path.join(dir, 'auto.json');
  const clarificationFile = path.join(dir, 'inbox `touch PWNED_TOO`.json');
  fs.writeFileSync(planFile, plan('IN_PROGRESS', ['- [ ] Код']));
  fs.writeFileSync(autoContinueFile, JSON.stringify({ [TOPIC_KEY]: { enabled: true } }));
  fs.writeFileSync(clarificationFile, JSON.stringify({ version: 1, items: [] }));
  const config = buildLongTurnHookConfig({
    autoContinueFile,
    botTurnId: 'quote-test',
    clarificationFile,
    hookScript: HOOK_SCRIPT,
    maxNoProgress: 8,
    nodeBin: process.execPath,
    planFile,
    stateFile,
    timeoutSeconds: 15,
    topicKey: TOPIC_KEY
  });
  const result = spawnSync('/bin/sh', ['-c', config.command], {
    cwd: dir,
    encoding: 'utf8',
    input: JSON.stringify({ last_assistant_message: 'Не готово', turn_id: 'quote-turn' })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
  assert.equal(fs.existsSync(path.join(dir, 'PWNED_TOO')), false);
});

test('control markers are detected and removed before Telegram delivery', () => {
  const text = `Промежуточный итог ${DONE_MARKER}\n${BLOCKED_MARKER}\nПодробности`;

  assert.equal(hasLongTurnControlMarker(text), true);
  assert.equal(stripLongTurnControlMarkers(text), 'Промежуточный итог\nПодробности');
  assert.equal(hasLongTurnControlMarker('Обычный ответ'), false);
  assert.equal(longTurnControlOutcome(`Готово\n${DONE_MARKER}`), 'complete');
  assert.equal(longTurnControlOutcome(`Стоп\n${BLOCKED_MARKER}`), 'blocked');
  assert.equal(longTurnControlOutcome(`${DONE_MARKER}\nещё текст`), '');
});

test('disabled auto-continue releases the stop immediately', () => {
  const result = evaluate({ autoContinueEnabled: false });

  assert.equal(result.block, false);
  assert.equal(result.outcome, 'disabled');
});

test('complete managed plan plus done marker releases the stop', () => {
  const result = evaluate({
    lastAssistantMessage: `Вся задача выполнена.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Реализация', '- [x] Проверки', '- [x] Документация'])
  });

  assert.equal(result.block, false);
  assert.equal(result.outcome, 'complete');
});

test('done marker cannot release a plan that still has unchecked work', () => {
  const result = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Код', '- [ ] Документация'])
  });

  assert.equal(result.block, true);
  assert.equal(result.outcome, 'incomplete');
  assert.match(result.reason, /Документация/);
});

test('complete plan without a done marker stays in the same turn', () => {
  const result = evaluate({
    planText: plan('COMPLETE', ['- [x] Всё проверено'])
  });

  assert.equal(result.block, true);
  assert.match(result.reason, /AUTO_CONTINUE_DONE/);
});

test('done marker must be the last standalone non-empty line', () => {
  const planText = plan('COMPLETE', ['- [x] Всё проверено']);
  const quoted = evaluate({
    lastAssistantMessage: `Для завершения нужен маркер ${DONE_MARKER}, но я ещё работаю.`,
    planText
  });
  const trailingText = evaluate({
    lastAssistantMessage: `Готово\n${DONE_MARKER}\nНо осталась оговорка`,
    planText
  });

  assert.equal(quoted.block, true);
  assert.equal(trailingText.block, true);
});

test('empty or conflicting complete plan cannot release the stop', () => {
  const empty = evaluate({
    lastAssistantMessage: `Готово\n${DONE_MARKER}`,
    planText: plan('COMPLETE')
  });
  const conflicting = evaluate({
    lastAssistantMessage: `Готово\n${DONE_MARKER}`,
    planText: `${plan('COMPLETE', ['- [x] Код'])}\nLONG_TURN_STATUS: IN_PROGRESS`
  });

  assert.equal(empty.block, true);
  assert.equal(conflicting.block, true);
});

test('a real blocker releases only when both plan status and blocker marker agree', () => {
  const blocked = evaluate({
    lastAssistantMessage: `Нужны учётные данные владельца.\n${BLOCKED_MARKER}`,
    planText: plan('BLOCKED', ['- [ ] Получить учётные данные владельца'])
  });
  const markerOnly = evaluate({
    lastAssistantMessage: `Пока не получается.\n${BLOCKED_MARKER}`,
    planText: plan('IN_PROGRESS', ['- [ ] Попробовать следующий безопасный способ'])
  });

  assert.equal(blocked.block, false);
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(markerOnly.block, true);
});

test('blocked status requires unfinished work and a concrete blocker description', () => {
  const noWork = evaluate({
    lastAssistantMessage: `Нужен пользователь.\n${BLOCKED_MARKER}`,
    planText: plan('BLOCKED', ['- [x] Всё сделано'])
  });
  const noDescription = evaluate({
    lastAssistantMessage: `Нужен пользователь.\n${BLOCKED_MARKER}`,
    planText: plan('BLOCKED', ['- [ ] Получить решение'], { blocker: '' })
      .replace('LONG_TURN_BLOCKER: Нужно решение владельца', 'LONG_TURN_BLOCKER:')
  });

  assert.equal(noWork.block, true);
  assert.equal(noDescription.block, true);
});

test('complete status also requires an explicit verification result', () => {
  const result = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Код'], { verification: 'PENDING' })
  });

  assert.equal(result.block, true);
  assert.match(result.reason, /провер/i);
});

test('NOT_REQUIRED verification needs a concrete explanation', () => {
  const withoutReason = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Код'], { verification: 'NOT_REQUIRED' })
  });
  const withReason = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Аналитическая задача без изменения файлов'], {
      verification: 'NOT_REQUIRED',
      verificationReason: 'Изменений кода и исполняемых артефактов нет'
    })
  });

  assert.equal(withoutReason.block, true);
  assert.match(withoutReason.reason, /обоснован/i);
  assert.equal(withReason.block, false);
});

test('checked generic starter template cannot impersonate a task-specific plan', () => {
  const checkedTemplate = buildLongTurnPlanTemplate()
    .replace(/- \[ \]/g, '- [x]')
    .replace('LONG_TURN_STATUS: IN_PROGRESS', 'LONG_TURN_STATUS: COMPLETE')
    .replace('LONG_TURN_VERIFICATION: PENDING', 'LONG_TURN_VERIFICATION: PASS');
  const result = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: checkedTemplate
  });

  assert.equal(result.block, true);
  assert.match(result.reason, /общ|предмет|шаблон/i);
});

test('new clarification blocks completion until its exact checklist item is checked', () => {
  const clarifications = {
    version: 1,
    items: [{ id: 'tg-80031-a1b2', text: 'Учитывай исправленный план от архитектора', createdAt: '2026-07-13T17:40:00Z' }]
  };
  const before = evaluate({
    clarifications,
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] Первоначальная реализация'])
  });
  const after = evaluate({
    clarifications,
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', [
      '- [x] Первоначальная реализация',
      '- [x] [CLARIFICATION:tg-80031-a1b2] Применить исправленный план архитектора'
    ])
  });

  assert.equal(before.block, true);
  assert.match(before.reason, /исправленный план от архитектора/);
  assert.deepEqual(pendingLongTurnClarifications(before.plan, clarifications).map((item) => item.id), ['tg-80031-a1b2']);
  assert.equal(after.block, false);
});

test('Stop reason bounds multiple large clarifications and points to the full inbox', () => {
  const clarifications = {
    items: Array.from({ length: 6 }, (_, index) => ({
      id: `large-${index + 1}`,
      text: `${index + 1}:` + 'я'.repeat(15990)
    }))
  };
  const result = evaluate({
    clarificationPath: '/tmp/full-clarifications.json',
    clarifications
  });

  assert.equal(result.block, true);
  assert.ok(result.reason.length < 30000, `reason length=${result.reason.length}`);
  assert.match(result.reason, /full-clarifications\.json/);
  assert.match(result.reason, /И ещё уточнений/);
});

test('a clarification changes the no-progress fingerprint and resets the breaker', () => {
  const first = evaluate({ maxNoProgress: 2 });
  const second = evaluate({ maxNoProgress: 2, previousState: first.nextState });
  const withClarification = evaluate({
    clarifications: { items: [{ id: 'tg-2', text: 'Новая обязательная проверка' }] },
    maxNoProgress: 2,
    previousState: second.nextState
  });

  assert.equal(second.nextState.unchangedStops, 2);
  assert.equal(withClarification.block, true);
  assert.equal(withClarification.nextState.unchangedStops, 1);
});

test('cosmetic plan rewrites never release an unfinished physical turn', () => {
  let previousState = {};
  let result;
  for (let attempt = 1; attempt <= 9; attempt += 1) {
    result = evaluate({
      maxNoProgress: 8,
      planText: `${plan('IN_PROGRESS', ['- [ ] Выполнить обязательный результат'])}\n\nКосметическая заметка обновлена: ${attempt}`,
      previousState
    });
    previousState = result.nextState;
    if (attempt <= 8) assert.equal(result.block, true, `attempt ${attempt}`);
  }
  assert.equal(result.block, true);
  assert.equal(result.outcome, 'incomplete');
  assert.equal(result.nextState.unchangedStops, 9);
  assert.match(result.reason, /не меняется уже 9 Stop-границ/);
});

test('semantic ledger progress resets no-progress even when checklist counts stay equal', () => {
  const first = evaluate({
    maxNoProgress: 2,
    planText: plan('IN_PROGRESS', [
      '- [x] [TASK:A] Первый результат',
      '- [ ] [TASK:B] Второй результат'
    ]),
    turnId: 'semantic-progress'
  });
  const second = evaluate({
    maxNoProgress: 2,
    planText: plan('IN_PROGRESS', [
      '- [x] [TASK:B] Второй результат',
      '- [ ] [TASK:C] Третий результат'
    ]),
    previousState: first.nextState,
    turnId: 'semantic-progress'
  });

  assert.equal(first.nextState.unchangedStops, 1);
  assert.equal(second.nextState.unchangedStops, 1);
  assert.notEqual(second.nextState.requirementLedgerHash, first.nextState.requirementLedgerHash);
});

test('clarification normalization preserves the source turn for crash recovery', () => {
  const normalized = normalizeLongTurnClarifications({
    items: [{
      id: 'tg-80031-a1',
      text: 'Скорректировать план',
      sourceTurnId: '-100:4002:80031:abc',
      createdAt: '2026-07-13T17:40:00Z'
    }]
  });

  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].sourceTurnId, '-100:4002:80031:abc');
});

test('Telegram completion is trusted only with a matching successful hook handshake', () => {
  const planText = plan('COMPLETE', ['- [x] Код']);
  const assistantText = `Всё выполнено.\n${DONE_MARKER}`;
  const clarifications = { version: 1, items: [] };
  const evaluated = evaluate({ lastAssistantMessage: assistantText, planText });
  const hookState = {
    ...evaluated.nextState,
    assistantFingerprint: contentFingerprint(assistantText),
    botTurnId: 'bot-turn-1',
    clarificationFingerprint: contentFingerprint(JSON.stringify(clarifications.items)),
    hookBlocked: false,
    hookOutcome: 'complete',
    validatedPlanFingerprint: contentFingerprint(planText)
  };

  assert.equal(longTurnHookValidationOutcome({
    assistantText,
    botTurnId: 'bot-turn-1',
    clarifications,
    hookState,
    planText
  }), 'complete');
  assert.equal(longTurnHookValidationOutcome({
    assistantText,
    botTurnId: 'bot-turn-1',
    clarifications: { items: [{ id: 'late', text: 'Позднее уточнение' }] },
    hookState,
    planText
  }), '');
  assert.equal(longTurnHookValidationOutcome({
    assistantText,
    botTurnId: 'bot-turn-1',
    clarifications,
    hookState: { ...hookState, hookOutcome: 'incomplete', hookBlocked: true },
    planText
  }), '');
});

test('completion handshake rejects every incomplete requirement state envelope', () => {
  const planText = plan('COMPLETE', ['- [x] [TASK:T001] Код проверен']);
  const assistantText = `Всё выполнено.\n${DONE_MARKER}`;
  const clarifications = { version: 1, items: [] };
  const evaluated = evaluate({ lastAssistantMessage: assistantText, planText });
  const hookState = {
    ...evaluated.nextState,
    assistantFingerprint: contentFingerprint(assistantText),
    botTurnId: 'strict-envelope-turn',
    clarificationFingerprint: contentFingerprint(JSON.stringify(clarifications.items)),
    hookBlocked: false,
    hookOutcome: 'complete',
    validatedPlanFingerprint: contentFingerprint(planText)
  };
  const validate = (state) => longTurnHookValidationOutcome({
    assistantText,
    botTurnId: 'strict-envelope-turn',
    clarifications,
    hookState: state,
    planText
  });

  assert.equal(validate(hookState), 'complete');
  for (const field of ['requirementLedgerCorrupt', 'requirementStateVersion', 'requirementLedgerInitialized']) {
    const mutated = { ...hookState };
    delete mutated[field];
    assert.equal(validate(mutated), '', field);
  }
  assert.equal(validate({
    ...hookState,
    requirementLedger: { ...hookState.requirementLedger, schema: 'wrong-schema' }
  }), '');
});

test('blocked handshake rejects every stale fingerprint or turn mismatch', () => {
  const planText = plan('BLOCKED', ['- [ ] Получить решение владельца']);
  const assistantText = `Нужно решение владельца.\n${BLOCKED_MARKER}`;
  const clarifications = { version: 1, items: [] };
  const evaluated = evaluate({ lastAssistantMessage: assistantText, planText });
  const hookState = {
    ...evaluated.nextState,
    assistantFingerprint: contentFingerprint(assistantText),
    botTurnId: 'bot-turn-blocked',
    clarificationFingerprint: contentFingerprint(JSON.stringify(clarifications.items)),
    hookBlocked: false,
    hookOutcome: 'blocked',
    validatedPlanFingerprint: contentFingerprint(planText)
  };
  const valid = { assistantText, botTurnId: 'bot-turn-blocked', clarifications, hookState, planText };

  assert.equal(longTurnHookValidationOutcome(valid), 'blocked');
  assert.equal(longTurnHookValidationOutcome({ ...valid, botTurnId: 'other-turn' }), '');
  assert.equal(longTurnHookValidationOutcome({ ...valid, assistantText: `${assistantText}\nпоздний текст` }), '');
  assert.equal(longTurnHookValidationOutcome({ ...valid, planText: `${planText}\nизменение` }), '');
  assert.equal(longTurnHookValidationOutcome({
    ...valid,
    clarifications: { items: [{ id: 'late', text: 'Новое требование' }] }
  }), '');
});

test('managed non-hook engine cannot trust raw markers without a valid plan', () => {
  const rawDone = `Формально готово.\n${DONE_MARKER}`;
  assert.equal(longTurnDirectValidationOutcome({
    assistantText: rawDone,
    planText: plan('IN_PROGRESS', ['- [ ] Документация']),
    turnId: 'codex-to-claude'
  }), '');
  assert.equal(longTurnDirectValidationOutcome({
    assistantText: rawDone,
    planText: plan('COMPLETE', ['- [x] Документация']),
    turnId: 'codex-to-claude'
  }), 'complete');
});

test('managed non-hook engine persists ledger bootstrap across two validations', () => {
  const assistantText = `Готово.\n${DONE_MARKER}`;
  const planText = plan('COMPLETE', ['- [x] [TASK:T001] Документация готова']);
  const first = evaluateLongTurnDirect({
    assistantText,
    planText,
    previousState: {},
    requireLedgerBootstrapBlock: true,
    turnId: 'claude-fallback-1'
  });
  const second = evaluateLongTurnDirect({
    assistantText,
    planText,
    previousState: first.nextState,
    requireLedgerBootstrapBlock: true,
    turnId: 'claude-fallback-2'
  });

  assert.equal(first.outcome, '');
  assert.ok(first.nextState.requirementLedgerHash);
  assert.equal(second.outcome, 'complete');
});

test('strict managed non-hook state cannot self-heal from an empty reset', () => {
  const assistantText = `Готово.\n${DONE_MARKER}`;
  const planText = plan('COMPLETE', ['- [x] [TASK:T001] Документация готова']);
  const first = evaluateLongTurnDirect({
    assistantText,
    planText,
    previousState: {},
    requireLedgerBootstrapBlock: true,
    strictRequirementState: true,
    turnId: 'strict-claude-1'
  });
  const second = evaluateLongTurnDirect({
    assistantText,
    planText,
    previousState: first.nextState,
    requireLedgerBootstrapBlock: true,
    strictRequirementState: true,
    turnId: 'strict-claude-2'
  });

  assert.equal(first.outcome, '');
  assert.equal(second.outcome, '');
  assert.equal(first.nextState.requirementLedgerCorrupt, true);
  assert.equal(second.nextState.requirementLedgerCorrupt, true);
});

test('managed non-hook intermediate answer registers newly discovered work', () => {
  const intermediate = evaluateLongTurnDirect({
    assistantText: 'Промежуточный отчёт без маркера',
    planText: plan('IN_PROGRESS', [
      '- [x] [TASK:T001] Прочитать план',
      '- [ ] [TASK:T002] Выполнить найденный пункт'
    ]),
    previousState: {},
    requireLedgerBootstrapBlock: true,
    turnId: 'claude-intermediate'
  });
  const deleted = evaluateLongTurnDirect({
    assistantText: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Прочитать план']),
    previousState: intermediate.nextState,
    requireLedgerBootstrapBlock: true,
    turnId: 'claude-next'
  });

  assert.equal(intermediate.outcome, '');
  assert.equal(intermediate.nextState.ledgerOpenCount, 1);
  assert.equal(deleted.outcome, '');
  assert.equal(deleted.nextState.ledgerOpenCount, 1);
});

test('clarification-only checklist cannot impersonate a completed task plan', () => {
  const result = evaluate({
    clarifications: { items: [{ id: 'fake', text: 'Служебное уточнение' }] },
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [CLARIFICATION:fake] Служебное уточнение'])
  });

  assert.equal(result.block, true);
  assert.match(result.reason, /реального требования TASK/i);
});

test('requirement ledger blocks deleting an unfinished task from a rewritten plan', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', [
      '- [ ] [TASK:T001] Реализовать основной сценарий',
      '- [x] [TASK:T002] Подготовить каркас'
    ])
  });
  const rewritten = evaluate({
    lastAssistantMessage: `Всё готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T002] Подготовить каркас']),
    previousState: first.nextState
  });

  assert.equal(rewritten.block, true);
  assert.match(rewritten.reason, /TASK:T001/);
  assert.match(rewritten.reason, /исчезло/i);
});

test('requirement ledger blocks changing the text behind a stable task id', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', ['- [ ] [TASK:T001] Реализовать все методы интерфейса'])
  });
  const narrowed = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Реализовать один метод интерфейса']),
    previousState: first.nextState
  });

  assert.equal(narrowed.block, true);
  assert.match(narrowed.reason, /текст.*TASK:T001.*измен/i);
});

test('tasks discovered later are appended to the ledger and remain protected', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', ['- [x] [TASK:T001] Прочитать спецификацию'])
  });
  const discovered = evaluate({
    planText: plan('IN_PROGRESS', [
      '- [x] [TASK:T001] Прочитать спецификацию',
      '- [ ] [TASK:T002] Реализовать найденное требование'
    ]),
    previousState: first.nextState
  });
  const deleted = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Прочитать спецификацию']),
    previousState: discovered.nextState
  });

  assert.equal(discovered.nextState.ledgerOpenCount, 1);
  assert.equal(deleted.block, true);
  assert.match(deleted.reason, /TASK:T002/);
});

test('completed ledger tasks may leave the markdown without losing their audit record', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', [
      '- [x] [TASK:T001] Подготовить код',
      '- [ ] [TASK:T002] Проверить результат'
    ])
  });
  const complete = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T002] Проверить результат']),
    previousState: first.nextState
  });

  assert.equal(complete.block, false);
  assert.equal(complete.nextState.requirementLedger.requirements.length, 2);
});

test('duplicate stable task ids cannot pass completion', () => {
  const result = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', [
      '- [x] [TASK:T001] Первый результат',
      '- [x] [TASK:T001] Второй результат'
    ])
  });

  assert.equal(result.block, true);
  assert.match(result.reason, /TASK:T001.*несколько раз/i);
});

test('trusted clarification can explicitly resolve an old task and replace it', () => {
  const clarifications = {
    items: [{ id: 'tg-80031-plan', text: 'Вместо PDF делаем DOCX' }]
  };
  const first = evaluate({
    planText: plan('IN_PROGRESS', ['- [ ] [TASK:T001] Подготовить PDF'])
  });
  const replaced = evaluate({
    clarifications,
    planText: plan('IN_PROGRESS', [
      '- [x] [CLARIFICATION:tg-80031-plan] Вместо PDF делаем DOCX',
      '- [x] [RESOLVES:T001][CLARIFICATION:tg-80031-plan] Пользователь заменил формат',
      '- [ ] [TASK:T007] Подготовить DOCX'
    ]),
    previousState: first.nextState
  });
  const complete = evaluate({
    clarifications,
    lastAssistantMessage: `DOCX готов.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', [
      '- [x] [CLARIFICATION:tg-80031-plan] Вместо PDF делаем DOCX',
      '- [x] [RESOLVES:T001][CLARIFICATION:tg-80031-plan] Пользователь заменил формат',
      '- [x] [TASK:T007] Подготовить DOCX'
    ]),
    previousState: replaced.nextState
  });

  assert.equal(replaced.block, true);
  assert.equal(replaced.nextState.ledgerOpenCount, 1);
  assert.equal(complete.block, false);
  assert.equal(complete.outcome, 'complete');
});

test('resolution without the exact trusted clarification cannot erase a task', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', ['- [ ] [TASK:T001] Подготовить PDF'])
  });
  const forged = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', [
      '- [x] [CLARIFICATION:fake] Якобы отменено',
      '- [x] [RESOLVES:T001][CLARIFICATION:fake] Формат якобы не нужен'
    ]),
    previousState: first.nextState
  });

  assert.equal(forged.block, true);
  assert.match(forged.reason, /не подтверждён.*CLARIFICATION:fake/i);
});

test('ledger checksum tampering prevents a trusted completion', () => {
  const first = evaluate({
    planText: plan('IN_PROGRESS', ['- [ ] [TASK:T001] Выполнить работу'])
  });
  const tamperedState = JSON.parse(JSON.stringify(first.nextState));
  tamperedState.requirementLedger.requirements[0].text = 'Подменённое требование';
  const result = evaluate({
    lastAssistantMessage: `Готово.\n${DONE_MARKER}`,
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Выполнить работу']),
    previousState: tamperedState
  });

  assert.equal(result.block, true);
  assert.equal(result.nextState.requirementLedgerCorrupt, true);
  assert.match(result.reason, /контрольная сумма|повреждён/i);
});

test('strict production state envelope rejects a well-formed empty state reset', (t) => {
  const files = hookFixture(t, {
    planText: plan('IN_PROGRESS', ['- [ ] [TASK:T001] Незавершённое требование'])
  });
  fs.writeFileSync(files.stateFile, JSON.stringify(buildInitialLongTurnState()));
  const initial = runHook(files, {
    last_assistant_message: 'Ещё работаю',
    turn_id: 'strict-state'
  }, ['--require-state-envelope']);
  assert.equal(JSON.parse(initial.stdout).decision, 'block');

  fs.writeFileSync(files.stateFile, '{}');
  fs.writeFileSync(files.planFile, plan('COMPLETE', ['- [x] [TASK:T002] Подменённый остаток']));
  const input = { last_assistant_message: `Готово.\n${DONE_MARKER}`, turn_id: 'strict-state' };
  const firstReset = runHook(files, input, ['--require-state-envelope']);
  const secondReset = runHook(files, input, ['--require-state-envelope']);

  assert.equal(JSON.parse(firstReset.stdout).decision, 'block');
  assert.equal(JSON.parse(secondReset.stdout).decision, 'block');
  assert.equal(JSON.parse(fs.readFileSync(files.stateFile, 'utf8')).requirementLedgerCorrupt, true);
});

test('strict production hook fails closed and never overwrites malformed state', (t) => {
  const files = hookFixture(t);
  fs.writeFileSync(files.stateFile, '{broken-json');
  const result = runHook(files, {
    last_assistant_message: `Готово.\n${DONE_MARKER}`,
    turn_id: 'strict-malformed-state'
  }, ['--require-state-envelope']);

  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.match(result.stderr, /long-turn-stop/);
  assert.equal(fs.readFileSync(files.stateFile, 'utf8'), '{broken-json');
});

test('strict production hook fails closed when its state file disappears', (t) => {
  const files = hookFixture(t);
  const result = runHook(files, {
    last_assistant_message: `Готово.\n${DONE_MARKER}`,
    turn_id: 'strict-missing-state'
  }, ['--require-state-envelope']);

  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.match(result.stderr, /long-turn-stop/);
  assert.equal(fs.existsSync(files.stateFile), false);
});

test('strict production hook completes only after a valid seeded bootstrap', (t) => {
  const files = hookFixture(t, {
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Реализация проверена'])
  });
  fs.writeFileSync(files.stateFile, JSON.stringify(buildInitialLongTurnState()));
  const input = {
    last_assistant_message: `Готово.\n${DONE_MARKER}`,
    turn_id: 'strict-happy-path'
  };
  const first = runHook(files, input, ['--require-state-envelope']);
  const second = runHook(files, input, ['--require-state-envelope']);
  const state = JSON.parse(fs.readFileSync(files.stateFile, 'utf8'));

  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.equal(second.stdout, '');
  assert.equal(state.hookBlocked, false);
  assert.equal(state.hookOutcome, 'complete');
  assert.equal(state.requirementLedgerCorrupt, false);
  assert.equal(state.requirementLedgerInitialized, true);
});

test('strict production hook does not erase a clarification when its inbox disappears', (t) => {
  const files = hookFixture(t, {
    clarificationText: JSON.stringify({
      version: 1,
      items: [{ id: 'tg-required', text: 'Добавить обязательный раздел' }]
    }),
    planText: plan('COMPLETE', ['- [x] [TASK:T001] Старый результат'])
  });
  fs.writeFileSync(files.stateFile, JSON.stringify(buildInitialLongTurnState()));
  const input = {
    last_assistant_message: `Готово.\n${DONE_MARKER}`,
    turn_id: 'strict-missing-inbox'
  };
  const first = runHook(files, input, ['--require-state-envelope']);
  const stateBefore = fs.readFileSync(files.stateFile, 'utf8');
  fs.unlinkSync(files.clarificationFile);
  const second = runHook(files, input, ['--require-state-envelope']);

  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.equal(JSON.parse(second.stdout).decision, 'block');
  assert.match(second.stderr, /long-turn-stop/);
  assert.equal(fs.readFileSync(files.stateFile, 'utf8'), stateBefore);
});

test('hook config enables the strict state envelope exactly when requested', () => {
  const base = {
    autoContinueFile: '/tmp/auto.json',
    botTurnId: 'turn',
    clarificationFile: '/tmp/inbox.json',
    hookScript: '/tmp/hook.js',
    nodeBin: '/usr/bin/node',
    planFile: '/tmp/plan.md',
    stateFile: '/tmp/state.json',
    topicKey: '-100:4002'
  };
  const strict = buildLongTurnHookConfig({ ...base, requireStateEnvelope: true });
  const relaxed = buildLongTurnHookConfig(base);

  assert.equal((strict.command.match(/--require-state-envelope/g) || []).length, 1);
  assert.equal((relaxed.command.match(/--require-state-envelope/g) || []).length, 0);
});

test('generic starter template is not frozen into the requirement ledger', () => {
  const result = evaluate({ planText: buildLongTurnPlanTemplate() });

  assert.equal(result.nextState.requirementLedger.requirements.length, 0);
});

test('missing or unmanaged plan is recreated inside the active turn', () => {
  const result = evaluate({ planText: '' });

  assert.equal(result.block, true);
  assert.match(result.reason, /создай|восстанови/i);
  assert.match(result.reason, /CODEX_LONG_TURN_PLAN_V1/);
});

test('unchanged plan remains in the same physical turn after the diagnostic threshold', () => {
  const first = evaluate({ maxNoProgress: 3 });
  const second = evaluate({ maxNoProgress: 3, previousState: first.nextState });
  const third = evaluate({ maxNoProgress: 3, previousState: second.nextState });
  const fourth = evaluate({ maxNoProgress: 3, previousState: third.nextState });

  assert.equal(first.block, true);
  assert.equal(second.block, true);
  assert.equal(third.block, true);
  assert.equal(fourth.block, true);
  assert.equal(fourth.outcome, 'incomplete');
  assert.match(fourth.reason, /не меняется уже 4 Stop-границ/);
});

test('plan progress and a new turn reset the no-progress counter', () => {
  const first = evaluate({ maxNoProgress: 3 });
  const changed = evaluate({
    maxNoProgress: 3,
    planText: plan('IN_PROGRESS', ['- [x] Реализация', '- [ ] Проверки']),
    previousState: first.nextState
  });
  const newTurn = evaluate({
    maxNoProgress: 3,
    previousState: changed.nextState,
    turnId: 'turn-2'
  });

  assert.equal(changed.nextState.unchangedStops, 1);
  assert.equal(newTurn.nextState.unchangedStops, 1);
});

test('hook CLI emits one official block decision for unfinished work', (t) => {
  const files = hookFixture(t);
  const result = runHook(files, {
    last_assistant_message: 'Промежуточный итог',
    stop_hook_active: false,
    turn_id: 'turn-cli-1'
  });

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /Код/);
  assert.match(JSON.parse(fs.readFileSync(files.stateFile, 'utf8')).turnId, /turn-cli-1$/);
});

test('hook CLI is silent for a verified complete plan', (t) => {
  const files = hookFixture(t, {
    planText: plan('COMPLETE', ['- [x] Код', '- [x] Тесты'])
  });
  const input = {
    last_assistant_message: `Всё выполнено.\n${DONE_MARKER}`,
    stop_hook_active: true,
    turn_id: 'turn-cli-2'
  };
  const bootstrap = runHook(files, input);
  const result = runHook(files, input);

  assert.equal(JSON.parse(bootstrap.stdout).decision, 'block');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const hookState = JSON.parse(fs.readFileSync(files.stateFile, 'utf8'));
  assert.equal(hookState.hookOutcome, 'complete');
  assert.equal(hookState.hookBlocked, false);
  assert.equal(hookState.botTurnId, '');
  assert.equal(fs.statSync(files.stateFile).mode & 0o777, 0o600);
});

test('hook CLI injects a live clarification into the same turn', (t) => {
  const files = hookFixture(t, {
    clarificationText: JSON.stringify({
      version: 1,
      items: [{ id: 'tg-80031', text: 'Перечитай обновлённый общий план проекта' }]
    }),
    planText: plan('COMPLETE', ['- [x] Старый план'])
  });
  const result = runHook(files, {
    last_assistant_message: `Старый результат.\n${DONE_MARKER}`,
    stop_hook_active: true,
    turn_id: 'turn-cli-clarification'
  }, ['--bot-turn-id', 'telegram-turn']);

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /обновлённый общий план проекта/);
  assert.match(decision.reason, /CLARIFICATION:tg-80031/);
});

test('hook CLI re-reads auto-continue and releases an already running turn after OFF', (t) => {
  const files = hookFixture(t);
  const input = {
    last_assistant_message: 'Ещё не всё',
    stop_hook_active: false,
    turn_id: 'turn-cli-3'
  };
  const before = runHook(files, input);
  fs.writeFileSync(files.autoContinueFile, JSON.stringify({ [TOPIC_KEY]: { enabled: false } }));
  const after = runHook(files, input);

  assert.equal(JSON.parse(before.stdout).decision, 'block');
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stdout, '');
});

test('hook CLI keeps an unfinished turn when primary toggle is corrupt but backup is enabled', (t) => {
  const files = hookFixture(t);
  fs.writeFileSync(`${files.autoContinueFile}.bak`, JSON.stringify({
    [TOPIC_KEY]: { enabled: true }
  }));
  fs.writeFileSync(files.autoContinueFile, '{broken-json');
  const result = runHook(files, {
    last_assistant_message: 'Работа ещё не закончена',
    turn_id: 'turn-toggle-backup'
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.match(result.stderr, /long-turn-stop/);
});

test('valid OFF primary overrides a stale enabled toggle backup', (t) => {
  const files = hookFixture(t, { enabled: false });
  fs.writeFileSync(`${files.autoContinueFile}.bak`, JSON.stringify({
    [TOPIC_KEY]: { enabled: true }
  }));
  const result = runHook(files, {
    last_assistant_message: 'Работа ещё не закончена',
    turn_id: 'turn-toggle-primary-off'
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('hook CLI fails closed on malformed control input', (t) => {
  const files = hookFixture(t);
  const badStdin = runHook(files, '{not-json');
  fs.writeFileSync(files.autoContinueFile, '{broken-json');
  const badToggle = runHook(files, { turn_id: 'turn-cli-4' });

  assert.equal(badStdin.status, 0);
  assert.equal(JSON.parse(badStdin.stdout).decision, 'block');
  assert.equal(badToggle.status, 0);
  assert.equal(JSON.parse(badToggle.stdout).decision, 'block');
});

test('hook CLI fails closed on a malformed clarification inbox', (t) => {
  const files = hookFixture(t);
  fs.writeFileSync(files.clarificationFile, '{broken-json');
  const result = runHook(files, {
    last_assistant_message: `Формально готово.\n${DONE_MARKER}`,
    turn_id: 'turn-broken-inbox'
  });

  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.match(result.stderr, /long-turn-stop/);
});

test('hook CLI fails closed when its safety state cannot be persisted', (t) => {
  const files = hookFixture(t);
  files.stateFile = files.dir;
  const result = runHook(files, {
    last_assistant_message: 'Промежуточный итог',
    turn_id: 'turn-unwritable-state'
  });

  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.match(result.stderr, /long-turn-stop/);
});
