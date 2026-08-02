'use strict';

const DEFAULT_MAX_ITEMS = 72;
const DEFAULT_MAX_CHARS = 48_000;
const DEFAULT_MAX_ITEM_CHARS = 1_600;
const DEFAULT_RECENT_ITEMS = 28;
const DEFAULT_MAX_SESSIONS = 12;
const SUMMARY_MARKER = 'Relevant continuation context:';
const CONTROL_MARKERS = [
  'Telegram bot context notice:',
  'Cumulative recovery ledger from retired model sessions:',
  'Automatic compact context from retired',
  'Session continuity after compact reset:',

  'User message:',
  '--- session memory',
  '--- end session memory'
];
const DISPOSABLE_LINE_RE = /^(?:No response requested\.?|Continue from where you left off\.?|The current run starts as a new|Treat the compact context as|If a detail is missing|Retired session:|Session size:|Source session:|Source file size:|Compression strategy:|This is an automatically extracted)/i;
const GENERIC_PROGRESS_RE = /(проверяю текущее состояние|проверю фактическое состояние|смотрю точечно|начинаю с проверки|продолжаю работу|изучаю текущ|собираю контекст|смотрю текущую механику|i(?:'ll| will) start by (?:checking|verifying)|let me (?:first )?(?:check|examine) the current|continue from where you left off)/i;
const PLAN_REVIEW_PROGRESS_RE = /(?:i(?:'ll| will)?\s+(?:start by\s+)?(?:read|check|review)|let me\s+(?:first\s+)?(?:read|check|review)).{0,120}(?:working\s+plan|plan\s+file|checklist)|(?:читаю|прочитаю|перечитываю|проверяю|смотрю|изучаю|продолжаю).{0,160}(?:рабоч(?:ий|его)\s+план|файл[а-яё]*\s+план[а-яё]*|чеклист|пункт[а-яё]*\s+план[а-яё]*)|(?:кампани[яию]|T\d+\s*[-–—/]\s*T?\d+).{0,220}(?:читаю|проверяю|смотрю|изучаю).{0,140}(?:правк|дерев|рабоч|стенд)|(?:кампани[яию]|T\d+\s*[-–—/]\s*T?\d+).{0,220}(?:правк|дерев|рабоч|стенд).{0,180}(?:читаю|проверяю|смотрю|изучаю)|(?:правк|дерев|рабоч|стенд).{0,180}(?:читаю|проверяю|смотрю|изучаю).{0,100}(?:кампани[яию]|T\d+)/i;
const CONCRETE_PROGRESS_RE = /(наш[её]л|подтверд|причин|ошиб|исправ|реализ|добав|удал|созда|обнов|измен|тест|build|typecheck|pass|fail|готов|заверш|\b[A-Za-z_$][\w$]*\(|`[^`]+`|\/\w+[\w./-]*)/i;

function oneLine(value, maxChars = DEFAULT_MAX_ITEM_CHARS) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const limit = Math.max(80, Number(maxChars || DEFAULT_MAX_ITEM_CHARS));
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function hasBinaryNoise(value) {
  const text = String(value || '');
  const replacementCount = (text.match(/�/g) || []).length;
  const controlCount = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  return replacementCount >= 4 || controlCount >= 2;
}

function sanitizeRecoveryItem(value) {
  let text = oneLine(value);
  if (!text || hasBinaryNoise(text)) return '';
  const lower = text.toLowerCase();
  let cutAt = text.length;
  for (const marker of CONTROL_MARKERS) {
    const index = lower.indexOf(marker.toLowerCase());
    if (index >= 0) cutAt = Math.min(cutAt, index);
  }
  text = oneLine(text.slice(0, cutAt));
  if (!text || DISPOSABLE_LINE_RE.test(text) || hasBinaryNoise(text)) return '';
  if ((GENERIC_PROGRESS_RE.test(text) || PLAN_REVIEW_PROGRESS_RE.test(text)) && !CONCRETE_PROGRESS_RE.test(text)) return '';
  return text;
}

function normalizedRecoveryItem(value) {
  return oneLine(value, 8_000)
    .replace(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\s+/, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, '<session>')
    .replace(/\b(?:job|turn|toolu|msg)_[a-z0-9_-]+\b/gi, '<id>')
    .toLowerCase();
}

function recoveryItemTimestampMs(value) {
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?\b/);
  if (!match) return 0;
  const parsed = Date.parse(`${match[1]}T${match[2]}:00Z`);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractRecoveryItems(summary) {
  const text = typeof summary === 'string'
    ? summary
    : String(summary && summary.text || '');
  if (!text) return [];
  const markerIndex = text.lastIndexOf(SUMMARY_MARKER);
  const body = markerIndex >= 0
    ? text.slice(markerIndex + SUMMARY_MARKER.length)
    : text;
  return body
    .split(/\r?\n/)
    .filter((line) => /^\s*-\s+/.test(line))
    .map((line) => sanitizeRecoveryItem(line.replace(/^\s*-\s+/, '')))
    .filter(Boolean);
}

function taskTextForItem(item) {
  return oneLine(item && (item.contextRecoveryTaskText || item.messageText) || '', 8_000);
}

function taskStartedAtForItem(item) {
  const raw = item && (item.contextRecoveryTaskStartedAt || item.originalCreatedAt || item.createdAt);
  const parsed = Date.parse(String(raw || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function isCurrentTaskMessage(value, taskText) {
  const task = normalizedRecoveryItem(taskText).replace(/^(?:пользователь|user):\s*/i, '');
  if (task.length < 16) return false;
  const current = normalizedRecoveryItem(value).replace(/^(?:пользователь|user):\s*/i, '');
  return current.includes(task) || task.includes(current);
}

function filterRecoveryItemsForTask(items, item) {
  const startMs = taskStartedAtForItem(item);
  const taskText = taskTextForItem(item);
  return (items || [])
    .map(sanitizeRecoveryItem)
    .filter(Boolean)
    .filter((entry) => {
      const at = recoveryItemTimestampMs(entry);
      if (startMs && at && at + 60_000 < startMs) return false;
      if (taskText && isCurrentTaskMessage(entry, taskText)) return false;
      return true;
    });
}

function recoveryItemPriority(value) {
  const text = String(value || '');
  let score = 0;
  if (/\bПользователь:|\bUser:/i.test(text)) score += 12;
  if (/\bClaude:|\bAssistant:/i.test(text)) score += 3;
  if (/apply_patch|mcp_edit|mcp_write|sed\s+-i|git\s+apply|Правка файлов|файл(?:а|ы)? измен/i.test(text)) score += 10;
  else if (/\bДействие:|\bAction:|tool_use|mcp__/i.test(text)) score += 1;
  if (/\bРезультат инструмента:|\bTool result:/i.test(text)) score += 1;
  if (/(исправ|реализ|добав|удал|созда|обнов|измен|напис|сохрани|внедр|перезапуст|депло|deploy|build|test|тест|typecheck|pass|fail|ошиб|error|diff|commit|rollback|backup|готов|заверш)/i.test(text)) score += 6;
  if (/\b(?:sed -n|grep -n|head -|tail -|ls |cat )/i.test(text)) score -= 2;
  if (GENERIC_PROGRESS_RE.test(text)) score -= 8;
  return score;
}

function dedupeRecoveryItems(items) {
  const result = [];
  const seen = new Set();
  for (const raw of items || []) {
    const text = sanitizeRecoveryItem(raw);
    const key = normalizedRecoveryItem(text);
    if (!text || !key || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function selectLedgerItems(items, options = {}) {
  const maxItems = Math.max(12, Number(options.maxItems || DEFAULT_MAX_ITEMS));
  const maxChars = Math.max(4_000, Number(options.maxChars || DEFAULT_MAX_CHARS));
  const recentItems = Math.max(8, Math.min(maxItems, Number(options.recentItems || DEFAULT_RECENT_ITEMS)));
  const deduped = dedupeRecoveryItems(items).map((text, index) => ({
    text,
    index,
    key: normalizedRecoveryItem(text),
    priority: recoveryItemPriority(text)
  }));
  if (!deduped.length) return [];

  const recentStart = Math.max(0, deduped.length - recentItems);
  const recent = deduped.slice(recentStart).map((entry) => ({ ...entry, recent: true }));
  const older = deduped.slice(0, recentStart);
  const importantOlder = older.filter((entry) => entry.priority >= 4);
  const ordinaryOlder = older.filter((entry) => entry.priority < 4);
  const olderCapacity = Math.max(0, maxItems - recent.length);
  const selectedImportant = importantOlder.slice(-olderCapacity);
  const remainingCapacity = Math.max(0, olderCapacity - selectedImportant.length);
  const selectedOrdinary = ordinaryOlder.slice(-remainingCapacity);
  let selected = [...selectedOrdinary, ...selectedImportant, ...recent]
    .sort((a, b) => a.index - b.index);

  const totalChars = () => selected.reduce((sum, entry) => sum + entry.text.length + 3, 0);
  while (selected.length > 1 && (selected.length > maxItems || totalChars() > maxChars)) {
    let removeIndex = -1;
    let removeScore = Number.POSITIVE_INFINITY;
    for (let index = 0; index < selected.length; index += 1) {
      const entry = selected[index];
      const score = entry.priority + (entry.recent ? 100 : 0) + (entry.index / Math.max(1, deduped.length));
      if (score < removeScore) {
        removeScore = score;
        removeIndex = index;
      }
    }
    if (removeIndex < 0) break;
    selected.splice(removeIndex, 1);
  }
  return selected.sort((a, b) => a.index - b.index).map((entry) => entry.text);
}

function mergeContextRecoveryLedger(item, summary, metadata = {}, options = {}) {
  if (!item || typeof item !== 'object') return summary || { text: '', itemCount: 0, charCount: 0 };
  const maxSessions = Math.max(2, Number(options.maxSessions || DEFAULT_MAX_SESSIONS));
  if (!item.contextRecoveryTaskStartedAt && item.createdAt) {
    item.contextRecoveryTaskStartedAt = String(item.createdAt);
  }
  if (!item.contextRecoveryTaskText && item.messageText) {
    item.contextRecoveryTaskText = String(item.messageText);
  }

  const legacyItems = filterRecoveryItemsForTask(
    Array.isArray(item.contextRecoveryLedgerItems) ? item.contextRecoveryLedgerItems : [],
    item
  );
  const promptSeed = legacyItems.length ? [] : filterRecoveryItemsForTask(extractRecoveryItems(item.prompt), item);
  const latestItems = filterRecoveryItemsForTask(extractRecoveryItems(summary), item);
  const selected = selectLedgerItems([
    ...legacyItems,
    ...promptSeed,
    ...latestItems
  ], options);

  const sessionId = String(metadata.sessionId || metadata.retiredSessionId || '').trim();
  const reason = String(metadata.reason || 'session_reset').trim();
  const sessions = Array.isArray(item.contextRecoveryLedgerSessions)
    ? item.contextRecoveryLedgerSessions.filter((entry) => entry && typeof entry === 'object')
    : [];
  if (sessionId && !sessions.some((entry) => String(entry.sessionId || '') === sessionId)) {
    sessions.push({
      sessionId,
      reason,
      at: String(metadata.at || new Date().toISOString()),
      latestItemCount: latestItems.length
    });
  }

  item.contextRecoveryLedgerVersion = 2;
  item.contextRecoveryLedgerItems = selected;
  item.contextRecoveryLedgerSessions = sessions.slice(-maxSessions);

  if (!selected.length) {
    return {
      text: '',
      itemCount: 0,
      charCount: 0,
      sessionCount: item.contextRecoveryLedgerSessions.length,
      latestItemCount: latestItems.length,
      sourceFile: summary && summary.sourceFile || '',
      scannedBytes: summary && summary.scannedBytes || 0,
      scanMode: summary && summary.scanMode || ''
    };
  }
  const sessionCount = item.contextRecoveryLedgerSessions.length;
  const header = [
    'Cumulative recovery ledger from retired model sessions:',
    `- Sessions merged: ${sessionCount}.`,
    '- This ledger keeps unique facts, decisions, changes and verification results from the current logical task only.',
    '- Continue from this accumulated state. Do not restart broad investigation or repeat completed work.',
    '- Start with the next unfinished action. Progress updates must name a new concrete action or finding, not repeat generic status such as checking the current state.',
    '- Verify only facts that are genuinely missing or may have changed on disk.',
    '',
    SUMMARY_MARKER
  ];
  const text = [...header, ...selected.map((entry) => `- ${entry}`)].join('\n');
  return {
    text,
    itemCount: selected.length,
    charCount: text.length,
    sessionCount,
    latestItemCount: latestItems.length,
    sourceFile: summary && summary.sourceFile || '',
    scannedBytes: summary && summary.scannedBytes || 0,
    scanMode: summary && summary.scanMode || ''
  };
}

module.exports = {
  extractRecoveryItems,
  filterRecoveryItemsForTask,
  mergeContextRecoveryLedger,
  normalizedRecoveryItem,
  recoveryItemPriority,
  recoveryItemTimestampMs,
  sanitizeRecoveryItem,
  selectLedgerItems
};
