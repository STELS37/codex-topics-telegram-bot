'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  CALLBACK_PREFIX,
  CONFIRM_TTL_MS,
  INPUT_TTL_MS,
  QUARANTINE_DIRECTIONS,
  TEMPORARY_ALLOW_SECONDS,
  canonicalPublicIpv4,
  isCanonicalPublicIpv4,
  isServerGuardGrantRequestId,
  isServerGuardRequestId
} = require('./server-guard-contract');
const MEMBERSHIP_TIMEOUT_MS = 5000;
const MUTATION_MIN_INTERVAL_MS = 2000;

const TARGET_LABELS = Object.freeze({
  de: 'Германия (DE)',
  fn: 'Финляндия (FN)',
  both: 'оба сервера'
});

const MUTATION_LABELS = Object.freeze({
  quarantine: 'Поместить в карантин',
  unquarantine: 'Снять карантин',
  revoke: 'Отозвать допуск SSH',
  'allow-temporary': 'Разрешить IP до 15 минут',
  'allow-permanent': 'Добавить IP в постоянный белый список'
});

const MUTATION_ACTIONS = new Set(Object.keys(MUTATION_LABELS));
const MUTATION_TARGETS = new Set(Object.keys(TARGET_LABELS));
const QUARANTINE_DIRECTION_IDS = new Set(Object.keys(QUARANTINE_DIRECTIONS));

function normalizeThreadId(value) {
  if (value == null || value === '') return '0';
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return '';
  return String(parsed);
}

function isAllowedChatMember(member, actorId = '') {
  if (!member || typeof member !== 'object') return false;
  if (!member.user || member.user.id == null || member.user.is_bot) return false;
  if (actorId && String(member.user.id) !== String(actorId)) return false;
  if (['creator', 'administrator', 'member'].includes(member.status)) return true;
  return member.status === 'restricted' && member.is_member === true;
}

function isServerGuardCallbackData(value) {
  return typeof value === 'string' && value.startsWith(CALLBACK_PREFIX);
}

function sanitizeUsername(value) {
  return String(value || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32);
}

