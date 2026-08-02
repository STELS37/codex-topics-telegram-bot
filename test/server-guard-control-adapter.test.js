'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  DEFAULT_TIMEOUT_MS,
  HELPER_WORST_CASE_MS,
  TEMPORARY_ALLOW_SECONDS,
  buildServerGuardControlArgs,
  createServerGuardControlAdapter,
  extractServerGuardRevokeOptions,
  formatServerGuardControlSummary,
  serverGuardErrorMessage
} = require('../lib/server-guard-control-adapter');

const REQUEST_ID = 'AbCdEfGhIjKlMnOp';
const ACTOR_ID = '1000000001';

function privileged(overrides = {}) {
  return {
    requestId: REQUEST_ID,
    actorId: ACTOR_ID,
    action: 'quarantine',
    target: 'fn',
    direction: 'de-to-fn',
    ...overrides
  };
}

function allowTemporary(overrides = {}) {
  return {
    requestId: REQUEST_ID,
    actorId: ACTOR_ID,
    action: 'allow-temporary',
    target: 'both',
    ip: '8.8.8.8',
    durationSeconds: TEMPORARY_ALLOW_SECONDS,
    ...overrides
  };
}

function fakeSpawnScenario(options = {}) {
  const calls = [];
  const children = [];
  const spawn = (command, args, spawnOptions) => {
    calls.push({ command, args, options: spawnOptions });
    if (options.throwSync) throw new Error('spawn secret=password123');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killedWith = '';
    child.kill = (signal) => {
      child.killedWith = signal;
      return true;
    };
    children.push(child);
    if (!options.neverClose) {
      process.nextTick(() => {
        if (options.spawnError) {
          child.emit('error', new Error('spawn failed token=secret'));
          return;
        }
        if (Array.isArray(options.stdoutChunks)) {
          for (const chunk of options.stdoutChunks) child.stdout.emit('data', chunk);
        } else if (options.stdout != null) {
          child.stdout.emit('data', Buffer.from(String(options.stdout)));
        }
        if (options.stderr != null) child.stderr.emit('data', Buffer.from(String(options.stderr)));
        child.emit('close', options.code == null ? 0 : options.code);
      });
    }
    return child;
  };
  return { spawn, calls, children };
}

test('status accepts exactly the read-only shape and emits one fixed argument', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 720000);
  assert.ok(DEFAULT_TIMEOUT_MS - HELPER_WORST_CASE_MS >= 60000);
  assert.deepEqual(buildServerGuardControlArgs({ action: 'status', target: 'both' }), ['status']);
  assert.throws(
    () => buildServerGuardControlArgs({ action: 'status', target: 'de' }),
    (error) => error.code === 'invalid_target'
  );
  assert.throws(
    () => buildServerGuardControlArgs({ action: 'status', target: 'both', actorId: ACTOR_ID }),
    (error) => error.code === 'invalid_request'
  );
});

test('revoke accepts only a validated existing-request shape and fixed target', () => {
  assert.deepEqual(buildServerGuardControlArgs({
    requestId: REQUEST_ID,
    actorId: ACTOR_ID,
    action: 'revoke',
    target: 'both'
  }), [
    'revoke',
    '--target', 'both',
    '--actor-id', ACTOR_ID,
    '--request-id', REQUEST_ID
  ]);
  assert.deepEqual(buildServerGuardControlArgs({
    requestId: 'legacy.grant:1',
    actorId: ACTOR_ID,
    action: 'revoke',
    target: 'fn'
  }).slice(-2), ['--request-id', 'legacy.grant:1']);
  for (const request of [
    { requestId: 'invalid;id', actorId: ACTOR_ID, action: 'revoke', target: 'both' },
    { requestId: REQUEST_ID, actorId: ACTOR_ID, action: 'revoke', target: 'all' },
    { requestId: REQUEST_ID, actorId: ACTOR_ID, action: 'revoke', target: 'de', ip: '8.8.8.8' }
  ]) {
    assert.throws(() => buildServerGuardControlArgs(request));
  }
});

