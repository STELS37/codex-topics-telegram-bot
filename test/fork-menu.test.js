'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { loadJsonWithBackup, saveJsonDurable } = require('../lib/durable-json');
const {
  buildForkMenuKeyboard,
  buildForkMenuPage,
  sortForkCandidates
} = require('../lib/fork-menu');
const { createForkMenuStateStore } = require('../lib/fork-menu-state');
const { indexSessionFiles } = require('../lib/session-file-index');
const {
  observeTopicActivity,
  topicActivityMessageId,
  topicActivityMs
} = require('../lib/topic-activity');

function candidate(key, name, activityMs, mtimeMs = activityMs) {
  return {
    key,
    topicName: name,
    sessionId: `session-${key}`,
    activityMs,
    mtimeMs,
    label: `${name} · ${key.split(':').pop()}`
  };
}

test('fork candidates follow observed Telegram activity instead of active-job state or session mtime', () => {
  const candidates = [
    { ...candidate('-100:1', 'Старая активная job', 100, 900), busy: true },
    candidate('-100:2', 'Последний чат', 800, 200),
    candidate('-100:3', 'Средний чат', 500, 700)
  ];

  assert.deepEqual(
    sortForkCandidates(candidates).map((item) => item.key),
    ['-100:2', '-100:3', '-100:1']
  );
});

test('fork candidates use Telegram message id to break same-second activity ties', () => {
  const older = { ...candidate('-100:1', 'Раньше', 800), activityMessageId: 40 };
  const newer = { ...candidate('-100:2', 'Позже', 800), activityMessageId: 41 };

  assert.deepEqual(sortForkCandidates([older, newer]).map((item) => item.key), [
    '-100:2',
    '-100:1'
  ]);
});

test('fork candidates fall back to session mtime before Telegram activity is observed', () => {
  const older = candidate('-100:1', 'Старая', 0, 100);
  const newer = candidate('-100:2', 'Новая', 0, 200);

  assert.deepEqual(sortForkCandidates([older, newer]).map((item) => item.key), [
    '-100:2',
    '-100:1'
  ]);
});

test('fork menu searches case-insensitively by topic name, topic number, full key, and session id', () => {
  const candidates = [
    candidate('-100:239', 'Транспортный учёт', 300),
    candidate('-100:4002', 'Codex', 200),
    {
      ...candidate('-100:777', 'Другое', 100),
      sessionId: '019abc-special-session'
    }
  ];

  assert.deepEqual(
    buildForkMenuPage(candidates, { query: 'ТРАНСПОРТ', pageSize: 10 }).items.map((item) => item.key),
    ['-100:239']
  );
  assert.deepEqual(
    buildForkMenuPage(candidates, { query: '4002', pageSize: 10 }).items.map((item) => item.key),
    ['-100:4002']
  );
  assert.deepEqual(
    buildForkMenuPage(candidates, { query: '-100:239', pageSize: 10 }).items.map((item) => item.key),
    ['-100:239']
  );
  assert.deepEqual(
    buildForkMenuPage(candidates, { query: '019abc', pageSize: 10 }).items.map((item) => item.key),
    ['-100:777']
  );
});

test('numeric topic search does not match the Telegram supergroup prefix', () => {
  const candidates = [
    candidate('-1001234567890:239', 'Транспорт', 300),
    candidate('-1001234567890:4002', 'Codex', 200),
    candidate('-1009999999999:100', 'Тема сто', 100)
  ];

  assert.deepEqual(
    buildForkMenuPage(candidates, { query: '100', pageSize: 10 }).items.map((item) => item.key),
    ['-1009999999999:100']
  );
});

test('search ignores visual metadata such as engine labels and dates', () => {
  const candidates = [
    {
      ...candidate('-100:1', 'Финансы', 200),
      label: 'Финансы · 019abc · 27.07, 14:00 · GPT'
    },
    {
      ...candidate('-100:2', 'GPT отчёты', 100),
      label: 'GPT отчёты · 019def · 27.07, 13:00 · GPT'
    }
  ];

  assert.deepEqual(
    buildForkMenuPage(candidates, { query: 'gpt', pageSize: 10 }).items.map((item) => item.key),
    ['-100:2']
  );
});

