'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const PLAN_SENTINEL = '<!-- CODEX_LONG_TURN_PLAN_V1 -->';
const DONE_MARKER = '[[AUTO_CONTINUE_DONE]]';
const BLOCKED_MARKER = '[[AUTO_CONTINUE_BLOCKED]]';
const CONTROL_MARKER_RE = /\[\[\s*AUTO_CONTINUE_(?:DONE|BLOCKED)\s*\]\]/gi;
const CONTROL_MARKER_LINE_RE = /^[ \t]*\[\[[ \t]*AUTO_CONTINUE_(?:DONE|BLOCKED)[ \t]*\]\][ \t]*(?:\r?\n|$)/gim;
const PLAN_STATUS_RE = /^[ \t]*LONG_TURN_STATUS[ \t]*:[ \t]*(IN_PROGRESS|COMPLETE|BLOCKED)[ \t]*$/gim;
const PLAN_VERIFICATION_RE = /^[ \t]*LONG_TURN_VERIFICATION[ \t]*:[ \t]*(PENDING|PASS|NOT_REQUIRED)[ \t]*$/gim;
const PLAN_VERIFICATION_REASON_RE = /^[ \t]*LONG_TURN_VERIFICATION_REASON[ \t]*:[ \t]*(.*?)[ \t]*$/gim;
const PLAN_BLOCKER_RE = /^[ \t]*LONG_TURN_BLOCKER[ \t]*:[ \t]*(.*?)[ \t]*$/gim;
const CHECKBOX_ITEM_RE = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+(.+?)[ \t]*$/gim;
const UNCHECKED_ITEM_RE = /^[ \t]*[-*][ \t]+\[[ \t]\][ \t]+(.+?)[ \t]*$/gim;
const CLARIFICATION_ITEM_RE = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+\[CLARIFICATION:([A-Za-z0-9_.:-]{1,120})\](?:[ \t]+.*)?$/gim;
const TASK_PREFIX_RE = /^\[TASK:([A-Za-z0-9_.:-]{1,120})\][ \t]+(.+)$/i;
const RESOLUTION_PREFIX_RE = /^\[RESOLVES:([A-Za-z0-9_.:-]{1,120})\]\[CLARIFICATION:([A-Za-z0-9_.:-]{1,120})\][ \t]+(.+)$/i;
const TEMPLATE_CHECKLIST_ITEMS = [
  'Перечитать исходный запрос пользователя и перечислить здесь все обязательные результаты.',
  'Найти и прочитать все относящиеся к задаче планы, спецификации и документацию проекта; перенести каждый применимый обязательный пункт в этот чек-лист.',
  'Разбить работу на конкретные проверяемые пункты и выполнить каждый из них.',
  'Обновить требуемую документацию и итоговые артефакты.',
  'Запустить подходящие проверки, записать доказательства результата и только затем поставить LONG_TURN_VERIFICATION: PASS (либо NOT_REQUIRED с объяснением).'
];