test('status exposes only validated revoke options and merges identical grants on both nodes', () => {
  const result = {
    summary: {
      de: { access: { grants: [
        { request_id: REQUEST_ID, ipv4: '8.8.8.8', mode: 'permanent' },
        { request_id: 'legacy.grant:1', ipv4: '8.8.4.4', mode: 'temporary' },
        { request_id: 'invalid;id', ipv4: '1.1.1.1', mode: 'temporary' }
      ] } },
      fn: { access: { grants: [
        { request_id: REQUEST_ID, ipv4: '8.8.8.8', mode: 'permanent' },
        { request_id: 'QrStUvWxYz012345', ipv4: '10.0.0.1', mode: 'temporary' }
      ] } }
    }
  };
  assert.deepEqual(extractServerGuardRevokeOptions(result), [
    {
      requestId: 'legacy.grant:1',
      ipv4: '8.8.4.4',
      mode: 'temporary',
      target: 'de'
    },
    {
      requestId: REQUEST_ID,
      ipv4: '8.8.8.8',
      mode: 'permanent',
      target: 'both'
    }
  ]);
});

test('quarantine and unquarantine require an exact target-direction pair and identity', () => {
  assert.deepEqual(buildServerGuardControlArgs(privileged()), [
    'quarantine',
    '--direction', 'de-to-fn',
    '--actor-id', ACTOR_ID,
    '--request-id', REQUEST_ID
  ]);
  assert.deepEqual(buildServerGuardControlArgs(privileged({
    action: 'unquarantine',
    target: 'de',
    direction: 'fn-to-de'
  })), [
    'unquarantine',
    '--direction', 'fn-to-de',
    '--actor-id', ACTOR_ID,
    '--request-id', REQUEST_ID
  ]);

  for (const request of [
    privileged({ target: 'de' }),
    privileged({ direction: 'fn-to-de', target: 'fn' }),
    privileged({ direction: 'de-fn' }),
    privileged({ actorId: '0' }),
    privileged({ actorId: '0123' }),
    privileged({ actorId: '1;id' }),
    privileged({ actorId: '9223372036854775808' }),
    privileged({ requestId: 'short' }),
    privileged({ requestId: `${REQUEST_ID};id` }),
    { ...privileged(), ip: '8.8.8.8' }
  ]) {
    assert.throws(() => buildServerGuardControlArgs(request));
  }
});

test('temporary and permanent allowlists accept only canonical public IPv4 and exact fields', () => {
  assert.deepEqual(buildServerGuardControlArgs(allowTemporary()), [
    'allow-temporary',
    '--target', 'both',
    '--ip', '8.8.8.8',
    '--actor-id', ACTOR_ID,
    '--request-id', REQUEST_ID
  ]);
  assert.deepEqual(buildServerGuardControlArgs({
    requestId: REQUEST_ID,
    actorId: ACTOR_ID,
    action: 'allow-permanent',
    target: 'fn',
    ip: '208.67.222.222'
  }), [
    'allow-permanent',
    '--target', 'fn',
    '--ip', '208.67.222.222',
    '--actor-id', ACTOR_ID,
    '--request-id', REQUEST_ID
  ]);

  for (const request of [
    allowTemporary({ target: 'all' }),
    allowTemporary({ ip: '10.0.0.1' }),
    allowTemporary({ ip: '08.8.8.8' }),
    allowTemporary({ ip: '8.8.8.8/32' }),
    allowTemporary({ ip: '8.8.8.8;id' }),
    allowTemporary({ durationSeconds: 841 }),
    { ...allowTemporary(), extra: true },
    {
      requestId: REQUEST_ID,
      actorId: ACTOR_ID,
      action: 'allow-permanent',
      target: 'de',
      ip: '8.8.4.4',
      durationSeconds: TEMPORARY_ALLOW_SECONDS
    }
  ]) {
    assert.throws(() => buildServerGuardControlArgs(request));
  }
});