function sanitizeText(value, maxLength = 600) {
  let text = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\b(Bearer)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(/\b(password|passwd|pass|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\b\d{8,12}:AA[A-Za-z0-9_-]+\b/g, '[REDACTED_TELEGRAM_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_.-]+\b/g, '[REDACTED_API_KEY]')
    .replace(/\bfe_[A-Za-z0-9_.-]+\b/g, '[REDACTED_API_KEY]')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 12))}...[обрезано]`;
  return text;
}

function safeResultCode(value) {
  const code = String(value || '').trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : '';
}

function actorFrom(user) {
  if (!user || !user.id || user.is_bot) return null;
  return {
    id: String(user.id),
    username: sanitizeUsername(user.username),
    name: sanitizeText([user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || user.id, 80)
  };
}

function formatControlResult(result, fallback) {
  if (typeof result === 'string') return sanitizeText(result, 1200) || fallback;
  if (!result || typeof result !== 'object') return fallback;
  const candidate = result.summary || result.text || result.message || '';
  return sanitizeText(candidate, 1200) || fallback;
}

function panelText() {
  return [
    '**ServerGuard — взаимная защита серверов**',
    '',
    'Панель доступна всем текущим участникам этого Telegram-чата в General.',
    'Любой текущий участник может включить или снять карантин, добавить или отозвать допуск SSH.',
    'Любое изменение требует отдельного подтверждения инициатора и записывается в журнал.',
    '',
    '- Статус — только проверка, ничего не меняет.',
    '- Карантин — блокирует весь входящий трафик в выбранном направлении.',
    '- Белый список — временно или постоянно разрешает один публичный IPv4.',
    '- Отозвать допуск — показывает действующие записи и безопасно удаляет выбранную.'
  ].join('\n');
}

function panelKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🔎 Статус', callback_data: 'sg:status' }],
      [
        { text: '🔒 DE→FN', callback_data: 'sg:q:de-fn' },
        { text: '🔒 FN→DE', callback_data: 'sg:q:fn-de' }
      ],
      [
        { text: '🔓 DE→FN', callback_data: 'sg:u:de-fn' },
        { text: '🔓 FN→DE', callback_data: 'sg:u:fn-de' }
      ],
      [
        { text: '⏱ IP до 15 минут', callback_data: 'sg:i:temp' },
        { text: '✅ IP постоянно', callback_data: 'sg:i:perm' }
      ],
      [{ text: '🗑 Отозвать допуск IP', callback_data: 'sg:r' }],
      [{ text: '❌ Отменить моё действие', callback_data: 'sg:cancel' }]
    ]
  };
}

function targetKeyboard(mode) {
  return {
    inline_keyboard: [
      [
        { text: 'Германия (DE)', callback_data: `sg:t:${mode}:de` },
        { text: 'Финляндия (FN)', callback_data: `sg:t:${mode}:fn` }
      ],
      [{ text: 'Оба сервера', callback_data: `sg:t:${mode}:both` }],
      [{ text: 'Отмена', callback_data: 'sg:cancel' }]
    ]
  };
}

function confirmationKeyboard(nonce, action = '') {
  const cancelLabel = action === 'unquarantine'
    ? '❌ Оставить заблокированным'
    : 'Отмена';
  return {
    inline_keyboard: [
      [{ text: 'Подтвердить', callback_data: `sg:c:${nonce}` }],
      [{ text: cancelLabel, callback_data: `sg:x:${nonce}` }]
    ]
  };
}

function revokeSelectionKeyboard(records) {
  return {
    inline_keyboard: [
      ...records.map(({ nonce, record }) => [{
        text: `🗑 ${record.grantIpv4} · ${TARGET_LABELS[record.target]} · ${record.grantMode === 'temporary' ? 'до 15 мин' : 'постоянно'}`,
        callback_data: `sg:r:${nonce}`
      }]),
      [{ text: 'Отмена', callback_data: 'sg:cancel' }]
    ]
  };
}

function isPanelCommand(text) {
  return /^\/(?:guard|security)(?:@[A-Za-z0-9_]{5,32})?$/i.test(String(text || '').trim());
}

function isCancelCommand(text) {
  return /^(?:\/cancel|отмена)$/i.test(String(text || '').trim());
}

class ServerGuardTelegramController {
  constructor(options = {}) {
    if (options.chatId == null || String(options.chatId) === '') throw new TypeError('chatId is required');
    if (!options.bot || typeof options.bot.getChatMember !== 'function') throw new TypeError('bot.getChatMember is required');
    if (typeof options.send !== 'function') throw new TypeError('send adapter is required');
    if (typeof options.runControl !== 'function') throw new TypeError('runControl adapter is required');

    this.chatId = options.chatId;
    this.chatIdKey = String(options.chatId);
    this.threadId = normalizeThreadId(options.threadId == null ? 0 : options.threadId);
    if (!this.threadId) throw new TypeError('threadId must be a non-negative integer');

    this.bot = options.bot;
    this.send = options.send;
    this.edit = typeof options.edit === 'function' ? options.edit : null;
    this.runControl = options.runControl;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.auditSink = typeof options.audit === 'function' ? options.audit : null;
    this.persistPath = options.persistPath ? path.resolve(options.persistPath) : '';
    this.auditPath = options.auditPath ? path.resolve(options.auditPath) : '';
    this.confirmTtlMs = positiveNumber(options.confirmTtlMs, CONFIRM_TTL_MS);
    this.inputTtlMs = positiveNumber(options.inputTtlMs, INPUT_TTL_MS);
    this.membershipTimeoutMs = positiveNumber(options.membershipTimeoutMs, MEMBERSHIP_TIMEOUT_MS);
    this.mutationMinIntervalMs = nonNegativeNumber(options.mutationMinIntervalMs, MUTATION_MIN_INTERVAL_MS);
    this.confirmations = new Map();
    this.pendingInputs = new Map();
    this.revokeSelections = new Map();
    this.lastMutationAt = 0;
    this.mutationBusy = false;
    this.statusFlight = null;
    this._loadState();
  }

  isControlLocation(chatId, threadId) {
    return String(chatId) === this.chatIdKey && normalizeThreadId(threadId) === this.threadId;
  }

  isControlMessage(msg) {
    return Boolean(msg && msg.chat && this.isControlLocation(msg.chat.id, msg.message_thread_id || 0));
  }

  async handleMessage(msg) {
    if (!this.isControlMessage(msg)) return false;
    const text = typeof msg.text === 'string' ? msg.text : '';
    const actor = actorFrom(msg.from);

    if (isPanelCommand(text)) {
      if (!await this._authorize(actor)) {
        await this._send('Доступ отклонён: не удалось подтвердить, что отправитель сейчас состоит в этом чате.');
        return true;
      }
      await this.showPanel();
      this._audit({ event: 'panel_opened', actor });
      return true;
    }

    this._pruneExpired();
    if (!actor) return false;
    const pending = this.pendingInputs.get(actor.id);
    if (!pending) return false;

    if (!await this._authorize(actor)) {
      this.pendingInputs.delete(actor.id);
      this._persistState();
      await this._send('Доступ отклонён: членство в чате не подтверждено.');
      return true;
    }

    if (isCancelCommand(text)) {
      const snapshot = this._snapshotTransientState();
      this.pendingInputs.delete(actor.id);
      if (!this._persistState()) {
        this._restoreTransientState(snapshot);
        this._audit({ event: 'input_cancel_failed', actor, action: pending.action, target: pending.target, reason: 'state_persist_failed' });
        await this._send('Отмена не сохранена: состояние осталось активным. Повторите отмену.');
        return true;
      }
      this._audit({ event: 'input_cancelled', actor, action: pending.action, target: pending.target });
      await this._send('Действие отменено.', panelKeyboard());
      return true;
    }

    const ip = canonicalPublicIpv4(text);
    if (!ip) {
      this._audit({ event: 'input_rejected', actor, action: pending.action, target: pending.target, reason: 'invalid_public_ipv4' });
      await this._send([
        '**IP не принят**',
        '',
        'Нужен один канонический публичный IPv4 без пробелов, CIDR и ведущих нулей.',
        'Пример: `8.8.8.8`. Для отмены отправьте `/cancel`.'
      ].join('\n'));
      return true;
    }

    this.pendingInputs.delete(actor.id);
    const nonce = this._createConfirmation(actor, {
      action: pending.action,
      target: pending.target,
      ip
    });
    this._persistState();
    await this._send(this._confirmationText(this.confirmations.get(nonce)), confirmationKeyboard(nonce, pending.action));
    return true;
  }

  async handleCallback(query, answer = async () => {}) {
    const data = query && query.data;
    if (!isServerGuardCallbackData(data)) return false;

    const msg = query && query.message;
    if (!msg || !msg.chat || !this.isControlLocation(msg.chat.id, msg.message_thread_id || 0)) {
      await this._answer(answer, { text: 'Эта панель работает только в General разрешённого чата.', show_alert: true });
      this._audit({ event: 'location_denied', reason: 'wrong_chat_or_thread' });
      return true;
    }

    const actor = actorFrom(query.from);
    if (!await this._authorize(actor)) {
      await this._answer(answer, { text: 'Доступ отклонён: членство в чате не подтверждено.', show_alert: true });
      return true;
    }

    this._pruneExpired();
    const messageId = msg.message_id;

    if (data === 'sg:panel') {
      await this._answer(answer);
      await this.showPanel(messageId);
      this._audit({ event: 'panel_opened', actor });
      return true;
    }

    if (data === 'sg:status') {
      await this._answer(answer, { text: 'Проверяю статус' });
      await this._showStatus(actor, messageId);
      return true;
    }

    if (data === 'sg:r') {
      await this._answer(answer, { text: 'Загружаю текущие допуски' });
      await this._showRevokeChoices(actor, messageId);
      return true;
    }

    const quarantine = data.match(/^sg:(q|u):(de-fn|fn-de)$/);
    if (quarantine) {
      const action = quarantine[1] === 'q' ? 'quarantine' : 'unquarantine';
      const direction = quarantine[2] === 'de-fn' ? 'de-to-fn' : 'fn-to-de';
      const nonce = this._createConfirmation(actor, { action, direction });
      this._persistState();
      await this._answer(answer, { text: 'Требуется подтверждение' });
      await this._send(this._confirmationText(this.confirmations.get(nonce)), confirmationKeyboard(nonce, action));
      return true;
    }

    const chooseMode = data.match(/^sg:i:(temp|perm)$/);
    if (chooseMode) {
      await this._answer(answer);
      await this._editOrSend(
        messageId,
        chooseMode[1] === 'temp' ? '**Куда временно разрешить IP?**' : '**Куда добавить IP постоянно?**',
        targetKeyboard(chooseMode[1])
      );
      return true;
    }

    const chooseTarget = data.match(/^sg:t:(temp|perm):(de|fn|both)$/);
    if (chooseTarget) {
      const action = chooseTarget[1] === 'temp' ? 'allow-temporary' : 'allow-permanent';
      const createdAt = this.now();
      this.pendingInputs.set(actor.id, {
        actorId: actor.id,
        action,
        target: chooseTarget[2],
        createdAt,
        expiresAt: createdAt + this.inputTtlMs
      });
      this._persistState();
      this._audit({ event: 'input_started', actor, action, target: chooseTarget[2] });
      await this._answer(answer, { text: 'Жду IP следующим сообщением' });
      await this._send([
        `**Введите публичный IPv4 для: ${TARGET_LABELS[chooseTarget[2]]}**`,
        '',
        'Отправьте адрес следующим сообщением в General.',
        'Ожидание действует 5 минут. Для отмены: `/cancel`.'
      ].join('\n'));
      return true;
    }

    const chooseRevoke = data.match(/^sg:r:([A-Za-z0-9_-]{12,32})$/);
    if (chooseRevoke) {
      await this._selectRevoke(chooseRevoke[1], actor, answer);
      return true;
    }

    const confirm = data.match(/^sg:c:([A-Za-z0-9_-]{12,32})$/);
    if (confirm) {
      await this._handleConfirmation(confirm[1], actor, answer);
      return true;
    }

    const cancelConfirm = data.match(/^sg:x:([A-Za-z0-9_-]{12,32})$/);
    if (cancelConfirm) {
      await this._cancelConfirmation(cancelConfirm[1], actor, answer);
      return true;
    }

    if (data === 'sg:cancel') {
      const snapshot = this._snapshotTransientState();
      const cancelled = this._cancelActorState(actor.id);
      if (cancelled && !this._persistState()) {
        this._restoreTransientState(snapshot);
        this._audit({ event: 'actor_state_cancel_failed', actor, cancelled, reason: 'state_persist_failed' });
        await this._answer(answer, { text: 'Отмена не сохранена; действие осталось активным', show_alert: true });
        return true;
      }
      this._audit({ event: 'actor_state_cancelled', actor, cancelled });
      await this._answer(answer, { text: cancelled ? 'Действие отменено' : 'Активных действий нет' });
      await this.showPanel(messageId);
      return true;
    }

    await this._answer(answer, { text: 'Неизвестное действие ServerGuard', show_alert: true });
    this._audit({ event: 'callback_rejected', actor, reason: 'unknown_action' });
    return true;
  }

  async showPanel(messageId = null) {
    await this._editOrSend(messageId, panelText(), panelKeyboard());
  }

  _createConfirmation(actor, request) {
    const isQuarantineAction = request && ['quarantine', 'unquarantine'].includes(request.action);
    const isRevokeAction = request && request.action === 'revoke';
    const direction = isQuarantineAction ? String(request.direction || '') : '';
    const target = isQuarantineAction
      ? QUARANTINE_DIRECTIONS[direction] && QUARANTINE_DIRECTIONS[direction].target
      : request && request.target;
    if (
      !actor ||
      !request ||
      !MUTATION_ACTIONS.has(request.action) ||
      !MUTATION_TARGETS.has(target) ||
      (isQuarantineAction && !QUARANTINE_DIRECTION_IDS.has(direction)) ||
      (!isQuarantineAction && request.direction) ||
      (isRevokeAction && (
        !isServerGuardGrantRequestId(request.grantRequestId) ||
        !isCanonicalPublicIpv4(request.grantIpv4) ||
        !['temporary', 'permanent'].includes(request.grantMode)
      ))
    ) {
      throw new Error('invalid confirmation request');
    }
    if (request.action.startsWith('allow-') && !isCanonicalPublicIpv4(request.ip)) {
      throw new Error('invalid confirmation IP');
    }
    if (!request.action.startsWith('allow-') && request.ip) throw new Error('unexpected confirmation IP');
    if (!isRevokeAction && (request.grantRequestId || request.grantIpv4 || request.grantMode)) {
      throw new Error('unexpected revoke confirmation data');
    }

    let replaced = 0;
    for (const [existingNonce, existingRecord] of this.confirmations) {
      if (existingRecord.actorId === actor.id) {
        this.confirmations.delete(existingNonce);
        replaced += 1;
      }
    }

    let nonce = '';
    for (let attempt = 0; attempt < 5 && !nonce; attempt += 1) {
      const candidate = crypto.randomBytes(12).toString('base64url');
      if (!this.confirmations.has(candidate)) nonce = candidate;
    }
    if (!nonce) throw new Error('failed to allocate confirmation nonce');

    const createdAt = this.now();
    const record = {
      requestId: nonce,
      actorId: actor.id,
      action: request.action,
      target,
      direction,
      ip: request.ip || '',
      grantRequestId: isRevokeAction ? request.grantRequestId : '',
      grantIpv4: isRevokeAction ? request.grantIpv4 : '',
      grantMode: isRevokeAction ? request.grantMode : '',
      createdAt,
      expiresAt: createdAt + this.confirmTtlMs
    };
    this.confirmations.set(nonce, record);
    this._audit({
      event: 'confirmation_created',
      actor,
      requestId: record.requestId,
      action: record.action,
      target: record.target,
      direction: record.direction,
      ip: record.ip,
      replaced
    });
    return nonce;
  }

  _confirmationText(record) {
    if (record.action === 'revoke') {
      return [
        '**Подтвердите отзыв допуска SSH**',
        '',
        `IP: \`${record.grantIpv4}\`.`,
        `Серверы: **${TARGET_LABELS[record.target]}**.`,
        `Режим: ${record.grantMode === 'temporary' ? 'временный' : 'постоянный'}.`,
        '',
        'Подтверждение действует 60 секунд и доступно только инициатору.'
      ].join('\n');
    }
    const lines = [
      '**Подтвердите действие ServerGuard**',
      '',
      record.direction
        ? `${MUTATION_LABELS[record.action]}: **${QUARANTINE_DIRECTIONS[record.direction].label}**.`
        : `${MUTATION_LABELS[record.action]}: **${TARGET_LABELS[record.target]}**.`
    ];
    if (record.ip) lines.push(`IP: \`${record.ip}\`.`);
    if (record.action === 'allow-temporary') lines.push('Срок: не более 15 минут, затем доступ будет отозван автоматически.');
    lines.push('', 'Подтверждение действует 60 секунд и доступно только инициатору.');
    return lines.join('\n');
  }

  async _handleConfirmation(nonce, actor, answer) {
    const record = this.confirmations.get(nonce);
    if (!record) {
      await this._answer(answer, { text: 'Подтверждение уже использовано или устарело.', show_alert: true });
      this._audit({ event: 'confirmation_denied', actor, reason: 'missing_or_replayed' });
      return;
    }
    if (record.actorId !== actor.id) {
      await this._answer(answer, { text: 'Подтвердить может только инициатор действия.', show_alert: true });
      this._audit({ event: 'confirmation_denied', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, reason: 'wrong_actor' });
      return;
    }
    if (record.expiresAt <= this.now()) {
      this.confirmations.delete(nonce);
      this._persistState();
      await this._answer(answer, { text: 'Время подтверждения истекло.', show_alert: true });
      this._audit({ event: 'confirmation_denied', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, reason: 'expired' });
      return;
    }

    // Consume and persist BEFORE the privileged call. A double tap, a second
    // Telegram delivery, or a process restart can never replay this mutation.
    this.confirmations.delete(nonce);
    if (!this._persistState()) {
      this.confirmations.set(nonce, record);
      this._audit({
        event: 'mutation_rejected',
        actor,
        requestId: record.requestId,
        action: record.action,
        target: record.target,
        direction: record.direction,
        ip: record.ip,
        reason: 'state_persist_failed'
      });
      await this._answer(answer, {
        text: 'Действие не запущено: не удалось надёжно сохранить подтверждение.',
        show_alert: true
      });
      return;
    }
    await this._answer(answer, { text: 'Выполняю действие' });
    await this._executeMutation(record, actor);
  }

  async _cancelConfirmation(nonce, actor, answer) {
    const record = this.confirmations.get(nonce);
    if (!record) {
      await this._answer(answer, { text: 'Действие уже закрыто.' });
      return;
    }
    if (record.actorId !== actor.id) {
      await this._answer(answer, { text: 'Отменить может только инициатор.', show_alert: true });
      this._audit({ event: 'confirmation_cancel_denied', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, reason: 'wrong_actor' });
      return;
    }
    const snapshot = this._snapshotTransientState();
    this.confirmations.delete(nonce);
    if (!this._persistState()) {
      this._restoreTransientState(snapshot);
      this._audit({ event: 'confirmation_cancel_failed', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, ip: record.ip || record.grantIpv4, reason: 'state_persist_failed' });
      await this._answer(answer, { text: 'Отмена не сохранена; подтверждение осталось активным', show_alert: true });
      return;
    }
    this._audit({ event: 'confirmation_cancelled', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, ip: record.ip });
    await this._answer(answer, { text: 'Действие отменено' });
    await this._send('Действие отменено.', panelKeyboard());
  }

  async _executeMutation(record, actor) {
    if (this.mutationBusy) {
      this._audit({ event: 'mutation_rejected', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, ip: record.ip, reason: 'busy' });
      await this._send('ServerGuard уже выполняет другое изменение. Откройте панель и повторите действие после его завершения.', panelKeyboard());
      return;
    }

    const now = this.now();
    const elapsed = this.lastMutationAt ? now - this.lastMutationAt : Number.POSITIVE_INFINITY;
    if (elapsed < this.mutationMinIntervalMs) {
      const waitSeconds = Math.max(1, Math.ceil((this.mutationMinIntervalMs - elapsed) / 1000));
      this._audit({ event: 'mutation_rejected', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, ip: record.ip, reason: 'rate_limited' });
      await this._send(`Слишком быстро: повторите действие примерно через ${waitSeconds} сек.`, panelKeyboard());
      return;
    }

    this.mutationBusy = true;
    this.lastMutationAt = now;
    this._persistState();
    this._audit({ event: 'mutation_started', actor, requestId: record.requestId, action: record.action, target: record.target, direction: record.direction, ip: record.ip });

    const request = {
      requestId: record.action === 'revoke' ? record.grantRequestId : record.requestId,
      actorId: actor.id,
      action: record.action,
      target: record.target
    };
    if (record.direction) request.direction = record.direction;
    if (record.ip) request.ip = record.ip;
    if (record.action === 'allow-temporary') request.durationSeconds = TEMPORARY_ALLOW_SECONDS;

    try {
      const result = await this.runControl(Object.freeze(request));
      if (result && typeof result === 'object' && result.ok === false) {
        const failure = new Error(result.message || result.text || 'control adapter rejected the action');
        failure.code = result.code;
        throw failure;
      }
      this._audit({
        event: 'mutation_succeeded',
        actor,
        requestId: record.requestId,
        action: record.action,
        target: record.target,
        direction: record.direction,
        ip: record.ip,
        resultCode: safeResultCode(result && result.code)
      });
      const successMessage = [
        '**Действие выполнено**',
        '',
        formatControlResult(
          result,
          record.direction
            ? `${MUTATION_LABELS[record.action]}: ${QUARANTINE_DIRECTIONS[record.direction].label}.`
            : `${MUTATION_LABELS[record.action]}: ${TARGET_LABELS[record.target]}.`
        )
      ].join('\n');
      try {
        await this._send(successMessage, panelKeyboard());
      } catch (notificationError) {
        this._audit({
          event: 'mutation_notification_failed',
          actor,
          requestId: record.requestId,
          action: record.action,
          target: record.target,
          direction: record.direction,
          resultCode: safeResultCode(result && result.code),
          error: sanitizeText(notificationError && notificationError.message ? notificationError.message : notificationError, 500)
        });
      }
    } catch (error) {
      const errorText = sanitizeText(error && error.message ? error.message : error, 500) || 'неизвестная ошибка';
      this._audit({
        event: 'mutation_failed',
        actor,
        requestId: record.requestId,
        action: record.action,
        target: record.target,
        direction: record.direction,
        ip: record.ip,
        resultCode: safeResultCode(error && error.code),
        error: errorText
      });
      await this._send(`**Действие не выполнено**\n\n${errorText}`, panelKeyboard());
    } finally {
      this.mutationBusy = false;
    }
  }

  async _showStatus(actor, messageId) {
    this._audit({ event: 'status_started', actor });
    try {
      const result = await this._getStatus();
      this._audit({ event: 'status_succeeded', actor, resultCode: safeResultCode(result && result.code) });
      await this._editOrSend(
        messageId,
        ['**Статус ServerGuard**', '', formatControlResult(result, 'Проверка завершена, подробности не переданы.')].join('\n'),
        panelKeyboard()
      );
    } catch (error) {
      const errorText = sanitizeText(error && error.message ? error.message : error, 500) || 'неизвестная ошибка';
      this._audit({ event: 'status_failed', actor, error: errorText, resultCode: safeResultCode(error && error.code) });
      await this._editOrSend(messageId, `**Статус получить не удалось**\n\n${errorText}`, panelKeyboard());
    }
  }

  async _showRevokeChoices(actor, messageId) {
    this._audit({ event: 'revoke_options_started', actor });
    try {
      const result = await this._getStatus();
      const options = result && Array.isArray(result.revokeOptions) ? result.revokeOptions.slice(0, 20) : [];
      if (!options.length) {
        this._audit({ event: 'revoke_options_empty', actor });
        await this._editOrSend(messageId, '**Активных допусков IP нет.**', panelKeyboard());
        return;
      }
      const records = this._replaceRevokeSelections(actor, options);
      if (!records) {
        await this._editOrSend(messageId, '**Список не открыт**\n\nНе удалось надёжно сохранить выбор.', panelKeyboard());
        return;
      }
      const omitted = Array.isArray(result.revokeOptions) ? result.revokeOptions.length - records.length : 0;
      const suffix = omitted > 0 ? `\n\nПоказаны первые ${records.length}; ещё ${omitted}.` : '';
      await this._editOrSend(
        messageId,
        `**Какой допуск IP отозвать?**\n\nСписок получен из текущего проверенного статуса.${suffix}`,
        revokeSelectionKeyboard(records)
      );
      this._audit({ event: 'revoke_options_ready', actor });
    } catch (error) {
      const errorText = sanitizeText(error && error.message ? error.message : error, 500) || 'неизвестная ошибка';
      this._audit({ event: 'revoke_options_failed', actor, error: errorText });
      await this._editOrSend(messageId, `**Список допусков не получен**\n\n${errorText}`, panelKeyboard());
    }
  }

  _replaceRevokeSelections(actor, options) {
    const snapshot = this._snapshotTransientState();
    for (const [nonce, record] of this.revokeSelections) {
      if (record.actorId === actor.id) this.revokeSelections.delete(nonce);
    }
    const createdAt = this.now();
    const records = [];
    for (const option of options) {
      if (!option || !isServerGuardGrantRequestId(option.requestId) || !isCanonicalPublicIpv4(option.ipv4)) continue;
      if (!MUTATION_TARGETS.has(option.target) || !['temporary', 'permanent'].includes(option.mode)) continue;
      const nonce = this._allocateNonce(this.revokeSelections);
      const record = {
        actorId: actor.id,
        grantRequestId: option.requestId,
        grantIpv4: option.ipv4,
        grantMode: option.mode,
        target: option.target,
        createdAt,
        expiresAt: createdAt + this.inputTtlMs
      };
      this.revokeSelections.set(nonce, record);
      records.push({ nonce, record });
    }
    if (!records.length || !this._persistState()) {
      this._restoreTransientState(snapshot);
      return null;
    }
    return records;
  }

  async _selectRevoke(nonce, actor, answer) {
    const selection = this.revokeSelections.get(nonce);
    if (!selection) {
      await this._answer(answer, { text: 'Выбор устарел или уже использован.', show_alert: true });
      return;
    }
    if (selection.actorId !== actor.id) {
      await this._answer(answer, { text: 'Выбор доступен только инициатору.', show_alert: true });
      return;
    }
    if (selection.expiresAt <= this.now()) {
      this.revokeSelections.delete(nonce);
      this._persistState();
      await this._answer(answer, { text: 'Выбор устарел. Откройте список снова.', show_alert: true });
      return;
    }
    const snapshot = this._snapshotTransientState();
    this.revokeSelections.delete(nonce);
    const confirmationNonce = this._createConfirmation(actor, {
      action: 'revoke',
      target: selection.target,
      grantRequestId: selection.grantRequestId,
      grantIpv4: selection.grantIpv4,
      grantMode: selection.grantMode
    });
    if (!this._persistState()) {
      this._restoreTransientState(snapshot);
      await this._answer(answer, { text: 'Выбор не сохранён; отзыв не запущен.', show_alert: true });
      return;
    }
    await this._answer(answer, { text: 'Требуется подтверждение отзыва' });
    await this._send(this._confirmationText(this.confirmations.get(confirmationNonce)), confirmationKeyboard(confirmationNonce, 'revoke'));
  }

  _getStatus() {
    if (this.statusFlight) return this.statusFlight;
    const flight = Promise.resolve().then(() => this.runControl(Object.freeze({ action: 'status', target: 'both' })));
    this.statusFlight = flight;
    flight.then(
      () => { if (this.statusFlight === flight) this.statusFlight = null; },
      () => { if (this.statusFlight === flight) this.statusFlight = null; }
    );
    return flight;
  }

  async _authorize(actor) {
    if (!actor) {
      this._audit({ event: 'authorization_denied', reason: 'missing_or_bot_actor' });
      return false;
    }
    try {
      const member = await withTimeout(
        Promise.resolve(this.bot.getChatMember(this.chatId, Number(actor.id))),
        this.membershipTimeoutMs
      );
      const allowed = isAllowedChatMember(member, actor.id);
      if (!allowed) this._audit({ event: 'authorization_denied', actor, reason: 'not_current_member' });
      return allowed;
    } catch (error) {
      this._audit({
        event: 'authorization_denied',
        actor,
        reason: 'membership_check_failed',
        error: sanitizeText(error && error.message ? error.message : error, 240)
      });
      return false;
    }
  }

  _cancelActorState(actorId) {
    let cancelled = 0;
    if (this.pendingInputs.delete(String(actorId))) cancelled += 1;
    for (const [nonce, record] of this.confirmations) {
      if (record.actorId === String(actorId)) {
        this.confirmations.delete(nonce);
        cancelled += 1;
      }
    }
    for (const [nonce, record] of this.revokeSelections) {
      if (record.actorId === String(actorId)) {
        this.revokeSelections.delete(nonce);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  _allocateNonce(store) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = crypto.randomBytes(12).toString('base64url');
      if (!store.has(candidate)) return candidate;
    }
    throw new Error('failed to allocate ServerGuard nonce');
  }

  _snapshotTransientState() {
    return {
      confirmations: new Map(this.confirmations),
      pendingInputs: new Map(this.pendingInputs),
      revokeSelections: new Map(this.revokeSelections)
    };
  }

  _restoreTransientState(snapshot) {
    this.confirmations = new Map(snapshot.confirmations);
    this.pendingInputs = new Map(snapshot.pendingInputs);
    this.revokeSelections = new Map(snapshot.revokeSelections);
  }

  _pruneExpired() {
    const now = this.now();
    let changed = false;
    for (const [nonce, record] of this.confirmations) {
      if (!record || record.expiresAt <= now) {
        this.confirmations.delete(nonce);
        changed = true;
      }
    }
    for (const [actorId, record] of this.pendingInputs) {
      if (!record || record.expiresAt <= now) {
        this.pendingInputs.delete(actorId);
        changed = true;
      }
    }
    for (const [nonce, record] of this.revokeSelections) {
      if (!record || record.expiresAt <= now) {
        this.revokeSelections.delete(nonce);
        changed = true;
      }
    }
    if (changed) this._persistState();
  }

  _loadState() {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      const now = this.now();
      this.lastMutationAt = validTimestamp(raw.lastMutationAt) ? raw.lastMutationAt : 0;
      for (const [nonce, record] of Object.entries(raw.confirmations || {})) {
        if (!/^[A-Za-z0-9_-]{12,32}$/.test(nonce)) continue;
        if (!this._validPersistedConfirmation(nonce, record, now)) continue;
        this.confirmations.set(nonce, record);
      }
      for (const [actorId, record] of Object.entries(raw.pendingInputs || {})) {
        if (String(record && record.actorId) !== String(actorId)) continue;
        if (!this._validPersistedInput(record, now)) continue;
        this.pendingInputs.set(String(actorId), record);
      }
      for (const [nonce, record] of Object.entries(raw.revokeSelections || {})) {
        if (!/^[A-Za-z0-9_-]{12,32}$/.test(nonce)) continue;
        if (!this._validPersistedRevokeSelection(record, now)) continue;
        this.revokeSelections.set(nonce, record);
      }
      this._persistState();
    } catch (error) {
      this._audit({ event: 'state_load_failed', reason: 'invalid_state_file', error: sanitizeText(error && error.message ? error.message : error, 240) });
    }
  }

  _validPersistedConfirmation(nonce, record, now) {
    if (!record || typeof record !== 'object') return false;
    if (record.requestId !== nonce) return false;
    if (!record.actorId || !MUTATION_ACTIONS.has(record.action) || !MUTATION_TARGETS.has(record.target)) return false;
    if (!validWindow(record.createdAt, record.expiresAt, now, this.confirmTtlMs)) return false;
    if (record.action.startsWith('allow-')) return !record.direction && isCanonicalPublicIpv4(record.ip);
    if (record.action === 'revoke') {
      return !record.direction && !record.ip &&
        isServerGuardGrantRequestId(record.grantRequestId) &&
        isCanonicalPublicIpv4(record.grantIpv4) &&
        ['temporary', 'permanent'].includes(record.grantMode);
    }
    return !record.ip &&
      QUARANTINE_DIRECTION_IDS.has(record.direction) &&
      QUARANTINE_DIRECTIONS[record.direction].target === record.target;
  }

  _validPersistedInput(record, now) {
    if (!record || typeof record !== 'object' || !record.actorId) return false;
    if (!['allow-temporary', 'allow-permanent'].includes(record.action)) return false;
    if (!MUTATION_TARGETS.has(record.target)) return false;
    return validWindow(record.createdAt, record.expiresAt, now, this.inputTtlMs);
  }

  _validPersistedRevokeSelection(record, now) {
    return Boolean(record && typeof record === 'object' && record.actorId) &&
      MUTATION_TARGETS.has(record.target) &&
      isServerGuardGrantRequestId(record.grantRequestId) &&
      isCanonicalPublicIpv4(record.grantIpv4) &&
      ['temporary', 'permanent'].includes(record.grantMode) &&
      validWindow(record.createdAt, record.expiresAt, now, this.inputTtlMs);
  }

  _persistState() {
    if (!this.persistPath) return true;
    let temporary = '';
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true, mode: 0o700 });
      const confirmations = Object.fromEntries(this.confirmations);
      const pendingInputs = Object.fromEntries(this.pendingInputs);
      const revokeSelections = Object.fromEntries(this.revokeSelections);
      const body = `${JSON.stringify({ version: 1, lastMutationAt: this.lastMutationAt, confirmations, pendingInputs, revokeSelections }, null, 2)}\n`;
      temporary = `${this.persistPath}.tmp-${process.pid}`;
      fs.writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.persistPath);
      return true;
    } catch (error) {
      if (temporary) {
        try { fs.unlinkSync(temporary); } catch (_) {}
      }
      this._audit({ event: 'state_save_failed', reason: 'persist_error', error: sanitizeText(error && error.message ? error.message : error, 240) });
      return false;
    }
  }

  _audit(details) {
    const actor = details.actor || null;
    const event = {
      at: new Date(this.now()).toISOString(),
      event: sanitizeText(details.event, 64),
      actorId: actor ? String(actor.id) : '',
      actorUsername: actor ? sanitizeUsername(actor.username) : '',
      requestId: /^[A-Za-z0-9_-]{12,32}$/.test(String(details.requestId || '')) ? String(details.requestId) : '',
      action: MUTATION_ACTIONS.has(details.action) ? details.action : '',
      target: MUTATION_TARGETS.has(details.target) ? details.target : '',
      direction: QUARANTINE_DIRECTION_IDS.has(details.direction) ? details.direction : '',
      ip: isCanonicalPublicIpv4(details.ip) ? details.ip : '',
      grantRequestId: isServerGuardGrantRequestId(details.grantRequestId) ? details.grantRequestId : '',
      reason: safeResultCode(details.reason),
      resultCode: safeResultCode(details.resultCode),
      error: sanitizeText(details.error, 500)
    };
    if (Number.isInteger(details.cancelled)) event.cancelled = details.cancelled;
    if (Number.isInteger(details.replaced)) event.replaced = details.replaced;

    try {
      if (this.auditSink) {
        const result = this.auditSink(Object.freeze({ ...event }));
        if (result && typeof result.catch === 'function') result.catch(() => {});
      }
      if (this.auditPath) {
        fs.mkdirSync(path.dirname(this.auditPath), { recursive: true, mode: 0o700 });
        fs.appendFileSync(this.auditPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(this.auditPath, 0o600);
      }
    } catch (_) {
      // Auditing must never turn a denied action into an allowed one or crash the
      // Telegram event loop. The outer bot can monitor audit sink failures.
    }
  }

  async _editOrSend(messageId, text, keyboard) {
    if (messageId && this.edit) {
      try {
        await this.edit(this.chatId, Number(this.threadId), messageId, text, keyboard);
        return;
      } catch (_) {
        // A stale/deleted panel is replaced with a fresh message.
      }
    }
    await this._send(text, keyboard);
  }

  async _send(text, keyboard = null) {
    const extra = keyboard ? { reply_markup: keyboard } : {};
    return this.send(this.chatId, Number(this.threadId), text, extra);
  }

  async _answer(answer, options = {}) {
    try {
      await answer(options);
    } catch (_) {
      // Telegram callback acknowledgements are best-effort; the operation remains
      // guarded by live membership, nonce binding, and the control adapter.
    }
  }
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function validTimestamp(value) {
  return Number.isFinite(value) && value >= 0;
}

function validWindow(createdAt, expiresAt, now, maxTtl) {
  return validTimestamp(createdAt) &&
    validTimestamp(expiresAt) &&
    createdAt <= now &&
    expiresAt > now &&
    expiresAt > createdAt &&
    expiresAt - createdAt <= maxTtl;
}

function withTimeout(promise, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('membership check timeout')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function createServerGuardTelegramController(options) {
  return new ServerGuardTelegramController(options);
}

module.exports = {
  CALLBACK_PREFIX,
  CONFIRM_TTL_MS,
  INPUT_TTL_MS,
  QUARANTINE_DIRECTIONS,
  TEMPORARY_ALLOW_SECONDS,
  ServerGuardTelegramController,
  canonicalPublicIpv4,
  createServerGuardTelegramController,
  isAllowedChatMember,
  isCanonicalPublicIpv4,
  isPanelCommand,
  isServerGuardCallbackData,
  panelKeyboard,
  panelText,
  sanitizeText
};