test('fork menu exposes every candidate through bounded pages', () => {
  const candidates = Array.from(
    { length: 38 },
    (_, index) => candidate(`-100:${index + 1}`, `Тема ${index + 1}`, 1000 - index)
  );

  const first = buildForkMenuPage(candidates, { page: 0, pageSize: 15 });
  const middle = buildForkMenuPage(candidates, { page: 1, pageSize: 15 });
  const last = buildForkMenuPage(candidates, { page: 2, pageSize: 15 });

  assert.equal(first.total, 38);
  assert.equal(first.pageCount, 3);
  assert.equal(first.items.length, 15);
  assert.equal(middle.items.length, 15);
  assert.equal(last.items.length, 8);
  assert.equal(last.start, 31);
  assert.equal(last.end, 38);
});

test('a newly created session appears when candidates are rebuilt', () => {
  const existing = [candidate('-100:1', 'Первая', 100)];
  const before = buildForkMenuPage(existing, { pageSize: 15 });
  const after = buildForkMenuPage([
    ...existing,
    candidate('-100:2', 'Новая сессия', 200)
  ], { pageSize: 15 });

  assert.deepEqual(before.items.map((item) => item.key), ['-100:1']);
  assert.deepEqual(after.items.map((item) => item.key), ['-100:2', '-100:1']);
  assert.equal(after.total, 2);
});

test('fork menu clamps a stale page after sessions disappear', () => {
  const candidates = Array.from(
    { length: 16 },
    (_, index) => candidate(`-100:${index + 1}`, `Тема ${index + 1}`, 1000 - index)
  );

  const page = buildForkMenuPage(candidates.slice(0, 7), { page: 2, pageSize: 15 });

  assert.equal(page.page, 0);
  assert.equal(page.pageCount, 1);
  assert.equal(page.items.length, 7);
});

test('older delayed Telegram updates never move a topic backwards', () => {
  const activity = {};

  assert.equal(observeTopicActivity(activity, '-100:239', {
    atMs: 2_000,
    messageId: 20,
    direction: 'incoming'
  }), true);
  assert.equal(observeTopicActivity(activity, '-100:239', {
    atMs: 1_000,
    messageId: 30,
    direction: 'incoming'
  }), false);
  assert.equal(observeTopicActivity(activity, '-100:239', {
    atMs: 2_000,
    messageId: 19,
    direction: 'outgoing'
  }), false);

  assert.equal(topicActivityMs(activity, '-100:239'), 2_000);
  assert.equal(topicActivityMessageId(activity, '-100:239'), 20);
  assert.equal(activity['-100:239'].messageId, 20);
});

test('a higher Telegram message id advances activity inside the same second', () => {
  const activity = {};

  assert.equal(observeTopicActivity(activity, '-100:239', {
    atMs: 2_000,
    messageId: 40
  }), true);
  assert.equal(observeTopicActivity(activity, '-100:239', {
    atMs: 2_000,
    messageId: 41
  }), true);
  assert.equal(topicActivityMessageId(activity, '-100:239'), 41);
});

test('generated fork keyboard paginates and keeps every callback within Telegram 64-byte limit', () => {
  const candidates = Array.from(
    { length: 38 },
    (_, index) => candidate(
      `-1001234567890:${2_147_483_647 - index}`,
      `Тема ${index + 1}`,
      1000 - index
    )
  );
  const page = buildForkMenuPage(candidates, { page: 0, pageSize: 15 });
  const keyboard = buildForkMenuKeyboard(page);
  const buttons = keyboard.inline_keyboard.flat();
  const callbacks = buttons.map((button) => button.callback_data);

  for (const callback of callbacks) {
    assert.ok(Buffer.byteLength(callback, 'utf8') <= 64, callback);
  }
  assert.equal(callbacks.filter((value) => value.startsWith('forkfrom:')).length, 15);
  assert.ok(callbacks.includes('forkpage:1'));
  assert.ok(callbacks.includes('forksearch:start'));
});

test('observed Telegram activity survives a process-style reload', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-activity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'topic-activity.json');
  const activity = {};

  observeTopicActivity(activity, '-100:1', { atMs: 500, messageId: 5 });
  saveJsonDurable(file, activity, { backup: true });
  const reloaded = loadJsonWithBackup(file, {});

  assert.equal(topicActivityMs(reloaded, '-100:1'), 500);
});