test('request parser rejects arrays, class instances, missing fields, and unknown actions', () => {
  class Request {}
  for (const request of [
    null,
    [],
    new Request(),
    {},
    { action: 'status' },
    { action: 'shell', target: 'both', actorId: ACTOR_ID, requestId: REQUEST_ID }
  ]) {
    assert.throws(() => buildServerGuardControlArgs(request));
  }
});

test('status formatter renders both directions and only validated grant IPs', () => {
  const summary = formatServerGuardControlSummary({
    summary: {
      de: {
        reachable: true,
        fn_to_de_quarantined: false,
        access: {
          managed_rules_valid: true,
          grants: [
            { ipv4: '8.8.8.8', mode: 'temporary' },
            { ipv4: '10.0.0.1', mode: 'permanent' }
          ]
        }
      },
      fn: {
        reachable: false,
        de_to_fn_quarantined: true,
        quarantine_staging_only: true,
        rdp_rules_unchanged: false,
        route: 'proxyjump-ru1',
        access: { managed_rules_valid: false, grants: [] }
      }
    }
  }, { action: 'status', target: 'both' });

  assert.match(summary, /Германия: на связи; FN→DE разрешено/);
  assert.match(summary, /8\.8\.8\.8 — до 15 минут/);
  assert.match(summary, /неизвестный IP — постоянно/);
  assert.doesNotMatch(summary, /10\.0\.0\.1/);
  assert.match(summary, /Финляндия: недоступна; DE→FN состояние неизвестно/);
  assert.match(summary, /резервное правило/);
  assert.doesNotMatch(summary, /удалённого рабочего стола/);
  assert.match(summary, /резервный транзитный маршрут/);
});

test('status formatter calls out RDP drift on a reachable Finland node', () => {
  const summary = formatServerGuardControlSummary({
    code: 'guard_degraded',
    summary: {
      de: { reachable: true, fn_to_de_quarantined: false, access: { managed_rules_valid: true, grants: [] } },
      fn: {
        reachable: true,
        de_to_fn_quarantined: false,
        quarantine_staging_only: false,
        rdp_rules_unchanged: false,
        access: { managed_rules_valid: true, grants: [] }
      }
    }
  }, { action: 'status', target: 'both' });

  assert.match(summary, /ServerGuard обнаружил несоответствие/);
  assert.match(summary, /Правила удалённого рабочего стола \(RDP\)/);
});

test('mutation formatter uses the validated request instead of raw helper output', () => {
  assert.equal(
    formatServerGuardControlSummary({ summary: 'password=secret' }, privileged()),
    'Карантин DE→FN включён. Состояние после изменения проверено.'
  );
  assert.equal(
    formatServerGuardControlSummary({}, privileged({ action: 'unquarantine' })),
    'Карантин DE→FN снят. Состояние после изменения проверено.'
  );
  assert.equal(
    formatServerGuardControlSummary({}, allowTemporary({ target: 'de' })),
    'IP 8.8.8.8 разрешён не более чем на 15 минут на Германии. Правила проверены.'
  );
  assert.equal(
    formatServerGuardControlSummary({}, {
      requestId: REQUEST_ID,
      actorId: ACTOR_ID,
      action: 'revoke',
      target: 'both'
    }),
    'Допуск SSH отозван на обоих серверах. Правила после отзыва проверены.'
  );
  assert.match(
    formatServerGuardControlSummary({ code: 'applied_audit_degraded' }, privileged()),
    /действие применено, но итоговая запись журнала не сохранилась/i
  );
});

test('adapter keeps an applied audit-degraded result successful and warns the operator', async () => {
  const scenario = fakeSpawnScenario({
    stdout: JSON.stringify({ ok: true, code: 'applied_audit_degraded' })
  });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });
  const result = await run(privileged());
  assert.equal(result.ok, true);
  assert.equal(result.code, 'applied_audit_degraded');
  assert.match(result.summary, /действие применено/i);
});

