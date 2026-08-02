'use strict';

const path = require('path');
const { spawn: defaultSpawn } = require('child_process');
const {
  QUARANTINE_DIRECTIONS,
  TEMPORARY_ALLOW_SECONDS,
  isCanonicalPublicIpv4,
  isServerGuardGrantRequestId,
  isServerGuardRequestId
} = require('./server-guard-contract');
// Two bounded 120.5s DE mutation/reconcile paths plus two bounded 165.5s FN
// mutation/reconcile paths = 572s. Keep more than one minute of outer margin.
const HELPER_WORST_CASE_MS = 572 * 1000;
const DEFAULT_TIMEOUT_MS = 12 * 60 * 1000;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const FORCE_KILL_DELAY_MS = 1500;
const TARGETS = new Set(['de', 'fn', 'both']);
const ACTOR_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const MAX_ACTOR_ID = 9_223_372_036_854_775_807n;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

const KNOWN_ERRORS = Object.freeze({
  timeout: 'истёк таймаут связи',
  ssh_transport_failed: 'не удалось подключиться к другому серверу',
  verification_failed: 'изменение не прошло контрольную проверку',
  partial_apply_compensation_failed: 'изменение применилось частично, а автооткат не удался',
  grant_compensated: 'доступ не подтвердился и был автоматически отозван',
  request_conflict: 'идентификатор действия уже принадлежит другому разрешению',
  audit_failed: 'не удалось надёжно записать действие в журнал',
  partial_status: 'один из серверов не ответил',
  guard_degraded: 'состояние защиты на одном из серверов не прошло проверку',
  command_failed: 'управляющая команда на сервере завершилась ошибкой',
  output_too_large: 'ответ управляющего модуля превысил безопасный размер',
  partial_revoke: 'доступ отозван только на одном сервере',
  revoke_failed: 'не удалось отозвать доступ'
});

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(request, expected, context) {
  const actual = Object.keys(request).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw controlError('invalid_request', `ServerGuard: лишние или отсутствующие поля в запросе ${context}`);
  }
}

function assertPrivilegedIdentity(request) {
  const actorId = String(request.actorId || '');
  if (!ACTOR_ID_PATTERN.test(actorId) || BigInt(actorId) > MAX_ACTOR_ID) {
    throw controlError('invalid_actor_id', 'ServerGuard: некорректный идентификатор участника');
  }
  if (!isServerGuardRequestId(request.requestId)) {
    throw controlError('invalid_request_id', 'ServerGuard: некорректный номер запроса');
  }
}

function assertRevokeIdentity(request) {
  const actorId = String(request.actorId || '');
  if (!ACTOR_ID_PATTERN.test(actorId) || BigInt(actorId) > MAX_ACTOR_ID) {
    throw controlError('invalid_actor_id', 'ServerGuard: некорректный идентификатор участника');
  }
  if (!isServerGuardGrantRequestId(request.requestId)) {
    throw controlError('invalid_request_id', 'ServerGuard: некорректный номер допуска');
  }
}

function buildServerGuardControlArgs(request) {
  if (!isPlainObject(request)) {
    throw controlError('invalid_request', 'ServerGuard: некорректный запрос');
  }

  const action = request.action;
  const target = request.target;

  if (action === 'status') {
    assertExactKeys(request, ['action', 'target'], 'статуса');
    if (target !== 'both') {
      throw controlError('invalid_target', 'ServerGuard: статус должен проверять оба сервера');
    }
    return ['status'];
  }

  if (action === 'revoke') {
    assertExactKeys(request, ['requestId', 'actorId', 'action', 'target'], 'отзыва белого списка');
    assertRevokeIdentity(request);
    if (!TARGETS.has(target)) {
      throw controlError('invalid_target', 'ServerGuard: некорректная цель отзыва');
    }
    return [
      'revoke',
      '--target', target,
      '--actor-id', String(request.actorId),
      '--request-id', request.requestId
    ];
  }

  assertPrivilegedIdentity(request);

  if (action === 'quarantine' || action === 'unquarantine') {
    assertExactKeys(request, ['requestId', 'actorId', 'action', 'target', 'direction'], 'карантина');
    const expectedTarget = QUARANTINE_DIRECTIONS[request.direction] && QUARANTINE_DIRECTIONS[request.direction].target;
    if (!expectedTarget || target !== expectedTarget) {
      throw controlError('invalid_direction', 'ServerGuard: некорректное направление карантина');
    }
    return [
      action,
      '--direction', request.direction,
      '--actor-id', String(request.actorId),
      '--request-id', request.requestId
    ];
  }

  if (action === 'allow-temporary' || action === 'allow-permanent') {
    const expected = ['requestId', 'actorId', 'action', 'target', 'ip'];
    if (action === 'allow-temporary') expected.push('durationSeconds');
    assertExactKeys(request, expected, 'белого списка');
    if (!TARGETS.has(target)) {
      throw controlError('invalid_target', 'ServerGuard: некорректная цель белого списка');
    }
    if (!isCanonicalPublicIpv4(request.ip)) {
      throw controlError('invalid_ip', 'ServerGuard: нужен один публичный IPv4');
    }
    if (action === 'allow-temporary' && request.durationSeconds !== TEMPORARY_ALLOW_SECONDS) {
      throw controlError('invalid_duration', 'ServerGuard: временный доступ разрешён не более чем на 15 минут');
    }
    return [
      action,
      '--target', target,
      '--ip', request.ip,
      '--actor-id', String(request.actorId),
      '--request-id', request.requestId
    ];
  }

  throw controlError('action_not_allowed', 'ServerGuard: действие не разрешено');
}

