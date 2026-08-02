'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  inferTopicProjectBinding,
  projectBindingPromptSection
} = require('../lib/topic-project-binding');

const fakeFs = {
  existsSync: (p) => [
    '/var/acme/front',
    '/var/acme/front/.git',
    '/opt/codex-topics-telegram-bot',
    '/opt/codex-topics-telegram-bot/.git',
    '/opt/demo-project',
    '/opt/demo-project/src',
    '/opt/demo-project/package.json'
  ].includes(p),
  statSync: () => ({ isDirectory: () => true }),
  realpathSync: (p) => p
};

test('CRM domain binds the topic to the ACME frontend', () => {
  const value = inferTopicProjectBinding({ text: 'работаем https://crm.example.com/onec' }, fakeFs);
  assert.equal(value.root, '/var/acme/front');
  assert.equal(value.id, 'acme-front');
});

test('an ambiguous clarification retains the existing project binding', () => {
  const current = { id: 'acme-front', name: 'ACME CRM', root: '/var/acme/front' };
  const value = inferTopicProjectBinding({ text: 'переделай обмен файлами', currentBinding: current }, fakeFs);
  assert.equal(value.root, '/var/acme/front');
});

test('an explicit absolute project path may intentionally replace the binding', () => {
  const current = { id: 'acme-front', name: 'ACME CRM', root: '/var/acme/front' };
  const value = inferTopicProjectBinding({
    text: 'теперь работаем в /opt/demo-project/src',
    currentBinding: current
  }, fakeFs);
  assert.equal(value.root, '/opt/demo-project');
  assert.equal(value.source, 'explicit-path');
});

test('binding prompt states that short messages are clarifications, not project switches', () => {
  const text = projectBindingPromptSection({ id: 'crm', name: 'CRM', root: '/var/acme/front' }, fakeFs);
  assert.match(text, /ambiguous follow-up messages/);
  assert.match(text, /clarification of the existing project goal/);
  assert.match(text, /Working directory: \/var\/acme\/front/);
});

// Regression: every topic memory file lives inside the bot's own project directory, so a topic
// about another project still mentions the bot path and name. That generic mention used to win
// over the real project and silently moved a live topic into the wrong working directory.
const greenChatFs = {
  existsSync: (p) => [
    '/opt/example_chat',
    '/opt/example_chat/.git',
    '/opt/example_chat/docs',
    '/opt/example_chat/server',
    '/opt/codex-topics-telegram-bot',
    '/opt/codex-topics-telegram-bot/.git',
    '/opt/codex-topics-telegram-bot/data',
    '/opt/codex-topics-telegram-bot/data/topic-memory'
  ].includes(p),
  statSync: () => ({ isDirectory: () => true }),
  realpathSync: (p) => p
};

const greenChatMemory = [
  'Проект Example Chat: корень /opt/example_chat',
  'план /opt/example_chat/docs, сервер /opt/example_chat/server',
  'память топика хранится в /opt/codex-topics-telegram-bot/data/topic-memory'
].join('\n');