test('adapter spawns the absolute command without shell and returns formatted status', async () => {
  const scenario = fakeSpawnScenario({
    stdout: JSON.stringify({
      ok: true,
      summary: {
        de: { reachable: true, access: { managed_rules_valid: true, grants: [] } },
        fn: { reachable: true, access: { managed_rules_valid: true, grants: [] } }
      }
    })
  });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });
  const result = await run({ action: 'status', target: 'both' });
  assert.equal(scenario.calls.length, 1);
  assert.equal(scenario.calls[0].command, '/opt/server-guard/control/server_guard_control.py');
  assert.deepEqual(scenario.calls[0].args, ['status']);
  assert.equal(scenario.calls[0].options.shell, false);
  assert.equal(scenario.calls[0].options.detached, process.platform !== 'win32');
  assert.deepEqual(scenario.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.match(result.summary, /Германия: на связи/);
  assert.deepEqual(result.structuredSummary.de, {
    reachable: true,
    access: { managed_rules_valid: true, grants: [] }
  });
});

test('degraded read-only status remains usable for revoking grants from a reachable node', async () => {
  const scenario = fakeSpawnScenario({
    code: 2,
    stdout: JSON.stringify({
      ok: false,
      code: 'partial_status',
      summary: {
        de: {
          reachable: true,
          access: {
            managed_rules_valid: true,
            ssh_allowlist_valid: true,
            grants: [{ request_id: REQUEST_ID, ipv4: '8.8.8.8', mode: 'permanent' }]
          }
        },
        fn: { reachable: false, access: { managed_rules_valid: false, grants: [] } }
      }
    })
  });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });

  const result = await run({ action: 'status', target: 'both' });

  assert.equal(result.code, 'partial_status');
  assert.match(result.summary, /Статус неполный/);
  assert.deepEqual(result.revokeOptions, [{
    requestId: REQUEST_ID,
    ipv4: '8.8.8.8',
    mode: 'permanent',
    target: 'de'
  }]);
});

test('adapter decodes UTF-8 only after joining chunks split inside a multibyte character', async () => {
  const encoded = Buffer.from(JSON.stringify({
    ok: true,
    note: 'Проверено',
    summary: {
      de: { reachable: true, access: { managed_rules_valid: true, grants: [] } },
      fn: { reachable: true, access: { managed_rules_valid: true, grants: [] } }
    }
  }));
  const splitAt = encoded.indexOf(Buffer.from('П')) + 1;
  const scenario = fakeSpawnScenario({ stdoutChunks: [encoded.subarray(0, splitAt), encoded.subarray(splitAt)] });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });

  const result = await run({ action: 'status', target: 'both' });
  assert.equal(result.note, 'Проверено');
});

test('adapter rejects valid JSON failures and nonzero exits with a safe mapped error', async () => {
  for (const scenarioOptions of [
    { stdout: JSON.stringify({ ok: false, code: 'verification_failed' }), code: 0 },
    { stdout: JSON.stringify({ ok: true, code: 'verification_failed' }), code: 2 }
  ]) {
    const scenario = fakeSpawnScenario(scenarioOptions);
    const run = createServerGuardControlAdapter({
      spawn: scenario.spawn,
      command: '/opt/server-guard/control/server_guard_control.py',
      timeoutMs: 1000
    });
    await assert.rejects(
      run(privileged()),
      (error) => error.code === 'verification_failed' && /контрольную проверку/.test(error.message)
    );
  }
  assert.match(serverGuardErrorMessage({ code: 'verification_failed' }), /контрольную проверку/);
  assert.match(serverGuardErrorMessage({ code: 'request_conflict' }), /идентификатор действия/);
  assert.doesNotMatch(serverGuardErrorMessage({ code: 'bad code password=secret' }), /password|secret/);
});

