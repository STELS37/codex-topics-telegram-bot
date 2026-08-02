'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  TEMPORARY_ALLOW_SECONDS,
  canonicalPublicIpv4,
  createServerGuardTelegramController,
  isAllowedChatMember,
  isCanonicalPublicIpv4,
  isPanelCommand,
  isServerGuardCallbackData,
  panelKeyboard
} = require('../lib/server-guard-telegram');

const CHAT_ID = -1001234567890;

function memberFor(userId, overrides = {}) {
  return {
    status: 'member',
    user: { id: Number(userId), is_bot: false },
    ...overrides
  };
}

function makeHarness(options = {}) {
  const clock = { value: options.now == null ? 1_720_000_000_000 : options.now };
  const sent = [];
  const edited = [];
  const controlCalls = [];
  const membershipCalls = [];
  const audits = [];

  const bot = {
    async getChatMember(chatId, userId) {
      membershipCalls.push({ chatId, userId });
      if (options.getChatMember) return options.getChatMember(chatId, userId);
      return memberFor(userId);
    }
  };

  const runControl = async (request) => {
    controlCalls.push(request);
    if (options.runControl) return options.runControl(request, controlCalls.length);
    return { ok: true, message: 'Операция выполнена' };
  };

  const controller = createServerGuardTelegramController({
    chatId: options.chatId == null ? CHAT_ID : options.chatId,
    threadId: options.threadId == null ? 0 : options.threadId,
    bot,
    send: async (...args) => {
      sent.push(args);
      if (options.send) return options.send(...args);
      return { message_id: 9000 + sent.length };
    },
    edit: options.withoutEdit ? null : async (...args) => {
      edited.push(args);
      return true;
    },
    runControl,
    now: () => clock.value,
    audit: (event) => audits.push(event),
    persistPath: options.persistPath,
    auditPath: options.auditPath,
    membershipTimeoutMs: options.membershipTimeoutMs || 100,
    mutationMinIntervalMs: options.mutationMinIntervalMs == null ? 0 : options.mutationMinIntervalMs
  });

  return {
    controller,
    clock,
    sent,
    edited,
    controlCalls,
    membershipCalls,
    audits,
    advance(ms) { clock.value += ms; }
  };
}

function user(id, overrides = {}) {
  return {
    id: Number(id),
    first_name: `User${id}`,
    username: `user_${id}`,
    is_bot: false,
    ...overrides
  };
}

function callbackQuery(data, actorId = 101, options = {}) {
  const message = {
    message_id: options.messageId || 77,
    chat: {
      id: options.chatId == null ? CHAT_ID : options.chatId,
      type: 'supergroup'
    }
  };
  if (options.threadId) message.message_thread_id = options.threadId;
  return {
    id: `callback-${data}-${actorId}`,
    data,
    from: user(actorId, options.user || {}),
    message
  };
}

function textMessage(text, actorId = 101, options = {}) {
  const message = {
    message_id: options.messageId || 88,
    text,
    from: user(actorId, options.user || {}),
    chat: {
      id: options.chatId == null ? CHAT_ID : options.chatId,
      type: 'supergroup'
    }
  };
  if (options.threadId) message.message_thread_id = options.threadId;
  return message;
}

function answerCollector() {
  const answers = [];
  return {
    answers,
    answer: async (options = {}) => { answers.push(options); }
  };
}

function callbacksFromKeyboard(keyboard) {
  return keyboard.inline_keyboard.flat().map((button) => button.callback_data);
}

function latestConfirmationCallback(harness) {
  for (let index = harness.sent.length - 1; index >= 0; index -= 1) {
    const extra = harness.sent[index][3] || {};
    const keyboard = extra.reply_markup;
    if (!keyboard) continue;
    const callback = callbacksFromKeyboard(keyboard).find((value) => /^sg:c:/.test(value));
    if (callback) return callback;
  }
  throw new Error('confirmation callback not found');
}

