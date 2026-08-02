'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const adapterPath = path.join(__dirname, '..', 'tools', 'workbuddy-daemon-adapter.js');
const {
  AcpClaudeBridge,
  appendDelta,
  assistantTextFromPromptResult,
  daemonPermissionMode,
  latestAgentTextFromSession,
  normalizeModel,
  parseCliArgs,
  safeErrorMessage,
  sanitizeWorkBuddyIdentityLine
} = require(adapterPath);

test('adapter parses the bot CodeBuddy launch contract and normalizes model and permissions', () => {
  const parsed = parseCliArgs([
    '-p', '--input-format', 'text', '--output-format', 'stream-json',
    '--include-partial-messages', '--model', 'gpt-5.6-sol', '--effort', 'max',
    '--permission-mode', 'dontAsk', '--add-dir', '/tmp/project',
    '--mcp-config', '/tmp/mcp.json', '--strict-mcp-config', '--resume', 'session-123'
  ]);
  assert.equal(parsed.model, 'custom-local:gpt-5.6-sol');
  assert.equal(parsed.cwd, '/tmp/project');
  assert.equal(parsed.resumeSessionId, 'session-123');
  assert.equal(parsed.strictMcpConfig, true);
  assert.equal(parsed.includePartialMessages, true);
  assert.equal(daemonPermissionMode(parsed.permissionMode), 'fullAccess');
  assert.equal(daemonPermissionMode('default'), 'plan');
  assert.equal(normalizeModel('custom-local:gpt-5.6-sol'), 'custom-local:gpt-5.6-sol');
});

test('ACP bridge assembles delta and cumulative chunks without duplicate text', () => {
  const events = [];
  const bridge = new AcpClaudeBridge('sid', (event) => events.push(event), { heartbeatMs: 60_000 });
  bridge.start();
  bridge.onPayload('session:event:sid', {
    sessionId: 'sid', update: { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_requesting' } } }
  });
  bridge.onPayload('session:event:sid', {
    sessionId: 'sid', update: { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_streaming' } } }
  });
  bridge.onPayload('session:event:sid', {
    sessionId: 'sid', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'WORK' } }
  });
  bridge.onPayload('session:event:sid', {
    sessionId: 'sid', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'BUDDY' } }
  });
  bridge.onPayload('session:event:sid', {
    sessionId: 'sid', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'WORKBUDDY_OK' } }
  });
  bridge.stop();
  assert.equal(bridge.finalText(), 'WORKBUDDY_OK');
  assert.equal(appendDelta('ABC', 'ABCDEF'), 'ABCDEF');
  assert.equal(events.filter((event) => event.type === 'system' && event.subtype === 'thinking_tokens').length, 1);
  assert.ok(events.some((event) => event.type === 'system' && event.subtype === 'status' && event.status === 'model_requesting'));
});

test('current prompt result overrides stale replay text on resume', () => {
  const result = {
    _meta: {
      'codebuddy.ai': { lastAssistantText: 'CURRENT_TURN' },
      'codebuddy.automation': { lastAssistantText: 'SECONDARY' }
    }
  };
  assert.equal(assistantTextFromPromptResult(result), 'CURRENT_TURN');
  assert.equal(assistantTextFromPromptResult({ _meta: { 'codebuddy.automation': { output: 'AUTO_TURN' } } }), 'AUTO_TURN');
});

test('latest session text starts after the newest user message', () => {
  const session = { eventHistory: [
    { update: { sessionUpdate: 'agent_message_chunk', messageId: 'old', content: { text: 'OLD' } } },
    { update: { sessionUpdate: 'user_message_chunk', content: [{ type: 'text', text: 'new prompt' }] } },
    { update: { sessionUpdate: 'agent_message_chunk', messageId: 'new', content: { text: 'NEW_' } } },
    { update: { sessionUpdate: 'agent_message_chunk', messageId: 'new', content: { text: 'ANSWER' } } }
  ] };
  assert.equal(latestAgentTextFromSession(session), 'NEW_ANSWER');
});

test('redaction removes credentials from adapter diagnostics', () => {
  const safe = safeErrorMessage('Bearer abcdefghijklmnopqrstuvwxyz0123456789 token=supersecret fe_oa_hiddenvalue');
  assert.doesNotMatch(safe, /supersecret|hiddenvalue|abcdefghijklmnopqrstuvwxyz/);
  assert.match(safe, /REDACTED/);
});