test('pending fork search and per-message menu view survive a process-style reload', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-menu-state-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fork-menu-state.json');
  const now = () => 10_000;
  const first = createForkMenuStateStore({
    file,
    now,
    searchTtlMs: 0,
    viewTtlMs: 60_000
  });

  first.setSearch('-100:4002:1000000001', {
    createdAt: 10_000,
    menuMessageId: 99,
    view: { page: 1, query: 'транспорт' }
  });
  first.setView('-100:4002:1000000001:99', {
    updatedAt: 10_000,
    page: 1,
    query: 'транспорт'
  });

  const reloaded = createForkMenuStateStore({
    file,
    now,
    searchTtlMs: 0,
    viewTtlMs: 60_000
  });
  assert.equal(reloaded.searches.get('-100:4002:1000000001').menuMessageId, 99);
  assert.equal(reloaded.views.get('-100:4002:1000000001:99').query, 'транспорт');
});

test('persisting a new menu view prunes expired message-specific views', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-menu-prune-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fork-menu-state.json');
  let currentTime = 1_000;
  const store = createForkMenuStateStore({
    file,
    now: () => currentTime,
    searchTtlMs: 0,
    viewTtlMs: 500
  });

  store.setView('old-message', { updatedAt: currentTime, page: 0 });
  currentTime = 2_000;
  store.setView('new-message', { updatedAt: currentTime, page: 1 });

  assert.equal(store.views.has('old-message'), false);
  assert.equal(store.views.has('new-message'), true);
});

test('pending fork search remains owned until the next message or explicit cancellation', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-search-owned-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fork-menu-state.json');
  let currentTime = 1_000;
  const first = createForkMenuStateStore({
    file,
    now: () => currentTime,
    searchTtlMs: 0,
    viewTtlMs: 500
  });
  first.setSearch('search-slot', {
    createdAt: currentTime,
    menuMessageId: 77
  });

  currentTime = 10_000_000;
  const reloaded = createForkMenuStateStore({
    file,
    now: () => currentTime,
    searchTtlMs: 0,
    viewTtlMs: 500
  });
  assert.equal(reloaded.searches.get('search-slot').menuMessageId, 77);
});

test('expired menu view cannot let another user control a still-pending search', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-search-owner-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fork-menu-state.json');
  let currentTime = 1_000;
  const store = createForkMenuStateStore({
    file,
    now: () => currentTime,
    searchTtlMs: 0,
    viewTtlMs: 500
  });
  store.setSearch('-100:4002:111', {
    createdAt: currentTime,
    menuMessageId: 77,
    ownerUserId: '111'
  });
  store.setView('-100:4002:111:77', {
    updatedAt: currentTime,
    ownerUserId: '111',
    page: 0
  });

  currentTime = 10_000;
  const owner = store.ownerForMessage('-100:4002', 77);

  assert.equal(owner, '111');
  assert.notEqual(owner, '222');
  assert.equal(store.searches.has('-100:4002:111'), true);
});

test('session file index supports Codex suffix and Claude exact names', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-session-index-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const codexId = '019f0000-0000-7000-8000-000000000001';
  const claudeId = '019f0000-0000-7000-8000-000000000002';
  const nested = path.join(directory, 'nested');
  fs.mkdirSync(nested);
  const codexFile = path.join(nested, `rollout-2026-07-27T00-00-00-${codexId}.jsonl`);
  const claudeFile = path.join(nested, `${claudeId}.jsonl`);
  fs.writeFileSync(codexFile, '{}\n');
  fs.writeFileSync(claudeFile, '{}\n');

  assert.equal(indexSessionFiles(directory, [codexId], { exact: false }).get(codexId), codexFile);
  assert.equal(indexSessionFiles(directory, [claudeId], { exact: true }).get(claudeId), claudeFile);
  assert.equal(indexSessionFiles(directory, ['missing'], { exact: true }).size, 0);
});

test('bot wiring records activity and rebuilds searchable pages for every render', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

  assert.match(source, /rememberTopicActivityFromMessage\(msg,\s*'incoming'\)/);
  assert.match(source, /rememberTopicActivityFromMessage\(sent,\s*'outgoing'\)/);
  assert.match(source, /Object\.keys\(sessions\)/);
  assert.match(source, /buildForkMenuPage\(sessionForkCandidates\(currentKey\)/);
  assert.match(source, /indexSessionFiles\(\s*CODEX_SESSIONS_DIR/);
  assert.match(source, /const menu = forkMenuMessage\(key,\s*view\)/);
  assert.match(source, /createForkMenuStateStore\(/);
  assert.match(source, /setPendingForkSearch\(/);
  assert.match(source, /bindForkMenuView\(key,\s*userId,\s*nextView,\s*result\.messageId/);
  assert.match(source, /consumePendingForkSearch\(msg,\s*text\)/);
  assert.match(source, /handleForkMenuCallback\(/);
});