function latestRevokeSelectionCallback(harness) {
  for (let index = harness.edited.length - 1; index >= 0; index -= 1) {
    const keyboard = harness.edited[index][4];
    if (!keyboard) continue;
    const callback = callbacksFromKeyboard(keyboard).find((value) => /^sg:r:[A-Za-z0-9_-]{12,32}$/.test(value));
    if (callback) return callback;
  }
  for (let index = harness.sent.length - 1; index >= 0; index -= 1) {
    const keyboard = (harness.sent[index][3] || {}).reply_markup;
    if (!keyboard) continue;
    const callback = callbacksFromKeyboard(keyboard).find((value) => /^sg:r:[A-Za-z0-9_-]{12,32}$/.test(value));
    if (callback) return callback;
  }
  throw new Error('revoke selection callback not found');
}

function requestIdFromCallback(callbackData) {
  return String(callbackData).replace(/^sg:c:/, '');
}

async function click(harness, data, actorId = 101, options = {}) {
  const collector = answerCollector();
  const handled = await harness.controller.handleCallback(callbackQuery(data, actorId, options), collector.answer);
  return { handled, answers: collector.answers };
}

async function createConfirmation(harness, callbackData, actorId = 101) {
  await click(harness, callbackData, actorId);
  return latestConfirmationCallback(harness);
}

test('public IPv4 validation is canonical and rejects non-routable or structured input', () => {
  for (const address of ['8.8.8.8', '9.9.9.9', '208.67.222.222', '1.1.1.1']) {
    assert.equal(canonicalPublicIpv4(address), address);
    assert.equal(isCanonicalPublicIpv4(address), true);
  }

  for (const address of [
    '', ' 8.8.8.8', '8.8.8.8 ', '8.8.8.8\n', '08.8.8.8', '8.008.8.8',
    '8.8.8.8/32', '8.8.8.8;rm -rf /', 'example.com', '::1',
    '0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1',
    '172.16.0.1', '192.0.2.1', '192.168.1.1', '198.18.0.1',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
    '256.1.1.1', '1.2.3'
  ]) {
    assert.equal(canonicalPublicIpv4(address), '', address);
    assert.equal(isCanonicalPublicIpv4(address), false, address);
  }
});

test('member policy allows current humans and fails closed for bots or former members', () => {
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'creator' }), '1'), true);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'administrator' }), '1'), true);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'member' }), '1'), true);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'restricted', is_member: true }), '1'), true);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'restricted', is_member: false }), '1'), false);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'left' }), '1'), false);
  assert.equal(isAllowedChatMember(memberFor(1, { status: 'kicked' }), '1'), false);
  assert.equal(isAllowedChatMember(memberFor(1, { user: { id: 1, is_bot: true } }), '1'), false);
  assert.equal(isAllowedChatMember(memberFor(2), '1'), false);
  assert.equal(isAllowedChatMember({ status: 'member' }, '1'), false);
  assert.equal(isAllowedChatMember(null, '1'), false);
});