function serverGuardTargetLabel(target) {
  if (target === 'de') return 'Германии';
  if (target === 'fn') return 'Финляндии';
  return 'обоих серверах';
}

function serverGuardAccessLines(access) {
  const valid = isPlainObject(access)
    && access.managed_rules_valid === true
    && access.ssh_allowlist_valid !== false;
  const grants = isPlainObject(access) && Array.isArray(access.grants) ? access.grants : [];
  const lines = [`SSH-правила: ${valid ? 'в норме' : 'требуют проверки'}, допусков IP: ${grants.length}`];
  for (const grant of grants.slice(0, 5)) {
    const item = isPlainObject(grant) ? grant : {};
    const mode = item.mode === 'temporary' ? 'до 15 минут' : 'постоянно';
    const ip = isCanonicalPublicIpv4(item.ipv4) ? item.ipv4 : 'неизвестный IP';
    lines.push(`  • ${ip} — ${mode}`);
  }
  if (grants.length > 5) lines.push(`  • ещё ${grants.length - 5}`);
  return lines;
}

function quarantineStateLabel(reachable, quarantined) {
  if (reachable !== true || typeof quarantined !== 'boolean') return 'состояние неизвестно';
  return quarantined ? 'в карантине' : 'разрешено';
}

function formatServerGuardControlSummary(result, request) {
  if (!isPlainObject(request)) return 'Действие ServerGuard выполнено.';
  const structured = isPlainObject(result) && isPlainObject(result.summary) ? result.summary : {};
  if (request.action === 'status') {
    const de = isPlainObject(structured.de) ? structured.de : {};
    const fn = isPlainObject(structured.fn) ? structured.fn : {};
    const lines = [
      `Германия: ${de.reachable === true ? 'на связи' : 'недоступна'}; FN→DE ${quarantineStateLabel(de.reachable, de.fn_to_de_quarantined)}.`,
      ...serverGuardAccessLines(de.access),
      `Финляндия: ${fn.reachable === true ? 'на связи' : 'недоступна'}; DE→FN ${quarantineStateLabel(fn.reachable, fn.de_to_fn_quarantined)}.`,
      ...serverGuardAccessLines(fn.access)
    ];
    if (result.code === 'partial_status') {
      lines.unshift('⚠️ Статус неполный: один из серверов сейчас недоступен. Доступы с доступного сервера всё равно можно отозвать.');
    } else if (result.code === 'guard_degraded') {
      lines.unshift('⚠️ ServerGuard обнаружил несоответствие защитных правил — требуется проверка.');
    }
    if (fn.quarantine_staging_only === true) {
      lines.push('⚠️ Карантин Финляндии удерживает резервное правило: защита действует, но основное правило нужно восстановить.');
    }
    if (fn.reachable === true && fn.rdp_rules_unchanged === false) {
      lines.push('⚠️ Правила удалённого рабочего стола (RDP) на Финляндии отличаются от зафиксированного снимка.');
    }
    if (fn.route === 'proxyjump-ru1') lines.push('Статус Финляндии получен через резервный транзитный маршрут.');
    return lines.join('\n');
  }

  if (request.action === 'quarantine' || request.action === 'unquarantine') {
    const direction = request.direction === 'de-to-fn' ? 'DE→FN' : 'FN→DE';
    return withAuditDegradedWarning(
      `Карантин ${direction} ${request.action === 'quarantine' ? 'включён' : 'снят'}. Состояние после изменения проверено.`,
      result
    );
  }

  if (request.action === 'allow-temporary' || request.action === 'allow-permanent') {
    const mode = request.action === 'allow-temporary' ? 'не более чем на 15 минут' : 'постоянно';
    const ip = isCanonicalPublicIpv4(request.ip) ? request.ip : 'неизвестный IP';
    return withAuditDegradedWarning(
      `IP ${ip} разрешён ${mode} на ${serverGuardTargetLabel(request.target)}. Правила проверены.`,
      result
    );
  }

  if (request.action === 'revoke') {
    return withAuditDegradedWarning(
      `Допуск SSH отозван на ${serverGuardTargetLabel(request.target)}. Правила после отзыва проверены.`,
      result
    );
  }

  return 'Действие ServerGuard выполнено.';
}