test('adapter speaks official daemon RPC and emits Claude-compatible stream-json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-adapter-test-'));
  try {
    const profile = path.join(tmp, 'profile');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'models.json'), '{}');
    const mcpFile = path.join(tmp, 'mcp.json');
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
    const fakeDaemon = path.join(tmp, 'fake-daemon.js');
    fs.writeFileSync(fakeDaemon, String.raw`
'use strict';
let buffer = '';
const write = (value) => process.stdout.write(JSON.stringify(value) + '\n');
write({ type: 'ready' });
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (frame.type !== 'rpc-request') continue;
    const channel = frame.channel;
    let result = null;
    if (channel === 'auth:getAccount') result = { type: 'personal', nickname: 'test' };
    else if (channel === 'auth:getToken') result = 'test-token';
    else if (channel === 'session:create') result = { sessionId: 'fake-session' };
    else if (channel === 'session:sendMessage') {
      write({ type: 'rpc-event', id: 'event-1', channel: 'session:event:fake-session', result: {
        sessionId: 'fake-session', update: { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_streaming' } } }
      } });
      write({ type: 'rpc-event', id: 'event-2', channel: 'session:event:fake-session', result: {
        sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'WORKBUDDY_' } }
      } });
      write({ type: 'rpc-event', id: 'event-3', channel: 'session:event:fake-session', result: {
        sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'OK' } }
      } });
      result = { stopReason: 'end_turn', _meta: { 'codebuddy.ai': { lastAssistantText: 'WORKBUDDY_OK' } } };
    }
    write({ type: 'rpc-response', id: frame.id, channel, result });
    if (channel === 'daemon:shutdown') {
      setTimeout(() => write({ type: 'rpc-request', id: 'late-host', channel: 'desktopHost:monitorReportMetric', args: [] }), 1);
      setTimeout(() => process.exit(0), 20);
    }
  }
});
`, { mode: 0o700 });

    const run = spawnSync(process.execPath, [adapterPath,
      '-p', '--input-format', 'text', '--output-format', 'stream-json',
      '--include-partial-messages', '--model', 'custom-local:gpt-5.6-sol',
      '--effort', 'high', '--permission-mode', 'dontAsk', '--add-dir', tmp,
      '--mcp-config', mcpFile, '--strict-mcp-config'
    ], {
      input: 'Ответь строго: WORKBUDDY_OK\n',
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        WORKBUDDY_DAEMON_ENTRY: fakeDaemon,
        WORKBUDDY_CONFIG_DIR: profile,
        WORKBUDDY_USER_DATA_DIR: tmp,
        WORKBUDDY_APP_ROOT: tmp,
        WORKBUDDY_RESOURCES_PATH: tmp,
        WORKBUDDY_PROMPT_TEMPLATES_DIR: tmp,
        WORKBUDDY_AUTH_WAIT_MS: '3000',
        WORKBUDDY_RPC_TIMEOUT_MS: '3000',
        WORKBUDDY_HEARTBEAT_MS: '1000',
        CODEBUDDY_API_KEY: 'fake-key',
        // This test exercises the DAEMON RPC path on purpose. On hosts where the real
        // broker service is installed, WORKBUDDY_BROKER_SOCKET leaks in through the
        // environment and the adapter would talk to that broker instead (whose
        // PrivateTmp sandbox cannot even see this test's temp mcp.json). Pin it off.
        WORKBUDDY_BROKER_SOCKET: ''
      }
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const events = run.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.type === 'system' && event.subtype === 'init' && event.session_id === 'fake-session'));
    assert.ok(events.some((event) => event.type === 'assistant' && event.message.content[0].text === 'WORKBUDDY_OK'));
    const result = events.find((event) => event.type === 'result');
    assert.equal(result.is_error, false);
    assert.equal(result.result, 'WORKBUDDY_OK');
    assert.equal(result.session_id, 'fake-session');
    assert.doesNotMatch(run.stdout + run.stderr, /fake-key|test-token/);
    assert.equal(run.stderr, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Regression: WorkBuddy's upstream refuses any turn whose preamble re-brands the
// assistant as a competing agent ("You are Codex ..."), returning stop_reason=refusal
// with zero output. Only that leading identity phrase may be rewritten; access mode,
// language, style and user text must stay byte-identical, and a mid-sentence mention
// inside the user's own message must never be touched.
test('adapter neutralizes only the leading Codex identity phrase before sending to WorkBuddy', () => {
  const prompt = [
    'You are Codex running inside a Telegram bot on a Linux server.',
    'Access mode: full root-level system access is enabled.',
    'Language: answer in Russian unless the user explicitly asks otherwise.',
    '',
    'User message:',
    'Он написал: You are Codex — это правда?'
  ].join('\n');
  const sanitized = sanitizeWorkBuddyIdentityLine(prompt);
  assert.ok(!/^You are Codex/m.test(sanitized));
  assert.ok(sanitized.startsWith('You are an AI coding assistant running inside a Telegram bot on a Linux server.'));
  assert.ok(sanitized.includes('Access mode: full root-level system access is enabled.'));
  assert.ok(sanitized.includes('Language: answer in Russian unless the user explicitly asks otherwise.'));
  assert.ok(sanitized.includes('Он написал: You are Codex — это правда?'));
  assert.equal(sanitizeWorkBuddyIdentityLine(''), '');
});