function withoutFencedCode(text) {
  return String(text || '').replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```\s*$/gm, '');
}

function normalizeRequirementText(text) {
  return String(text || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function normalizeTaskId(value) {
  return String(value || '').trim().toUpperCase();
}

function legacyTaskId(text, occurrence = 1) {
  const digest = crypto.createHash('sha256').update(normalizeRequirementText(text)).digest('hex').slice(0, 12).toUpperCase();
  return `LEGACY:${digest}${occurrence > 1 ? `:${occurrence}` : ''}`;
}

function parseLongTurnPlan(planText) {
  const text = String(planText || '');
  const parsedText = withoutFencedCode(text);
  const nonEmptyLines = parsedText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const sentinelCount = nonEmptyLines.filter((line) => line === PLAN_SENTINEL).length;
  const statuses = [...parsedText.matchAll(PLAN_STATUS_RE)].map((match) => match[1].toUpperCase());
  const verifications = [...parsedText.matchAll(PLAN_VERIFICATION_RE)].map((match) => match[1].toUpperCase());
  const verificationReasons = [...parsedText.matchAll(PLAN_VERIFICATION_REASON_RE)].map((match) => match[1].trim());
  const blockers = [...parsedText.matchAll(PLAN_BLOCKER_RE)].map((match) => match[1].trim());
  const checkboxItems = [...parsedText.matchAll(CHECKBOX_ITEM_RE)];
  const legacyOccurrences = new Map();
  const checklistItems = checkboxItems.map((match) => {
    const checked = match[1].toLowerCase() === 'x';
    const rawText = match[2].trim();
    const clarificationMatch = rawText.match(/^\[CLARIFICATION:([A-Za-z0-9_.:-]{1,120})\](?:[ \t]+(.*))?$/i);
    const resolutionMatch = rawText.match(RESOLUTION_PREFIX_RE);
    const taskMatch = rawText.match(TASK_PREFIX_RE);
    if (clarificationMatch) {
      return { checked, kind: 'clarification', clarificationId: clarificationMatch[1], rawText };
    }
    if (resolutionMatch) {
      return {
        checked,
        kind: 'resolution',
        clarificationId: resolutionMatch[2],
        rawText,
        reason: normalizeRequirementText(resolutionMatch[3]),
        taskId: normalizeTaskId(resolutionMatch[1])
      };
    }
    if (taskMatch) {
      return {
        checked,
        explicitId: true,
        kind: 'task',
        rawText,
        taskId: normalizeTaskId(taskMatch[1]),
        text: normalizeRequirementText(taskMatch[2])
      };
    }
    const text = normalizeRequirementText(rawText);
    const occurrence = Number(legacyOccurrences.get(text) || 0) + 1;
    legacyOccurrences.set(text, occurrence);
    return {
      checked,
      explicitId: false,
      kind: 'task',
      rawText,
      taskId: legacyTaskId(text, occurrence),
      text
    };
  });
  const taskItems = checklistItems.filter((item) => item.kind === 'task');
  const resolutionItems = checklistItems.filter((item) => item.kind === 'resolution');
  const taskIdCounts = new Map();
  for (const item of taskItems) taskIdCounts.set(item.taskId, Number(taskIdCounts.get(item.taskId) || 0) + 1);
  const duplicateTaskIds = [...taskIdCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
  const uncheckedItems = [];
  let itemMatch;
  while ((itemMatch = UNCHECKED_ITEM_RE.exec(parsedText)) !== null) {
    uncheckedItems.push(itemMatch[1].trim());
  }
  const clarificationStates = new Map();
  for (const match of parsedText.matchAll(CLARIFICATION_ITEM_RE)) {
    const id = match[2];
    const checked = match[1].toLowerCase() === 'x';
    const prior = clarificationStates.get(id);
    clarificationStates.set(id, prior === undefined ? checked : prior && checked);
  }
  const checkedClarificationIds = [];
  const uncheckedClarificationIds = [];
  for (const [id, checked] of clarificationStates) {
    (checked ? checkedClarificationIds : uncheckedClarificationIds).push(id);
  }
  const templatePlaceholderCount = taskItems
    .map((item) => item.text)
    .filter((item) => TEMPLATE_CHECKLIST_ITEMS.includes(item))
    .length;
  return {
    managed: sentinelCount === 1 && nonEmptyLines[0] === PLAN_SENTINEL,
    sentinelCount,
    status: statuses.length === 1 ? statuses[0] : '',
    statusCount: statuses.length,
    verification: verifications.length === 1 ? verifications[0] : '',
    verificationCount: verifications.length,
    verificationReason: verificationReasons.length === 1 ? verificationReasons[0] : '',
    verificationReasonCount: verificationReasons.length,
    blocker: blockers.length === 1 ? blockers[0] : '',
    blockerCount: blockers.length,
    checkboxCount: checkboxItems.length,
    checklistItems,
    checkedClarificationIds,
    duplicateTaskIds,
    resolutionItems,
    taskItems,
    templatePlaceholderCount,
    uncheckedClarificationIds,
    uncheckedItems
  };
}

function normalizeLongTurnClarifications(value) {
  const source = Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : []);
  const result = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id || '').trim();
    const text = String(item.text || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(id) || !text || seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      text: text.slice(0, 16000),
      createdAt: String(item.createdAt || ''),
      sourceTurnId: String(item.sourceTurnId || '').slice(0, 240)
    });
  }
  return result;
}

function pendingLongTurnClarifications(planOrParsed, value) {
  const parsed = typeof planOrParsed === 'string' ? parseLongTurnPlan(planOrParsed) : (planOrParsed || {});
  const checked = new Set(Array.isArray(parsed.checkedClarificationIds) ? parsed.checkedClarificationIds : []);
  return normalizeLongTurnClarifications(value).filter((item) => !checked.has(item.id));
}

function normalizeRequirementLedger(value) {
  const source = value && typeof value === 'object' && Array.isArray(value.requirements)
    ? value.requirements
    : [];
  const requirements = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = normalizeTaskId(item.id);
    const text = normalizeRequirementText(item.text);
    const status = ['active', 'done', 'resolved'].includes(item.status) ? item.status : '';
    if (!id || !text || !status || seen.has(id)) continue;
    seen.add(id);
    requirements.push({
      id,
      text,
      status,
      source: String(item.source || 'plan'),
      resolvedByClarification: String(item.resolvedByClarification || ''),
      resolutionReason: normalizeRequirementText(item.resolutionReason || '')
    });
  }
  return { schema: 'codex-long-turn-requirements/v1', requirements };
}

function requirementLedgerFingerprint(value) {
  return contentFingerprint(JSON.stringify(normalizeRequirementLedger(value)));
}

function buildInitialLongTurnState(options = {}) {
  const requirementLedger = normalizeRequirementLedger({});
  return {
    requirementLedger,
    requirementLedgerCorrupt: Boolean(options.corrupt),
    requirementLedgerHash: requirementLedgerFingerprint(requirementLedger),
    requirementLedgerInitialized: false,
    requirementStateVersion: 1,
    ledgerOpenCount: 0
  };
}

function reconcileRequirementLedger(parsed, clarifications, previousState, options = {}) {
  const prior = previousState && typeof previousState === 'object' ? previousState : {};
  const hasLedgerObject = Boolean(
    prior.requirementLedger
    && typeof prior.requirementLedger === 'object'
    && !Array.isArray(prior.requirementLedger)
    && prior.requirementLedger.schema === 'codex-long-turn-requirements/v1'
    && Array.isArray(prior.requirementLedger.requirements)
  );
  const hadLedger = prior.requirementLedgerInitialized === true;
  const ledger = normalizeRequirementLedger(prior.requirementLedger);
  const previousHash = String(prior.requirementLedgerHash || '');
  const hasStateEnvelope = prior.requirementStateVersion === 1
    && typeof prior.requirementLedgerInitialized === 'boolean'
    && typeof prior.requirementLedgerCorrupt === 'boolean'
    && hasLedgerObject
    && Boolean(previousHash)
    && previousHash === requirementLedgerFingerprint(ledger);
  const corrupt = Boolean(prior.requirementLedgerCorrupt)
    || (Boolean(options.strictStateEnvelope) && !hasStateEnvelope)
    || (hasLedgerObject && (!previousHash || previousHash !== requirementLedgerFingerprint(ledger)));
  const byId = new Map(ledger.requirements.map((item) => [item.id, { ...item }]));
  const violations = [];
  const trustedClarifications = new Set(normalizeLongTurnClarifications(clarifications).map((item) => item.id));
  const appliedClarifications = new Set(parsed.checkedClarificationIds || []);

  if (corrupt) violations.push('Журнал требований повреждён или его контрольная сумма не совпадает.');
  for (const id of parsed.duplicateTaskIds || []) violations.push(`Идентификатор TASK:${id} встречается в плане несколько раз.`);

  for (const resolution of parsed.resolutionItems || []) {
    const existing = byId.get(resolution.taskId);
    if (!resolution.checked) {
      violations.push(`Директива RESOLVES:${resolution.taskId} не отмечена выполненной.`);
      continue;
    }
    if (!trustedClarifications.has(resolution.clarificationId) || !appliedClarifications.has(resolution.clarificationId)) {
      violations.push(`RESOLVES:${resolution.taskId} не подтверждён применённым уточнением CLARIFICATION:${resolution.clarificationId}.`);
      continue;
    }
    if (!existing) {
      violations.push(`RESOLVES:${resolution.taskId} ссылается на неизвестное требование.`);
      continue;
    }
    if (!resolution.reason) {
      violations.push(`RESOLVES:${resolution.taskId} должен содержать причину изменения.`);
      continue;
    }
    if (existing.status === 'resolved') {
      if (existing.resolvedByClarification !== resolution.clarificationId
        || existing.resolutionReason !== resolution.reason) {
        violations.push(`RESOLVES:${resolution.taskId} уже зафиксирован другим уточнением или с другой причиной.`);
      }
      continue;
    }
    existing.status = 'resolved';
    existing.resolvedByClarification = resolution.clarificationId;
    existing.resolutionReason = resolution.reason;
    byId.set(existing.id, existing);
  }

  const currentTasks = new Map();
  for (const task of parsed.taskItems || []) {
    if (TEMPLATE_CHECKLIST_ITEMS.includes(task.text)) continue;
    if (currentTasks.has(task.taskId)) continue;
    currentTasks.set(task.taskId, task);
    const existing = byId.get(task.taskId);
    if (!existing) {
      byId.set(task.taskId, {
        id: task.taskId,
        text: task.text,
        status: task.checked ? 'done' : 'active',
        source: task.explicitId ? 'task-id' : 'legacy',
        resolvedByClarification: '',
        resolutionReason: ''
      });
      continue;
    }
    if (existing.text !== task.text) {
      violations.push(`Текст незаменяемого требования TASK:${task.taskId} изменён. Было: ${existing.text}`);
      continue;
    }
    if (existing.status === 'resolved') {
      violations.push(`Уже закрытый через RESOLVES пункт TASK:${task.taskId} снова использован.`);
      continue;
    }
    existing.status = task.checked ? 'done' : 'active';
    byId.set(existing.id, existing);
  }

  for (const requirement of byId.values()) {
    if (requirement.status === 'active' && !currentTasks.has(requirement.id)) {
      violations.push(`Незавершённое требование TASK:${requirement.id} исчезло из плана: ${requirement.text}`);
    }
  }

  const requirements = [...byId.values()];
  const nextLedger = { schema: 'codex-long-turn-requirements/v1', requirements };
  const bootstrapped = !hadLedger
    && parsed.managed
    && parsed.templatePlaceholderCount === 0
    && requirements.length > 0;
  const openRequirements = requirements.filter((item) => item.status === 'active');
  return {
    bootstrapped,
    corrupt,
    hash: requirementLedgerFingerprint(nextLedger),
    ledger: nextLedger,
    openRequirements,
    requireBootstrapBlock: bootstrapped && Boolean(options.requireBootstrapBlock),
    violations
  };
}

function hasFinalMarker(message, marker) {
  const lines = String(message || '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return Boolean(lines.length && lines[lines.length - 1].trim().toUpperCase() === marker);
}

function hasLongTurnControlMarker(text) {
  return /\[\[\s*AUTO_CONTINUE_(?:DONE|BLOCKED)\s*\]\]/i.test(String(text || ''));
}

function longTurnControlOutcome(text) {
  if (hasFinalMarker(text, DONE_MARKER)) return 'complete';
  if (hasFinalMarker(text, BLOCKED_MARKER)) return 'blocked';
  return '';
}

function stripLongTurnControlMarkers(text) {
  return String(text || '')
    .replace(CONTROL_MARKER_LINE_RE, '')
    .replace(CONTROL_MARKER_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildLongTurnPlanTemplate() {
  return [
    PLAN_SENTINEL,
    '# План текущей длинной задачи',
    '',
    'LONG_TURN_STATUS: IN_PROGRESS',
    'LONG_TURN_VERIFICATION: PENDING',
    'LONG_TURN_VERIFICATION_REASON:',
    'LONG_TURN_BLOCKER:',
    '',
    '## Источники и требования',
    ...TEMPLATE_CHECKLIST_ITEMS.slice(0, 2).map((item) => `- [ ] ${item}`),
    '',
    '## Выполнение',
    ...TEMPLATE_CHECKLIST_ITEMS.slice(2).map((item) => `- [ ] ${item}`),
    '',
    '> Не удаляй служебную сигнатуру и не ставь COMPLETE, пока ниже остаётся хотя бы один `- [ ]`.'
  ].join('\n');
}

function buildLongTurnPromptContract(planFile) {
  return [
    '',
    '---',
    'РЕЖИМ ДЛИННОГО ХОДА (контролируется Stop-хуком):',
    `Рабочий план этой задачи: ${String(planFile || '')}`,
    'В самом начале перечитай исходный запрос и все относящиеся к нему планы, спецификации и документацию проекта. Если пользователь потребовал выполнить весь план проекта, перенеси в рабочий чек-лист ВСЕ его обязательные пункты, а не только ближайший этап.',
    'Замени общие стартовые пункты плана точным, предметным чек-листом. Каждому реальному требованию дай стабильный уникальный идентификатор: `- [ ] [TASK:T001] ...`. Не меняй идентификатор или смысл пункта после регистрации и отмечай `[x]` только после фактического выполнения и проверки.',
    'Не удаляй незавершённые пункты: Stop-хук хранит отдельный журнал уже обнаруженных требований. Если пользовательское уточнение действительно отменяет или заменяет старый пункт, отметь само уточнение и добавь отдельную строку `- [x] [RESOLVES:T001][CLARIFICATION:<id>] конкретная причина`; новый заменяющий результат оформи новым `TASK:id`.',
    'Не завершай ход промежуточным отчётом, пока есть `- [ ]`, активное требование в журнале, незавершённая документация, непройденные проверки или недоставленные пользователю результаты. После каждого существенного шага обновляй файл плана.',
    `Не удаляй и не изменяй первую служебную строку плана: ${PLAN_SENTINEL}`,
    'Полное завершение: стартовые общие пункты заменены предметными требованиями, ровно один статус `LONG_TURN_STATUS: COMPLETE`, нет незакрытых пунктов, `LONG_TURN_VERIFICATION: PASS` (или `NOT_REQUIRED` и непустой `LONG_TURN_VERIFICATION_REASON: ...`), а последняя непустая строка финального ответа — `[[AUTO_CONTINUE_DONE]]`.',
    'Если во время работы пришло уточнение с идентификатором `CLARIFICATION:<id>`, добавь его отдельным пунктом `- [ ] [CLARIFICATION:<id>] ...`, примени изменение и лишь затем отметь этот точный пункт `[x]`.',
    'Настоящий внешний блокер: только когда безопасные варианты исчерпаны и без решения/секрета пользователя продолжить нельзя. Тогда оставь незакрытый пункт, поставь `LONG_TURN_STATUS: BLOCKED`, заполни `LONG_TURN_BLOCKER: ...`, а последней строкой ответа напиши `[[AUTO_CONTINUE_BLOCKED]]`.',
    'Stop-хук вернёт тебя в этот же ход, если формальные условия не выполнены. Продолжай следующий конкретный пункт, а не повторяй тот же итог.'
  ].join('\n');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildLongTurnHookConfig(options = {}) {
  const requiredPaths = ['nodeBin', 'hookScript', 'planFile', 'stateFile', 'autoContinueFile', 'clarificationFile'];
  for (const name of requiredPaths) {
    if (!path.isAbsolute(String(options[name] || ''))) {
      throw new Error(`${name} must be an absolute path`);
    }
  }
  const requestedTimeout = Number(options.timeoutSeconds);
  const requestedMaxNoProgress = Number(options.maxNoProgress);
  const timeoutSeconds = Math.max(
    1,
    Math.min(600, Number.isFinite(requestedTimeout) ? Math.trunc(requestedTimeout) : 15)
  );
  const maxNoProgress = Math.max(
    0,
    Number.isFinite(requestedMaxNoProgress) ? Math.trunc(requestedMaxNoProgress) : 8
  );
  const commandArgs = [
    options.nodeBin,
    options.hookScript,
    '--plan', options.planFile,
    '--state', options.stateFile,
    '--auto-continue', options.autoContinueFile,
    '--clarifications', options.clarificationFile,
    '--topic-key', String(options.topicKey || ''),
    '--bot-turn-id', String(options.botTurnId || ''),
    '--max-no-progress', String(maxNoProgress)
  ];
  if (options.requireStateEnvelope) commandArgs.push('--require-state-envelope');
  const command = commandArgs.map(shellQuote).join(' ');
  const statusMessage = 'Проверяю полноту плана длинной задачи';
  return {
    command,
    override: `hooks.Stop=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeoutSeconds},statusMessage=${JSON.stringify(statusMessage)}}]}]`
  };
}

function contentFingerprint(text) {
  return crypto
    .createHash('sha256')
    .update(String(text || '').replace(/\r\n/g, '\n').trim())
    .digest('hex');
}

function clarificationFingerprint(value) {
  return contentFingerprint(JSON.stringify(normalizeLongTurnClarifications(value)));
}

function planProgressFingerprint(planText, clarifications, ledgerResult = {}) {
  const parsed = parseLongTurnPlan(planText);
  return contentFingerprint(JSON.stringify({
    managed: parsed.managed,
    status: parsed.status,
    verification: parsed.verification,
    hasVerificationReason: Boolean(parsed.verificationReason),
    checkboxCount: parsed.checkboxCount,
    checkedCount: Math.max(0, parsed.checkboxCount - parsed.uncheckedItems.length),
    uncheckedCount: parsed.uncheckedItems.length,
    templatePlaceholderCount: parsed.templatePlaceholderCount,
    checkedClarificationCount: parsed.checkedClarificationIds.length,
    pendingClarificationCount: pendingLongTurnClarifications(parsed, clarifications).length,
    clarificationFingerprint: clarificationFingerprint(clarifications),
    ledgerOpenCount: Array.isArray(ledgerResult.openRequirements) ? ledgerResult.openRequirements.length : 0,
    ledgerViolationCount: Array.isArray(ledgerResult.violations) ? ledgerResult.violations.length : 0,
    ledgerCorrupt: Boolean(ledgerResult.corrupt),
    // Counts alone are insufficient: one task may be completed while another is
    // discovered, leaving the same open/checked totals. The immutable requirement
    // ledger hash records that semantic progress without being reset by cosmetic
    // prose edits outside the managed checklist.
    requirementLedgerHash: String(
      ledgerResult.hash
      || (ledgerResult.ledger ? requirementLedgerFingerprint(ledgerResult.ledger) : '')
    )
  }));
}

function nextProgressState(turnId, planText, clarifications, previousState, ledgerResult = {}) {
  const prior = previousState && typeof previousState === 'object' ? previousState : {};
  const fingerprint = planProgressFingerprint(planText, clarifications, ledgerResult);
  const sameTurn = String(prior.turnId || '') === String(turnId || '');
  const samePlan = sameTurn && prior.planFingerprint === fingerprint;
  return {
    turnId: String(turnId || ''),
    planFingerprint: fingerprint,
    unchangedStops: samePlan ? Number(prior.unchangedStops || 0) + 1 : 1,
    blockedStops: sameTurn ? Number(prior.blockedStops || 0) + 1 : 1,
    requirementLedger: ledgerResult.ledger,
    requirementLedgerCorrupt: Boolean(ledgerResult.corrupt),
    requirementLedgerHash: String(ledgerResult.hash || ''),
    requirementLedgerInitialized: Boolean(
      (previousState && previousState.requirementLedgerInitialized)
      || ledgerResult.bootstrapped
    ),
    requirementStateVersion: 1,
    ledgerOpenCount: Array.isArray(ledgerResult.openRequirements) ? ledgerResult.openRequirements.length : 0,
    updatedAt: new Date().toISOString()
  };
}

function incompleteReason(parsed, options = {}) {
  const planPath = String(options.planPath || '').trim();
  const clarificationPath = String(options.clarificationPath || '').trim();
  const pendingClarifications = Array.isArray(options.pendingClarifications) ? options.pendingClarifications : [];
  const ledgerResult = options.ledgerResult && typeof options.ledgerResult === 'object' ? options.ledgerResult : {};
  const hasDoneMarker = Boolean(options.hasDoneMarker);
  const lines = [
    'Длинная задача ещё не завершена. Не заканчивай текущий ход и не ограничивайся промежуточным отчётом.'
  ];
  if (!parsed.managed) {
    lines.push(`Сначала создай или восстанови управляемый план${planPath ? ` в ${planPath}` : ''}. Его первая служебная строка должна быть в точности: ${PLAN_SENTINEL}`);
    lines.push('Перечитай запрос пользователя и все относящиеся к нему планы, спецификации и документацию проекта, затем внеси каждый обязательный пункт в чек-лист.');
  } else {
    if (parsed.statusCount !== 1) {
      lines.push('В плане должна быть ровно одна строка LONG_TURN_STATUS: IN_PROGRESS, COMPLETE или BLOCKED. Исправь её.');
    } else if (!parsed.checkboxCount) {
      lines.push('В плане нет ни одного реального пункта чек-листа. Перенеси в него обязательные требования задачи и документации.');
    } else if (parsed.templatePlaceholderCount > 0) {
      lines.push('В плане остались общие стартовые пункты шаблона. Не отмечай их формально: замени их предметными требованиями из запроса, планов, спецификаций и документации проекта.');
    } else if (parsed.status === 'COMPLETE' && !['PASS', 'NOT_REQUIRED'].includes(parsed.verification)) {
      lines.push('Перед завершением укажи LONG_TURN_VERIFICATION: PASS после реальных проверок или NOT_REQUIRED с обоснованием в плане.');
    } else if (parsed.status === 'COMPLETE' && parsed.verification === 'NOT_REQUIRED' && !parsed.verificationReason) {
      lines.push('Для LONG_TURN_VERIFICATION: NOT_REQUIRED обязательно заполни LONG_TURN_VERIFICATION_REASON: конкретным обоснованием.');
    } else if (parsed.status === 'COMPLETE' && parsed.uncheckedItems.length) {
      lines.push('План ошибочно помечен COMPLETE, хотя в нём остались незакрытые пункты. Верни статус IN_PROGRESS и выполни их.');
    } else if (parsed.status !== 'COMPLETE') {
      lines.push(`Текущий статус плана: ${parsed.status}.`);
    }
  }
  if (ledgerResult.requireBootstrapBlock) {
    lines.push('Stop-хук впервые зафиксировал текущие предметные пункты в отдельном журнале требований. Ещё раз сверь их с исходным запросом и всей документацией; завершение будет проверено на следующей границе Stop.');
  }
  if (Array.isArray(ledgerResult.violations) && ledgerResult.violations.length) {
    lines.push('Журнал требований не позволяет завершить ход:');
    for (const violation of ledgerResult.violations.slice(0, 6)) lines.push(`- ${violation}`);
    if (ledgerResult.violations.length > 6) lines.push(`- …и ещё нарушений: ${ledgerResult.violations.length - 6}`);
    lines.push('Восстанови пропавший пункт в виде `- [ ] [TASK:<id>] прежний текст`. Если его отменило реальное уточнение пользователя, отметь уточнение и добавь `- [x] [RESOLVES:<id>][CLARIFICATION:<id>] конкретная причина`.');
  }
  if (Array.isArray(ledgerResult.openRequirements) && ledgerResult.openRequirements.length) {
    lines.push(`В отдельном журнале остаётся активных требований: ${ledgerResult.openRequirements.length}.`);
  }
  if (ledgerResult.ledger && Array.isArray(ledgerResult.ledger.requirements)
    && ledgerResult.ledger.requirements.length === 0) {
    lines.push('В журнале нет ни одного реального требования TASK. Перенеси предметные результаты задачи в строки `- [ ] [TASK:T001] ...`; служебные строки CLARIFICATION сами по себе не доказывают выполнение проекта.');
  }
  if (pendingClarifications.length) {
    lines.push('Во время выполнения пришли новые уточнения. Не завершай ход, пока каждое не внесено в план, применено и отмечено точным пунктом `[x]`:');
    let remainingTextBudget = 24000;
    let shownClarifications = 0;
    for (const item of pendingClarifications.slice(0, 6)) {
      if (remainingTextBudget <= 0) break;
      const shownText = item.text.slice(0, Math.min(6000, remainingTextBudget));
      remainingTextBudget -= shownText.length;
      shownClarifications += 1;
      lines.push('');
      lines.push(`[CLARIFICATION:${item.id}]`);
      lines.push(shownText);
      if (shownText.length < item.text.length) {
        lines.push(`Текст сокращён в сообщении Stop-хука; полный вариант сохранён${clarificationPath ? ` в ${clarificationPath}` : ' во входящем файле уточнений'}.`);
      }
      const summary = item.text.replace(/\s+/g, ' ').trim().slice(0, 180);
      lines.push(`Добавь в план: - [ ] [CLARIFICATION:${item.id}] ${summary}`);
    }
    if (pendingClarifications.length > shownClarifications) {
      lines.push(`И ещё уточнений: ${pendingClarifications.length - shownClarifications}. Прочитай полный входящий файл${clarificationPath ? ` ${clarificationPath}` : ''}.`);
    }
  }
  if (parsed.uncheckedItems.length) {
    lines.push('Ближайшие незакрытые пункты:');
    for (const item of parsed.uncheckedItems.slice(0, 6)) lines.push(`- ${item}`);
    if (parsed.uncheckedItems.length > 6) lines.push(`- …и ещё ${parsed.uncheckedItems.length - 6}`);
  }
  if (parsed.managed && parsed.status === 'COMPLETE' && parsed.checkboxCount > 0 && !parsed.uncheckedItems.length && !hasDoneMarker) {
    lines.push(`План закрыт, но в финальном ответе нет отдельной строки ${DONE_MARKER}. Проверь результат и добавь маркер только если действительно выполнены код, проверки и требуемая документация.`);
  } else {
    lines.push('Продолжи следующий конкретный пункт, проверь результат и сразу обнови план.');
  }
  lines.push(`Завершение разрешено только при статусе COMPLETE, отсутствии "- [ ]" и маркере ${DONE_MARKER}. При настоящем внешнем блокере, требующем решения пользователя, поставь статус BLOCKED и маркер ${BLOCKED_MARKER}.`);
  return lines.join('\n');
}

function evaluateLongTurnStop(options = {}) {
  const enabled = Boolean(options.autoContinueEnabled);
  const previousState = options.previousState && typeof options.previousState === 'object'
    ? options.previousState
    : {};
  if (!enabled) {
    return { block: false, outcome: 'disabled', reason: '', nextState: previousState };
  }

  const lastAssistantMessage = String(options.lastAssistantMessage || '');
  const planText = String(options.planText || '');
  const parsed = parseLongTurnPlan(planText);
  const clarifications = normalizeLongTurnClarifications(options.clarifications);
  const pendingClarifications = pendingLongTurnClarifications(parsed, clarifications);
  const ledgerResult = reconcileRequirementLedger(parsed, clarifications, previousState, {
    requireBootstrapBlock: options.requireLedgerBootstrapBlock,
    strictStateEnvelope: options.strictRequirementState
  });
  const nextState = nextProgressState(options.turnId, planText, clarifications, previousState, ledgerResult);
  const ledgerAllowsTerminalOutcome = !ledgerResult.corrupt
    && !ledgerResult.requireBootstrapBlock
    && ledgerResult.violations.length === 0;

  if (
    parsed.managed
    && parsed.statusCount === 1
    && parsed.checkboxCount > 0
    && parsed.templatePlaceholderCount === 0
    && parsed.status === 'BLOCKED'
    && parsed.uncheckedItems.length > 0
    && parsed.blockerCount === 1
    && Boolean(parsed.blocker)
    && pendingClarifications.length === 0
    && ledgerAllowsTerminalOutcome
    && ledgerResult.openRequirements.length > 0
    && hasFinalMarker(lastAssistantMessage, BLOCKED_MARKER)
  ) {
    return { block: false, outcome: 'blocked', reason: '', nextState, plan: parsed };
  }

  if (
    parsed.managed
    && parsed.statusCount === 1
    && parsed.checkboxCount > 0
    && parsed.templatePlaceholderCount === 0
    && parsed.status === 'COMPLETE'
    && ['PASS', 'NOT_REQUIRED'].includes(parsed.verification)
    && (parsed.verification !== 'NOT_REQUIRED' || Boolean(parsed.verificationReason))
    && parsed.uncheckedItems.length === 0
    && pendingClarifications.length === 0
    && ledgerAllowsTerminalOutcome
    && ledgerResult.ledger.requirements.length > 0
    && ledgerResult.openRequirements.length === 0
    && hasFinalMarker(lastAssistantMessage, DONE_MARKER)
  ) {
    return { block: false, outcome: 'complete', reason: '', nextState, plan: parsed };
  }

  const maxNoProgress = Math.max(0, Number(options.maxNoProgress || 0));
  const repeatedWithoutProgress = maxNoProgress > 0 && nextState.unchangedStops > maxNoProgress;
  const noProgressDiagnostic = repeatedWithoutProgress
    ? [
      '',
      `Диагностика: содержимое требований не меняется уже ${nextState.unchangedStops} Stop-границ.`,
      'Это не разрешает завершить незакрытый физический ход: выполни следующий проверяемый пункт, исправь план или оформи настоящий BLOCKED с конкретным внешним решением владельца.'
    ].join('\n')
    : '';

  return {
    block: true,
    outcome: 'incomplete',
    reason: `${incompleteReason(parsed, {
      hasDoneMarker: hasFinalMarker(lastAssistantMessage, DONE_MARKER),
      clarificationPath: options.clarificationPath,
      ledgerResult,
      pendingClarifications,
      planPath: options.planPath
    })}${noProgressDiagnostic}`,
    nextState,
    plan: parsed,
    pendingClarifications
  };
}

function longTurnHookValidationOutcome(options = {}) {
  const hookState = options.hookState && typeof options.hookState === 'object' ? options.hookState : {};
  const reported = longTurnControlOutcome(options.assistantText);
  if (!['complete', 'blocked'].includes(reported)) return '';
  if (hookState.hookBlocked !== false || hookState.hookOutcome !== reported) return '';
  if (String(hookState.botTurnId || '') !== String(options.botTurnId || '')) return '';
  if (hookState.assistantFingerprint !== contentFingerprint(options.assistantText)) return '';
  if (hookState.validatedPlanFingerprint !== contentFingerprint(options.planText)) return '';
  if (hookState.clarificationFingerprint !== clarificationFingerprint(options.clarifications)) return '';
  if (hookState.requirementStateVersion !== 1) return '';
  if (hookState.requirementLedgerInitialized !== true) return '';
  if (typeof hookState.requirementLedgerCorrupt !== 'boolean' || hookState.requirementLedgerCorrupt) return '';
  if (!hookState.requirementLedger
    || typeof hookState.requirementLedger !== 'object'
    || Array.isArray(hookState.requirementLedger)
    || hookState.requirementLedger.schema !== 'codex-long-turn-requirements/v1'
    || !Array.isArray(hookState.requirementLedger.requirements)) return '';
  if (!hookState.requirementLedgerHash
    || hookState.requirementLedgerHash !== requirementLedgerFingerprint(hookState.requirementLedger)) return '';
  if (reported === 'complete' && Number(hookState.ledgerOpenCount) !== 0) return '';
  if (reported === 'blocked' && !(Number(hookState.ledgerOpenCount) > 0)) return '';
  return reported;
}

function evaluateLongTurnDirect(options = {}) {
  const reported = longTurnControlOutcome(options.assistantText);
  const evaluated = evaluateLongTurnStop({
    autoContinueEnabled: true,
    clarificationPath: options.clarificationPath,
    clarifications: options.clarifications,
    lastAssistantMessage: options.assistantText,
    maxNoProgress: 0,
    planPath: options.planPath,
    planText: options.planText,
    previousState: options.previousState,
    requireLedgerBootstrapBlock: options.requireLedgerBootstrapBlock,
    strictRequirementState: options.strictRequirementState,
    turnId: options.turnId
  });
  return {
    nextState: evaluated.nextState || options.previousState || {},
    outcome: ['complete', 'blocked'].includes(reported) && evaluated.outcome === reported ? reported : ''
  };
}

function longTurnDirectValidationOutcome(options = {}) {
  return evaluateLongTurnDirect(options).outcome;
}

module.exports = {
  BLOCKED_MARKER,
  buildInitialLongTurnState,
  DONE_MARKER,
  PLAN_SENTINEL,
  buildLongTurnHookConfig,
  buildLongTurnPlanTemplate,
  buildLongTurnPromptContract,
  clarificationFingerprint,
  contentFingerprint,
  evaluateLongTurnStop,
  evaluateLongTurnDirect,
  hasLongTurnControlMarker,
  longTurnDirectValidationOutcome,
  longTurnHookValidationOutcome,
  longTurnControlOutcome,
  normalizeLongTurnClarifications,
  pendingLongTurnClarifications,
  parseLongTurnPlan,
  requirementLedgerFingerprint,
  stripLongTurnControlMarkers
};