function withAuditDegradedWarning(text, result) {
  if (!isPlainObject(result) || result.code !== 'applied_audit_degraded') return text;
  return `${text}\n⚠️ Действие применено, но итоговая запись журнала не сохранилась.`;
}

function extractServerGuardRevokeOptions(result) {
  const structured = isPlainObject(result) && isPlainObject(result.summary) ? result.summary : {};
  const grouped = new Map();
  for (const node of ['de', 'fn']) {
    const nodeStatus = isPlainObject(structured[node]) ? structured[node] : {};
    const access = isPlainObject(nodeStatus.access) ? nodeStatus.access : {};
    const grants = Array.isArray(access.grants) ? access.grants : [];
    for (const raw of grants) {
      const grant = isPlainObject(raw) ? raw : {};
      const requestId = String(grant.request_id || '');
      const ipv4 = String(grant.ipv4 || '');
      const mode = grant.mode === 'temporary' || grant.mode === 'permanent' ? grant.mode : '';
      if (!isServerGuardGrantRequestId(requestId) || !isCanonicalPublicIpv4(ipv4) || !mode) continue;
      const key = `${requestId}\u0000${ipv4}\u0000${mode}`;
      const current = grouped.get(key) || { requestId, ipv4, mode, nodes: new Set() };
      current.nodes.add(node);
      grouped.set(key, current);
    }
  }
  return [...grouped.values()]
    .map((item) => ({
      requestId: item.requestId,
      ipv4: item.ipv4,
      mode: item.mode,
      target: item.nodes.has('de') && item.nodes.has('fn') ? 'both' : [...item.nodes][0]
    }))
    .sort((left, right) => left.ipv4.localeCompare(right.ipv4) || left.target.localeCompare(right.target));
}

function safeErrorCode(value, fallback = 'control_failed') {
  const code = String(value || '');
  return ERROR_CODE_PATTERN.test(code) ? code : fallback;
}

function serverGuardErrorMessage(result) {
  const code = safeErrorCode(result && result.code, 'unknown_error');
  const details = isPlainObject(result && result.details) ? result.details : {};
  const removed = isPlainObject(details.removed)
    ? ['de', 'fn'].filter((node) => isPlainObject(details.removed[node]))
    : [];
  const failures = isPlainObject(details.failures)
    ? ['de', 'fn'].filter((node) => typeof details.failures[node] === 'string')
    : [];
  const compensationFailures = isPlainObject(details.compensation_failures)
    ? ['de', 'fn'].filter((node) => typeof details.compensation_failures[node] === 'string')
    : [];
  const nodeLabel = (node) => node === 'de' ? 'Германия' : 'Финляндия';
  const outcome = [];
  if (removed.length) outcome.push(`отозвано: ${removed.map(nodeLabel).join(', ')}`);
  if (failures.length) outcome.push(`не отозвано: ${failures.map(nodeLabel).join(', ')}`);
  if (compensationFailures.length) outcome.push(`автооткат не подтверждён: ${compensationFailures.map(nodeLabel).join(', ')}`);
  const suffix = outcome.length ? ` Результат по серверам — ${outcome.join('; ')}.` : '';
  return `ServerGuard: ${KNOWN_ERRORS[code] || 'операция завершилась ошибкой'} (код ${code}).${suffix}`;
}

