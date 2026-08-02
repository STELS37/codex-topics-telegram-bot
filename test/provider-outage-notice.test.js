'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'bot.js'), 'utf8');

// A provider-wide outage keeps the turn alive but silent, which is indistinguishable from a hang.
// The harness isolates the notice block so the delivery contract is testable without Telegram.
function outageHarness(options = {}) {
  const start = source.indexOf('const PROVIDER_OUTAGE_NOTICE_AFTER_MS =');
  const end = source.indexOf('function startProviderWaitWatchdog(', start);
  assert.ok(start >= 0 && end > start, 'provider outage notice source must exist');

  const active = new Map();
  const sent = [];
  const logs = [];
  const persisted = [];

  const api = new Function(
    'env',
    'active',
    'safeSend',
    'persistJobState',
    'formatShortDurationMs',
    'safeErrorMessage',
    'console',
    `${source.slice(start, end)}
return {
  notifyProlongedProviderOutage,
  resolveProviderOutageNotice,
  notifyProlongedProviderOutages,
  providerOutageWaitStartedAt,
  PROVIDER_OUTAGE_NOTICE_AFTER_MS,
  PROVIDER_OUTAGE_NOTICE_REPEAT_MS
};`
  )(
    options.env || {},
    active,
    async (chatId, threadId, text) => {
      if (options.sendFails) throw new Error('telegram 429');
      sent.push({ chatId, threadId, text });
      return { message_id: sent.length };
    },
    (key, state, opts) => persisted.push({ key, opts }),
    (ms) => `${Math.round(ms / 60000)}м`,
    (error) => String(error && error.message || error),
    { log: (line) => logs.push(line), error: (line) => logs.push(line), warn: (line) => logs.push(line) }
  );

  return { api, active, sent, logs, persisted };
}

function waitingState(key, active, overrides = {}) {
  const item = { chatId: 111, threadId: 4002, ...(overrides.item || {}) };
  const state = {
    jobId: 'job-1',
    persistKey: key,
    lastEvent: 'model.provider_outage_wait',
    codexRouteModel: 'claude-opus-5',
    item,
    ...overrides.state
  };
  active.set(key, state);
  return state;
}

test('a short provider wait stays out of the chat', async () => {
  const h = outageHarness();
  const state = waitingState('topic', h.active);
  const t0 = 1000000;

  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, t0), false);
  // Nine minutes is still ordinary route rotation, not an outage worth interrupting the user for.
  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, t0 + 9 * 60 * 1000), false);
  assert.equal(h.sent.length, 0);
});

test('a prolonged provider wait is announced once, not on every watchdog tick', async () => {
  const h = outageHarness();
  const state = waitingState('topic', h.active);
  const t0 = 1000000;

  h.api.providerOutageWaitStartedAt(state, t0);
  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, t0 + 11 * 60 * 1000), true);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Провайдер модели не отвечает/);
  assert.match(h.sent[0].text, /claude-opus-5/);
  assert.equal(h.sent[0].threadId, 4002);

  // Watchdog ticks every 15s; the user must not receive a message per tick.
  for (let i = 1; i <= 20; i += 1) {
    await h.api.notifyProlongedProviderOutage('topic', state, t0 + 11 * 60 * 1000 + i * 15000);
  }
  assert.equal(h.sent.length, 1);

  // A rare reminder is allowed so a multi-hour outage does not look abandoned.
  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, t0 + 45 * 60 * 1000), true);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /Всё ещё жду провайдера/);
});

test('the outage clock survives the state rebuild that every retry performs', async () => {
  const h = outageHarness();
  const first = waitingState('topic', h.active);
  const t0 = 1000000;
  h.api.providerOutageWaitStartedAt(first, t0);

  // A retry builds a brand new state object around the SAME queue item.
  const rebuilt = waitingState('topic', h.active, { item: first.item, state: { jobId: 'job-2' } });
  rebuilt.item = first.item;
  h.active.set('topic', rebuilt);

  assert.equal(await h.api.notifyProlongedProviderOutage('topic', rebuilt, t0 + 11 * 60 * 1000), true);
  assert.match(h.sent[0].text, /11м/);
});

test('a failed notice does not silence the outage', async () => {
  const h = outageHarness({ sendFails: true });
  const state = waitingState('topic', h.active);
  const t0 = 1000000;
  h.api.providerOutageWaitStartedAt(state, t0);

  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, t0 + 11 * 60 * 1000), false);
  // The slot must be released, otherwise one Telegram hiccup mutes the whole episode.
  assert.equal(Number(state.item.providerOutageNoticeAt || 0), 0);
  assert.equal(Number(state.item.providerOutageNoticeCount || 0), 0);
});

test('recovery is confirmed only when a route actually delivered payload', async () => {
  const h = outageHarness();
  const state = waitingState('topic', h.active);
  const t0 = 1000000;
  h.api.providerOutageWaitStartedAt(state, t0);
  await h.api.notifyProlongedProviderOutage('topic', state, t0 + 11 * 60 * 1000);
  assert.equal(h.sent.length, 1);

  assert.equal(h.api.resolveProviderOutageNotice('topic', state), true);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /Связь с провайдером восстановлена/);
  // The episode is closed, so the next outage starts a fresh clock.
  assert.equal(Number(state.item.providerOutageSinceMs || 0), 0);
  assert.equal(Number(state.item.providerOutageNoticeAt || 0), 0);
});

test('recovery stays silent when the user was never told about a wait', () => {
  const h = outageHarness();
  const state = waitingState('topic', h.active);
  h.api.providerOutageWaitStartedAt(state, 1000000);

  assert.equal(h.api.resolveProviderOutageNotice('topic', state), false);
  assert.equal(h.sent.length, 0);
});

test('a topic that is no longer the active owner is not notified', async () => {
  const h = outageHarness();
  const state = waitingState('topic', h.active);
  h.api.providerOutageWaitStartedAt(state, 1000000);
  h.active.set('topic', { jobId: 'other' });

  assert.equal(await h.api.notifyProlongedProviderOutage('topic', state, 1000000 + 11 * 60 * 1000), false);
  assert.equal(h.sent.length, 0);
});

test('payload qualification resolves the outage notice in the real launch path', () => {
  const qualifyStart = source.indexOf('  wakeClaudeProviderOutageWaits(route, state.persistKey');
  assert.ok(qualifyStart >= 0);
  const block = source.slice(qualifyStart, qualifyStart + 400);
  assert.match(block, /resolveProviderOutageNotice\(state\.persistKey \|\| '', state\)/);
});

test('the provider wait watchdog also drives the outage notices', () => {
  const start = source.indexOf('function startProviderWaitWatchdog(');
  const block = source.slice(start, start + 800);
  assert.match(block, /notifyProlongedProviderOutages\(\)/);
});