test('a stored binding survives a message that only mentions the bot in passing', () => {
  const current = { id: 'example-chat', name: 'Example Chat', root: '/opt/example_chat' };
  const value = inferTopicProjectBinding({
    text: 'ПРОДОЛЖАЙ В СВЯЗКЕ С https://t.me/c/3567440611/68060',
    topicName: 'Codex Topics Telegram Bot',
    memoryText: greenChatMemory,
    currentBinding: current
  }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
});

test('the dominant project path in memory beats an incidental bot name match', () => {
  const value = inferTopicProjectBinding({
    text: 'продолжай автономно',
    topicName: 'Codex Topics Telegram Bot',
    memoryText: greenChatMemory
  }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'memory-dominant-path');
});

test('an explicit Example Chat signal binds the topic to the Example Chat repository', () => {
  const value = inferTopicProjectBinding({ text: 'доводим example_chat до релиза' }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.id, 'example-chat');
});

// Regression (topic 81708 "Сервер", 2026-08-01): the topic drives the OC-Ivan -> DE2 server
// migration, and that work legitimately discusses moving Example Chat, including one quote of the
// Example Chat directory inside a post-mortem about this very bug. The old name-only signal bound
// the topic to /opt/example_chat, so every turn started inside a foreign repository and
// the agent drifted into a Example Chat UI audit instead of the migration.
const migrationMemory = [
  '## ГЛАВНАЯ ЗАДАЧА ТЕМЫ = переезд OC-Ivan -> DE2',
  'Перенос Example Chat: /usr/local/sbin/gc-sync-to-de2.sh, база проверена на DE2',
  'Example Chat: offsite backup работает, restore-drill не доказан',
  'Example Chat: gc-adb-server исправлен и стабилен',
  'Механизм сбоя: бот подставлял «working directory: /opt/example_chat»',
  'Канонический корень проектов на DE2: /srv/projects/<project>'
].join('\n');

test('a migration topic that only names Example Chat is not moved into the Example Chat repository', () => {
  const value = inferTopicProjectBinding({
    text: 'продолжай',
    topicName: 'Сервер',
    memoryText: migrationMemory
  }, greenChatFs);
  assert.equal(value, null);
});

test('a single quoted foreign path in memory never binds the topic', () => {
  const value = inferTopicProjectBinding({
    text: 'почему ты потерял основную задачу?',
    topicName: 'Сервер',
    memoryText: migrationMemory
  }, greenChatFs);
  assert.equal(value, null);
});

test('a project path repeated in memory still binds the topic', () => {
  const value = inferTopicProjectBinding({
    text: 'продолжай',
    topicName: 'Сервер',
    memoryText: [
      '## ГЛАВНАЯ ЗАДАЧА ТЕМЫ = переезд OC-Ivan -> DE2',
      'релиз собирается в /opt/example_chat',
      'тесты лежат в /opt/example_chat/server'
    ].join('\n')
  }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'memory-path');
});

test('a project path dominating memory keeps the stronger dominant-path source', () => {
  const value = inferTopicProjectBinding({
    text: 'продолжай',
    topicName: 'Сервер',
    memoryText: [
      migrationMemory,
      'релиз собирается в /opt/example_chat',
      'тесты лежат в /opt/example_chat/server'
    ].join('\n')
  }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'memory-dominant-path');
});

test('a deliberate topic title still binds the project by name', () => {
  const value = inferTopicProjectBinding({
    text: 'продолжай',
    topicName: 'Example Chat 2',
    memoryText: 'обычная рабочая переписка без путей'
  }, greenChatFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'topic-signal');
  assert.equal(value.evidence, 'Example Chat 2');
});

test('a manual binding is never overwritten by an incidental project mention', () => {
  const current = {
    id: 'oc-ivan-to-de2',
    name: 'Переезд OC-Ivan -> DE2',
    root: '/opt/demo-project',
    source: 'manual-verified'
  };
  const value = inferTopicProjectBinding({
    text: 'продолжай',
    topicName: 'Сервер',
    memoryText: `${migrationMemory}\n/opt/example_chat`,
    currentBinding: current
  }, { ...greenChatFs, existsSync: (p) => greenChatFs.existsSync(p) || ['/opt/demo-project', '/opt/demo-project/.git'].includes(p) });
  assert.equal(value.root, '/opt/demo-project');
  assert.equal(value.source, 'manual-verified');
});

// Regression: the pinned topic is the migration topic, whose every message legitimately names and
// quotes other projects ("перенеси example chat на DE2", "логи в /opt/example_chat/logs").
// Before this guard such a mention silently moved the pinned topic into the mentioned repository.
const pinnedMigration = {
  id: 'oc-ivan-to-de2',
  name: 'Переезд OC-Ivan -> DE2',
  root: '/opt/demo-project',
  source: 'manual-verified'
};
const pinnedFs = {
  ...greenChatFs,
  existsSync: (p) => greenChatFs.existsSync(p)
    || ['/opt/demo-project', '/opt/demo-project/.git', '/opt/example_chat/logs'].includes(p)
};

test('a pinned topic is not moved by naming another project in the message', () => {
  const value = inferTopicProjectBinding({
    text: 'перенеси example chat на DE2 и проверь health',
    topicName: 'Сервер',
    memoryText: migrationMemory,
    currentBinding: pinnedMigration
  }, pinnedFs);
  assert.equal(value.root, '/opt/demo-project');
  assert.equal(value.source, 'manual-verified');
});

test('a pinned topic is not moved by quoting a foreign project path', () => {
  const value = inferTopicProjectBinding({
    text: 'посмотри логи в /opt/example_chat/logs после синка',
    topicName: 'Сервер',
    memoryText: migrationMemory,
    currentBinding: pinnedMigration
  }, pinnedFs);
  assert.equal(value.root, '/opt/demo-project');
  assert.equal(value.source, 'manual-verified');
});

test('an explicit switch instruction still moves a pinned topic by name', () => {
  const value = inferTopicProjectBinding({
    text: 'переключись на проект example chat',
    topicName: 'Сервер',
    memoryText: migrationMemory,
    currentBinding: pinnedMigration
  }, pinnedFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'explicit-signal');
});

test('an explicit switch instruction still moves a pinned topic by path', () => {
  const value = inferTopicProjectBinding({
    text: 'теперь работаем в /opt/example_chat',
    topicName: 'Сервер',
    memoryText: migrationMemory,
    currentBinding: pinnedMigration
  }, pinnedFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'explicit-path');
});

test('a non-pinned binding is still correctable by naming the right project', () => {
  const value = inferTopicProjectBinding({
    text: 'это про example chat, а не про бота',
    topicName: 'Сервер',
    memoryText: migrationMemory,
    currentBinding: { id: 'codex-topics-telegram-bot', name: 'Bot', root: '/opt/codex-topics-telegram-bot', source: 'topic-signal' }
  }, pinnedFs);
  assert.equal(value.root, '/opt/example_chat');
  assert.equal(value.source, 'explicit-signal');
});