function createServerGuardControlAdapter(options = {}) {
  const spawn = typeof options.spawn === 'function' ? options.spawn : defaultSpawn;
  const command = String(options.command || '').trim();
  const timeoutMs = Number(options.timeoutMs == null ? DEFAULT_TIMEOUT_MS : options.timeoutMs);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;

  if (!command || !path.isAbsolute(command)) {
    throw new TypeError('ServerGuard control command must be an absolute path');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('ServerGuard control timeout must be a positive integer');
  }

  return async function runServerGuardControl(request) {
    const args = buildServerGuardControlArgs(request);
    const result = await runControlProcess({
      spawn,
      command,
      args,
      timeoutMs,
      log,
      setTimer,
      clearTimer,
      acceptDegradedStatus: request.action === 'status'
    });
    const structuredSummary = isPlainObject(result.summary) ? result.summary : null;
    return {
      ...result,
      structuredSummary,
      revokeOptions: request.action === 'status' ? extractServerGuardRevokeOptions(result) : [],
      summary: formatServerGuardControlSummary(result, request)
    };
  };
}

function runControlProcess({ spawn, command, args, timeoutMs, log, setTimer, clearTimer, acceptDegradedStatus = false }) {
  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer = null;
    let forceKillTimer = null;
    let child = null;

    const killTree = (signal) => {
      if (!child) return;
      if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch (_) {}
      }
      try { child.kill(signal); } catch (_) {}
    };

    const terminateTree = () => {
      killTree('SIGTERM');
      forceKillTimer = setTimer(() => killTree('SIGKILL'), FORCE_KILL_DELAY_MS);
      if (forceKillTimer && typeof forceKillTimer.unref === 'function') forceKillTimer.unref();
    };

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimer(timer);
      callback(value);
    };

    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
    } catch (_) {
      finish(reject, controlError('spawn_failed', 'ServerGuard: не удалось запустить управляющий модуль'));
      return;
    }

    if (!child || !child.stdout || !child.stderr || typeof child.on !== 'function') {
      finish(reject, controlError('spawn_failed', 'ServerGuard: не удалось запустить управляющий модуль'));
      return;
    }

    timer = setTimer(() => {
      terminateTree();
      finish(reject, controlError('timeout', 'ServerGuard: истёк таймаут управляющего модуля'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stdoutBytes += buffer.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        terminateTree();
        finish(reject, controlError('output_too_large', 'ServerGuard: ответ управляющего модуля слишком большой'));
        return;
      }
      stdoutChunks.push(buffer);
    });
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stderrBytes = Math.min(MAX_STDERR_BYTES, stderrBytes + buffer.length);
    });
    child.on('error', () => {
      finish(reject, controlError('spawn_failed', 'ServerGuard: не удалось запустить управляющий модуль'));
    });
    child.on('close', (code) => {
      if (forceKillTimer) clearTimer(forceKillTimer);
      if (settled) return;
      let result;
      try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const stdout = decoder.decode(Buffer.concat(stdoutChunks, stdoutBytes));
        result = JSON.parse(stdout.trim());
      } catch (_) {
        try {
          log(Object.freeze({ event: 'invalid_json', exitCode: Number.isInteger(code) ? code : null, stdoutBytes, stderrBytes }));
        } catch (_) {}
        finish(reject, controlError('invalid_json', 'ServerGuard: управляющий модуль вернул некорректный ответ'));
        return;
      }
      if (!isPlainObject(result)) {
        finish(reject, controlError('invalid_json', 'ServerGuard: управляющий модуль вернул некорректный ответ'));
        return;
      }
      const acceptedReadOnlyStatus = acceptDegradedStatus
        && (result.code === 'partial_status' || result.code === 'guard_degraded')
        && isPlainObject(result.summary);
      if ((code !== 0 || result.ok !== true) && !acceptedReadOnlyStatus) {
        const error = controlError(safeErrorCode(result.code), serverGuardErrorMessage(result));
        if (isPlainObject(result.details)) {
          error.partialOutcome = Object.freeze({
            removed: Object.freeze(['de', 'fn'].filter((node) => isPlainObject(result.details.removed) && isPlainObject(result.details.removed[node]))),
            failures: Object.freeze(['de', 'fn'].filter((node) => isPlainObject(result.details.failures) && typeof result.details.failures[node] === 'string')),
            compensationFailures: Object.freeze(['de', 'fn'].filter((node) => isPlainObject(result.details.compensation_failures) && typeof result.details.compensation_failures[node] === 'string'))
          });
        }
        finish(reject, error);
        return;
      }
      finish(resolve, result);
    });
  });
}

function controlError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  HELPER_WORST_CASE_MS,
  MAX_STDOUT_BYTES,
  TEMPORARY_ALLOW_SECONDS,
  buildServerGuardControlArgs,
  createServerGuardControlAdapter,
  extractServerGuardRevokeOptions,
  formatServerGuardControlSummary,
  serverGuardErrorMessage
};