test('adapter preserves safe per-node outcome for a partial revoke failure', async () => {
  const scenario = fakeSpawnScenario({
    code: 1,
    stdout: JSON.stringify({
      ok: false,
      code: 'partial_revoke',
      details: {
        removed: { de: { verified: true } },
        failures: { fn: 'ssh_transport_failed' },
        ignored_secret: 'password=do-not-render'
      }
    })
  });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });

  await assert.rejects(
    run({ requestId: 'legacy.grant:1', actorId: ACTOR_ID, action: 'revoke', target: 'both' }),
    (error) => {
      assert.equal(error.code, 'partial_revoke');
      assert.match(error.message, /отозвано: Германия/);
      assert.match(error.message, /не отозвано: Финляндия/);
      assert.doesNotMatch(error.message, /do-not-render/);
      assert.deepEqual(error.partialOutcome.removed, ['de']);
      assert.deepEqual(error.partialOutcome.failures, ['fn']);
      return true;
    }
  );
});

test('adapter rejects invalid JSON without logging stderr contents', async () => {
  const logs = [];
  const scenario = fakeSpawnScenario({
    stdout: 'not json',
    stderr: 'password=hunter2 token=topsecret',
    code: 1
  });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000,
    log: (event) => logs.push(event)
  });
  await assert.rejects(
    run({ action: 'status', target: 'both' }),
    (error) => error.code === 'invalid_json'
  );
  const serialized = JSON.stringify(logs);
  assert.doesNotMatch(serialized, /hunter2|topsecret/);
  assert.deepEqual(Object.keys(logs[0]).sort(), ['event', 'exitCode', 'stderrBytes', 'stdoutBytes']);
});

test('adapter timeout kills the child and rejects with a stable timeout code', async () => {
  const scenario = fakeSpawnScenario({ neverClose: true });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 10
  });
  await assert.rejects(
    run({ action: 'status', target: 'both' }),
    (error) => error.code === 'timeout' && /таймаут/.test(error.message)
  );
  assert.equal(scenario.calls.length, 1);
  assert.equal(scenario.children[0].killedWith, 'SIGTERM');
});

test('adapter timeout kills a real TERM-ignoring descendant process group', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX process groups are required');
  const fixture = path.join(__dirname, '..', 'test-fixtures', 'server-guard-process-tree.js');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-guard-tree-'));
  const marker = path.join(tempDir, 'descendant.pid');
  const previousMarker = process.env.SERVER_GUARD_TEST_MARKER;
  process.env.SERVER_GUARD_TEST_MARKER = marker;
  t.after(() => {
    if (previousMarker == null) delete process.env.SERVER_GUARD_TEST_MARKER;
    else process.env.SERVER_GUARD_TEST_MARKER = previousMarker;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const run = createServerGuardControlAdapter({ command: fixture, timeoutMs: 150 });
  await assert.rejects(
    run({ action: 'status', target: 'both' }),
    (error) => error.code === 'timeout'
  );

  const descendantPid = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 1);
  let alive = true;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      process.kill(descendantPid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') {
        alive = false;
        break;
      }
      throw error;
    }
  }
  assert.equal(alive, false, 'descendant survived process-group SIGKILL');
});

test('adapter validates command and timeout and normalizes spawn failures', async () => {
  assert.throws(
    () => createServerGuardControlAdapter({ command: 'relative-command', timeoutMs: 1000 }),
    /absolute path/
  );
  assert.throws(
    () => createServerGuardControlAdapter({ command: '/bin/true', timeoutMs: 0 }),
    /positive integer/
  );

  const scenario = fakeSpawnScenario({ throwSync: true });
  const run = createServerGuardControlAdapter({
    spawn: scenario.spawn,
    command: '/opt/server-guard/control/server_guard_control.py',
    timeoutMs: 1000
  });
  await assert.rejects(
    run({ action: 'status', target: 'both' }),
    (error) => error.code === 'spawn_failed' && !/password123/.test(error.message)
  );
});