test('exact General gate preserves unrelated messages and consumes misplaced ServerGuard callbacks safely', async () => {
  const h = makeHarness();
  assert.equal(h.controller.isControlLocation(CHAT_ID, 0), true);
  assert.equal(h.controller.isControlLocation(String(CHAT_ID), undefined), true);
  assert.equal(h.controller.isControlLocation(CHAT_ID, 324), false);
  assert.equal(h.controller.isControlLocation(-1000000000000, 0), false);
  assert.equal(isServerGuardCallbackData('sg:status'), true);
  assert.equal(isServerGuardCallbackData('menu:main'), false);

  assert.equal(await h.controller.handleMessage(textMessage('обычная переписка')), false);
  assert.equal(h.membershipCalls.length, 0);

  const nonGuard = answerCollector();
  assert.equal(await h.controller.handleCallback(callbackQuery('menu:main'), nonGuard.answer), false);
  assert.equal(nonGuard.answers.length, 0);

  const misplaced = await click(h, 'sg:status', 101, { chatId: -1000000000000 });
  assert.equal(misplaced.handled, true);
  assert.equal(misplaced.answers[0].show_alert, true);
  assert.equal(h.membershipCalls.length, 0);
  assert.equal(h.controlCalls.length, 0);

  assert.equal(await h.controller.handleMessage(textMessage('/guard', 101, { threadId: 324 })), false);
  assert.equal(await h.controller.handleMessage(textMessage('/guard')), true);
  assert.equal(h.membershipCalls.length, 1);
  assert.match(h.sent.at(-1)[2], /ServerGuard/);

  assert.equal(isPanelCommand('/guard@YourCodexBot'), true);
  assert.equal(isPanelCommand('/security@YourCodexBot'), true);
  assert.equal(isPanelCommand('/guard@YourCodexBot extra'), false);
  assert.equal(isPanelCommand('/guard extra'), false);
  assert.equal(await h.controller.handleMessage(textMessage('/guard@YourCodexBot')), true);
  assert.equal(h.membershipCalls.length, 2);
});

test('every control event performs a live membership check and membership errors fail closed', async () => {
  const h = makeHarness({
    getChatMember: async () => { throw new Error('Telegram unavailable token=topsecret'); }
  });
  const result = await click(h, 'sg:panel');
  assert.equal(result.handled, true);
  assert.equal(result.answers[0].show_alert, true);
  assert.equal(h.sent.length, 0);
  assert.equal(h.edited.length, 0);
  assert.equal(h.controlCalls.length, 0);
  assert.equal(h.membershipCalls.length, 1);
  assert.doesNotMatch(JSON.stringify(h.audits), /topsecret/);

  const botActor = await h.controller.handleMessage(textMessage('/guard', 101, { user: { is_bot: true } }));
  assert.equal(botActor, true);
  assert.equal(h.membershipCalls.length, 1, 'bot actor is rejected before Telegram lookup');
});

test('a hung live membership lookup times out and does not reach the control adapter', async () => {
  const h = makeHarness({
    membershipTimeoutMs: 10,
    getChatMember: async () => new Promise(() => {})
  });
  const result = await click(h, 'sg:status');
  assert.equal(result.handled, true);
  assert.equal(result.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 0);
  assert.equal(h.audits.some((entry) => entry.reason === 'membership_check_failed'), true);
});

test('panel exposes status, quarantine, unquarantine, temporary, permanent, and cancel controls', () => {
  const callbacks = callbacksFromKeyboard(panelKeyboard());
  assert.deepEqual(callbacks, [
    'sg:status',
    'sg:q:de-fn', 'sg:q:fn-de',
    'sg:u:de-fn', 'sg:u:fn-de',
    'sg:i:temp', 'sg:i:perm',
    'sg:r',
    'sg:cancel'
  ]);
  for (const value of callbacks) assert.ok(Buffer.byteLength(value, 'utf8') <= 64, value);
});

test('revoke flow uses an actor-bound opaque selection from structured status and confirmation', async () => {
  const existingRequestId = 'legacy.grant:1';
  const h = makeHarness({
    runControl: async (request) => request.action === 'status'
      ? {
          ok: true,
          summary: 'healthy',
          revokeOptions: [{
            requestId: existingRequestId,
            ipv4: '8.8.8.8',
            mode: 'permanent',
            target: 'both'
          }]
        }
      : { ok: true, summary: 'отозвано' }
  });

  await click(h, 'sg:r', 101);
  const selection = latestRevokeSelectionCallback(h);
  assert.match(selection, /^sg:r:[A-Za-z0-9_-]{16}$/);
  assert.doesNotMatch(selection, new RegExp(existingRequestId));

  const forged = await click(h, `sg:r:${existingRequestId}`, 101);
  assert.equal(forged.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 1, 'forged request ID never reaches the adapter');

  const foreign = await click(h, selection, 202);
  assert.equal(foreign.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 1);

  await click(h, selection, 101);
  const confirmation = latestConfirmationCallback(h);
  await click(h, confirmation, 101);
  assert.deepEqual(h.controlCalls, [
    { action: 'status', target: 'both' },
    { requestId: existingRequestId, actorId: '101', action: 'revoke', target: 'both' }
  ]);
  assert.equal(h.audits.some((entry) => entry.event === 'mutation_succeeded' && entry.action === 'revoke'), true);
});

