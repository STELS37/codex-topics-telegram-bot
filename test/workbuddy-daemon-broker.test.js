'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.join(__dirname, '..');
const brokerPath = path.join(root, 'tools', 'workbuddy-daemon-broker.js');
const adapterPath = path.join(root, 'tools', 'workbuddy-daemon-adapter.js');

function waitForFile(file, timeoutMs = 8000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error(`Timed out waiting for ${file}`));
      setTimeout(poll, 25);
    };
    poll();
  });
}

function parseTurn(stdout) {
  const events = stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const result = events.find((event) => event.type === 'result');
  return { events, sessionId: init && init.session_id, result: result && result.result, isError: result && result.is_error };
}

test('persistent broker keeps one native WorkBuddy session across separate adapter processes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-broker-test-'));
  const profile = path.join(tmp, 'profile');
  const socket = path.join(tmp, 'run', 'broker.sock');
  const fakeDaemon = path.join(tmp, 'fake-daemon.js');
  const mcpFile = path.join(profile, 'mcp.json');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'models.json'), '{}');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(fakeDaemon, String.raw`
'use strict';
let buffer = '';
let sessionCounter = 0;
const sessions = new Map();
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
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
    if (channel === 'auth:getAccount') result = { type: 'personal', nickname: 'fake' };
    else if (channel === 'auth:getToken') result = 'fake-auth-token';
    else if (channel === 'session:create') {
      const sid = 'fake-session-' + (++sessionCounter);
      sessions.set(sid, { prompts: [] });
      result = { sessionId: sid };
    } else if (channel === 'session:get') {
      result = { sessionId: frame.args[0], status: 'completed', eventHistory: [] };
    } else if (channel === 'session:sendMessage') {
      const sid = frame.args[0];
      const prompt = String(frame.args[1] || '');
      const state = sessions.get(sid);
      if (!state) {
        write({ type: 'rpc-error', id: frame.id, channel, error: { code: 'MISSING', message: 'missing session' } });
        continue;
      }
      state.prompts.push(prompt);
      const marker = prompt.includes('BROKER_SECOND') ? 'BROKER_SECOND' : 'BROKER_FIRST';
      write({ type: 'rpc-event', id: 'phase-' + state.prompts.length, channel: 'session:event:' + sid, result: {
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase: 'model_streaming' } } }
      } });
      write({ type: 'rpc-event', id: 'text-' + state.prompts.length, channel: 'session:event:' + sid, result: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-' + state.prompts.length, content: { type: 'text', text: marker } }
      } });
      result = { stopReason: 'end_turn', _meta: { 'codebuddy.ai': { lastAssistantText: marker } } };
    } else if (channel === 'daemon:shutdown') {
      result = true;
      setTimeout(() => process.exit(0), 20);
    }
    write({ type: 'rpc-response', id: frame.id, channel, result });
  }
});
`, { mode: 0o700 });

  const env = {
    ...process.env,
    WORKBUDDY_BROKER_SOCKET: socket,
    WORKBUDDY_DAEMON_ENTRY: fakeDaemon,
    WORKBUDDY_CONFIG_DIR: profile,
    WORKBUDDY_USER_DATA_DIR: tmp,
    WORKBUDDY_APP_ROOT: tmp,
    WORKBUDDY_RESOURCES_PATH: tmp,
    WORKBUDDY_PROMPT_TEMPLATES_DIR: tmp,
    WORKBUDDY_AUTH_WAIT_MS: '3000',
    WORKBUDDY_RPC_TIMEOUT_MS: '3000',
    WORKBUDDY_HEARTBEAT_MS: '1000',
    WORKBUDDY_BROKER_PROMPT_TIMEOUT_MS: '10000'
  };
  const broker = spawn(process.execPath, [brokerPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let brokerStdout = '';
  let brokerStderr = '';
  broker.stdout.on('data', (chunk) => { brokerStdout += chunk.toString(); });
  broker.stderr.on('data', (chunk) => { brokerStderr += chunk.toString(); });

  try {
    await waitForFile(socket);
    const args = [
      adapterPath, '-p', '--input-format', 'text', '--output-format', 'stream-json',
      '--include-partial-messages', '--model', 'custom-local:gpt-5.6-sol',
      '--effort', 'high', '--permission-mode', 'dontAsk', '--add-dir', tmp,
      '--mcp-config', mcpFile, '--strict-mcp-config'
    ];
    const firstRun = spawnSync(process.execPath, args, {
      input: 'Ответь строго: BROKER_FIRST\n', encoding: 'utf8', timeout: 10_000,
      env: { ...env, CODEBUDDY_API_KEY: 'fake-api-key' }
    });
    assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
    const first = parseTurn(firstRun.stdout);
    assert.equal(first.result, 'BROKER_FIRST');
    assert.equal(first.isError, false);
    assert.ok(first.sessionId);

    const secondRun = spawnSync(process.execPath, [...args, '--resume', first.sessionId], {
      input: 'Ответь строго: BROKER_SECOND\n', encoding: 'utf8', timeout: 10_000,
      env: { ...env, CODEBUDDY_API_KEY: 'fake-api-key' }
    });
    assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);
    const second = parseTurn(secondRun.stdout);
    assert.equal(second.result, 'BROKER_SECOND');
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.isError, false);
    assert.doesNotMatch(firstRun.stdout + firstRun.stderr + secondRun.stdout + secondRun.stderr + brokerStdout + brokerStderr, /fake-api-key|fake-auth-token/);
  } finally {
    broker.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { broker.kill('SIGKILL'); resolve(); }, 3000);
      broker.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