test('revoke selection survives restart but remains bound to its original actor', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-revoke-'));
  const persistPath = path.join(tempDir, 'state.json');
  const existingRequestId = 'QrStUvWxYz012345';
  try {
    const first = makeHarness({
      persistPath,
      runControl: async () => ({
        ok: true,
        revokeOptions: [{ requestId: existingRequestId, ipv4: '1.1.1.1', mode: 'temporary', target: 'fn' }]
      })
    });
    await click(first, 'sg:r', 101);
    const selection = latestRevokeSelectionCallback(first);

    const restarted = makeHarness({ persistPath, now: first.clock.value });
    const denied = await click(restarted, selection, 202);
    assert.equal(denied.answers[0].show_alert, true);
    await click(restarted, selection, 101);
    const confirmation = latestConfirmationCallback(restarted);
    await click(restarted, confirmation, 101);
    assert.deepEqual(restarted.controlCalls, [{
      requestId: existingRequestId,
      actorId: '101',
      action: 'revoke',
      target: 'fn'
    }]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('status is read-only, uses the fixed adapter request, and updates the panel', async () => {
  const h = makeHarness({
    runControl: async (request) => ({ ok: true, text: `${request.target}: healthy` })
  });
  const result = await click(h, 'sg:status');
  assert.equal(result.handled, true);
  assert.deepEqual(h.controlCalls, [{ action: 'status', target: 'both' }]);
  assert.equal(Object.isFrozen(h.controlCalls[0]), true);
  assert.match(h.edited.at(-1)[3], /healthy/);
  assert.equal(h.audits.some((entry) => entry.event === 'status_succeeded'), true);
});

test('partial or degraded adapter status remains visible and usable', async () => {
  const h = makeHarness({
    runControl: async () => ({
      ok: false,
      code: 'partial_status',
      summary: '⚠️ Финляндия недоступна; Германия проверена.',
      revokeOptions: [{ requestId: 'legacy.grant:1', ipv4: '8.8.8.8', mode: 'permanent', target: 'de' }]
    })
  });

  await click(h, 'sg:status', 101);
  assert.match(h.edited.at(-1)[3], /Финляндия недоступна/);
  assert.equal(h.audits.some((entry) => entry.event === 'status_succeeded' && entry.resultCode === 'partial_status'), true);

  await click(h, 'sg:r', 101);
  assert.match(latestRevokeSelectionCallback(h), /^sg:r:/);
  assert.equal(h.audits.some((entry) => entry.event === 'revoke_options_ready'), true);
});

test('concurrent status clicks share one expensive server check but authorize and answer each member', async () => {
  let release;
  const result = new Promise((resolve) => { release = resolve; });
  const h = makeHarness({ runControl: async () => result });

  const first = click(h, 'sg:status', 101);
  await new Promise((resolve) => setImmediate(resolve));
  const second = click(h, 'sg:status', 202);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.membershipCalls.length, 2);
  assert.equal(h.controlCalls.length, 1);
  release({ ok: true, text: 'shared healthy result' });
  await Promise.all([first, second]);
  assert.equal(h.edited.filter((entry) => /shared healthy result/.test(entry[3])).length, 2);
  assert.equal(h.audits.filter((entry) => entry.event === 'status_succeeded').length, 2);
});

test('confirmation is cryptographic server state, actor-bound, expires, and cannot be replayed', async () => {
  const h = makeHarness();
  const firstConfirmation = await createConfirmation(h, 'sg:q:de-fn', 101);
  assert.match(firstConfirmation, /^sg:c:[A-Za-z0-9_-]{16}$/);
  assert.ok(Buffer.byteLength(firstConfirmation, 'utf8') <= 64);

  const wrongActor = await click(h, firstConfirmation, 202);
  assert.equal(wrongActor.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 0);

  h.advance(60_001);
  const expired = await click(h, firstConfirmation, 101);
  assert.equal(expired.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 0);

  const secondConfirmation = await createConfirmation(h, 'sg:u:fn-de', 101);
  await click(h, secondConfirmation, 101);
  assert.deepEqual(h.controlCalls, [{
    requestId: requestIdFromCallback(secondConfirmation),
    actorId: '101',
    action: 'unquarantine',
    target: 'de',
    direction: 'fn-to-de'
  }]);
  assert.equal(Object.isFrozen(h.controlCalls[0]), true);

  const replay = await click(h, secondConfirmation, 101);
  assert.equal(replay.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 1);
  assert.equal(h.audits.some((entry) => entry.reason === 'missing_or_replayed'), true);
});

test('a member can hold only one active confirmation and a newer choice invalidates the older nonce', async () => {
  const h = makeHarness();
  const first = await createConfirmation(h, 'sg:q:de-fn', 101);
  const second = await createConfirmation(h, 'sg:u:fn-de', 101);

  const stale = await click(h, first, 101);
  assert.equal(stale.answers[0].show_alert, true);
  assert.equal(h.controlCalls.length, 0);

  await click(h, second, 101);
  assert.equal(h.controlCalls.length, 1);
  assert.equal(h.controlCalls[0].requestId, requestIdFromCallback(second));
  assert.equal(h.audits.some((entry) => entry.event === 'confirmation_created' && entry.replaced === 1), true);
});

test('a confirmation never reaches the privileged adapter when nonce consumption cannot be persisted', async () => {
  const h = makeHarness({ persistPath: '/dev/null/server-guard-state.json' });
  const confirmation = await createConfirmation(h, 'sg:u:de-fn', 101);
  const result = await click(h, confirmation, 101);

  assert.equal(h.controlCalls.length, 0);
  assert.equal(result.answers[0].show_alert, true);
  assert.match(result.answers[0].text, /не запущено/i);
  assert.equal(h.audits.some((entry) => entry.reason === 'state_persist_failed'), true);
});

test('failed confirmation cancellation restores memory and persisted nonce remains usable after restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-cancel-confirm-'));
  const persistPath = path.join(tempDir, 'state.json');
  try {
    const first = makeHarness({ persistPath });
    const confirmation = await createConfirmation(first, 'sg:q:de-fn', 101);
    first.controller.persistPath = '/dev/null/server-guard-cancel-confirm.json';
    const failedCancel = await click(first, confirmation.replace('sg:c:', 'sg:x:'), 101);
    assert.equal(failedCancel.answers[0].show_alert, true);
    assert.match(failedCancel.answers[0].text, /осталось активным/i);
    assert.equal(first.controlCalls.length, 0);
    assert.equal(first.audits.some((entry) => entry.event === 'confirmation_cancel_failed'), true);

    const restarted = makeHarness({ persistPath, now: first.clock.value });
    await click(restarted, confirmation, 101);
    assert.equal(restarted.controlCalls.length, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('failed sg:cancel restores all actor state and does not claim cancellation', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-cancel-all-'));
  const persistPath = path.join(tempDir, 'state.json');
  try {
    const first = makeHarness({ persistPath });
    const confirmation = await createConfirmation(first, 'sg:u:fn-de', 101);
    first.controller.persistPath = '/dev/null/server-guard-cancel-all.json';
    const failedCancel = await click(first, 'sg:cancel', 101);
    assert.equal(failedCancel.answers[0].show_alert, true);
    assert.doesNotMatch(failedCancel.answers[0].text, /^Действие отменено$/i);
    assert.equal(first.controlCalls.length, 0);
    assert.equal(first.audits.some((entry) => entry.event === 'actor_state_cancel_failed'), true);

    const restarted = makeHarness({ persistPath, now: first.clock.value });
    await click(restarted, confirmation, 101);
    assert.equal(restarted.controlCalls.length, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('privileged quarantine request carries actor, request ID, and an unambiguous DE-to-FN direction', async () => {
  const h = makeHarness();
  const confirmation = await createConfirmation(h, 'sg:q:de-fn', 303);
  const requestId = requestIdFromCallback(confirmation);
  await click(h, confirmation, 303);

  assert.deepEqual(h.controlCalls, [{
    requestId,
    actorId: '303',
    action: 'quarantine',
    target: 'fn',
    direction: 'de-to-fn'
  }]);
  const mutationAudit = h.audits.filter((entry) => entry.event.startsWith('mutation_'));
  assert.ok(mutationAudit.length >= 2);
  assert.equal(mutationAudit.every((entry) => entry.requestId === requestId), true);
  assert.equal(mutationAudit.every((entry) => entry.direction === 'de-to-fn'), true);
});

test('temporary IP input is actor-bound for five minutes and invokes only fixed typed arguments', async () => {
  const h = makeHarness();
  await click(h, 'sg:t:temp:both', 101);

  assert.equal(await h.controller.handleMessage(textMessage('8.8.8.8', 202)), false, 'another actor has no pending input');
  assert.equal(await h.controller.handleMessage(textMessage('8.8.8.8; shutdown', 101)), true);
  assert.equal(h.controlCalls.length, 0);
  assert.match(h.sent.at(-1)[2], /IP не принят/);

  assert.equal(await h.controller.handleMessage(textMessage('8.8.8.8', 101)), true);
  const confirmation = latestConfirmationCallback(h);
  await click(h, confirmation, 101);
  assert.deepEqual(h.controlCalls, [{
    requestId: requestIdFromCallback(confirmation),
    actorId: '101',
    action: 'allow-temporary',
    target: 'both',
    ip: '8.8.8.8',
    durationSeconds: TEMPORARY_ALLOW_SECONDS
  }]);
  assert.equal(Object.isFrozen(h.controlCalls[0]), true);

  await click(h, 'sg:t:temp:de', 101);
  h.advance(5 * 60 * 1000 + 1);
  assert.equal(await h.controller.handleMessage(textMessage('1.1.1.1', 101)), false, 'expired input does not consume General text');
  assert.equal(h.controlCalls.length, 1);
});

test('permanent allow flow and cancel remain scoped to the initiating actor', async () => {
  const h = makeHarness();
  await click(h, 'sg:t:perm:fn', 101);
  await h.controller.handleMessage(textMessage('8.8.4.4', 101));
  const confirmation = latestConfirmationCallback(h);

  const foreignCancel = confirmation.replace('sg:c:', 'sg:x:');
  const denied = await click(h, foreignCancel, 202);
  assert.equal(denied.answers[0].show_alert, true);

  await click(h, confirmation, 101);
  assert.deepEqual(h.controlCalls, [{
    requestId: requestIdFromCallback(confirmation),
    actorId: '101',
    action: 'allow-permanent',
    target: 'fn',
    ip: '8.8.4.4'
  }]);

  await click(h, 'sg:t:perm:de', 101);
  const cancelled = await click(h, 'sg:cancel', 101);
  assert.match(cancelled.answers[0].text, /отменено/i);
  assert.equal(await h.controller.handleMessage(textMessage('1.1.1.1', 101)), false);
});

test('global mutation mutex rejects overlap and rate limit rejects rapid sequential changes', async () => {
  let releaseFirst;
  const firstControl = new Promise((resolve) => { releaseFirst = resolve; });
  const h = makeHarness({
    mutationMinIntervalMs: 2000,
    runControl: async (_request, callNumber) => {
      if (callNumber === 1) return firstControl;
      return { ok: true, message: 'done' };
    }
  });

  const first = await createConfirmation(h, 'sg:q:de-fn', 101);
  const firstExecution = click(h, first, 101);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.controlCalls.length, 1);

  const overlapping = await createConfirmation(h, 'sg:q:fn-de', 202);
  await click(h, overlapping, 202);
  assert.equal(h.controlCalls.length, 1, 'second mutation never reaches adapter while busy');
  assert.equal(h.audits.some((entry) => entry.reason === 'busy'), true);

  releaseFirst({ ok: true, message: 'first done' });
  await firstExecution;

  h.advance(1000);
  const tooFast = await createConfirmation(h, 'sg:u:fn-de', 101);
  await click(h, tooFast, 101);
  assert.equal(h.controlCalls.length, 1, 'rate-limited mutation never reaches adapter');
  assert.equal(h.audits.some((entry) => entry.reason === 'rate_limited'), true);

  h.advance(1001);
  const accepted = await createConfirmation(h, 'sg:u:fn-de', 101);
  await click(h, accepted, 101);
  assert.equal(h.controlCalls.length, 2);
});

test('Telegram notification failure after a successful mutation is not reported as mutation failure', async () => {
  const h = makeHarness({
    send: async (_chatId, _threadId, text) => {
      if (/\*\*Действие выполнено\*\*/.test(text)) throw new Error('telegram unavailable');
      return { message_id: 9001 };
    },
    runControl: async () => ({ ok: true, code: 'ok', summary: 'applied' })
  });
  const confirmation = await createConfirmation(h, 'sg:q:de-fn', 101);
  await click(h, confirmation, 101);

  assert.equal(h.controlCalls.length, 1);
  assert.equal(h.audits.some((entry) => entry.event === 'mutation_succeeded'), true);
  assert.equal(h.audits.some((entry) => entry.event === 'mutation_notification_failed'), true);
  assert.equal(h.audits.some((entry) => entry.event === 'mutation_failed'), false);
});

test('pending input persists with mode 0600 and remains actor-bound after controller restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-telegram-'));
  const persistPath = path.join(tempDir, 'state.json');
  try {
    const first = makeHarness({ persistPath });
    await click(first, 'sg:t:temp:de', 101);
    assert.equal(fs.statSync(persistPath).mode & 0o777, 0o600);

    const second = makeHarness({ persistPath, now: first.clock.value });
    assert.equal(await second.controller.handleMessage(textMessage('1.1.1.1', 202)), false);
    assert.equal(await second.controller.handleMessage(textMessage('1.1.1.1', 101)), true);
    const confirmation = latestConfirmationCallback(second);
    await click(second, confirmation, 101);
    assert.deepEqual(second.controlCalls, [{
      requestId: requestIdFromCallback(confirmation),
      actorId: '101',
      action: 'allow-temporary',
      target: 'de',
      ip: '1.1.1.1',
      durationSeconds: TEMPORARY_ALLOW_SECONDS
    }]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('errors and audit records redact credentials and never expose adapter secrets', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-audit-'));
  const auditPath = path.join(tempDir, 'audit.jsonl');
  try {
    const h = makeHarness({
      auditPath,
      runControl: async () => {
        throw new Error('password=hunter2 token=abcd Bearer qwerty sk-secret_value');
      }
    });
    const confirmation = await createConfirmation(h, 'sg:q:de-fn', 101);
    await click(h, confirmation, 101);

    const combined = `${JSON.stringify(h.audits)}\n${h.sent.map((entry) => entry[2]).join('\n')}\n${fs.readFileSync(auditPath, 'utf8')}`;
    assert.doesNotMatch(combined, /hunter2|abcd|qwerty|secret_value/);
    assert.match(combined, /REDACTED/);
    assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
