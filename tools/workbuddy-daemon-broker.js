#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  AcpClaudeBridge,
  RpcProcess,
  assistantTextFromPromptResult,
  daemonEnvironment,
  daemonPermissionMode,
  latestAgentTextFromSession,
  normalizeEffort,
  normalizeModel,
  runtimeOptions,
  safeErrorMessage,
  waitForAuth
} = require('./workbuddy-daemon-adapter');

const DEFAULT_SOCKET = '/run/workbuddy-desktop-agent/broker.sock';
const DEFAULT_IDLE_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_MAX_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_PROMPT_TIMEOUT_MS = 12 * 60 * 1000;
const DEFAULT_MODEL_START_TIMEOUT_MS = 90 * 1000;

function intEnv(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function sessionHash(sessionId) {
  return sessionId ? crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12) : 'none';
}

function keyHash(apiKey) {
  return apiKey ? crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(-12) : 'none';
}

function writeFrame(socket, frame) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(`${JSON.stringify(frame)}\n`);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateRequest(raw) {
  if (!isPlainObject(raw) || raw.type !== 'prompt') throw new Error('Invalid broker request');
  const requestId = String(raw.requestId || '').trim();
  const prompt = String(raw.prompt || '');
  const apiKey = String(raw.apiKey || '');
  const cwd = path.resolve(String(raw.cwd || process.cwd()));
  const model = normalizeModel(raw.model);
  const permissionMode = daemonPermissionMode(raw.permissionMode);
  const effort = normalizeEffort(raw.effort);
  const sessionId = String(raw.sessionId || '').trim();
  const mcpConfigFile = raw.mcpConfigFile ? path.resolve(String(raw.mcpConfigFile)) : '';
  if (!/^[A-Za-z0-9._:-]{8,160}$/.test(requestId)) throw new Error('Invalid requestId');
  if (!prompt.trim()) throw new Error('Prompt is empty');
  if (Buffer.byteLength(prompt) > 16 * 1024 * 1024) throw new Error('Prompt is too large');
  if (!apiKey || apiKey.length > 4096) throw new Error('WorkBuddy API key is unavailable');
  if (sessionId && !/^[A-Za-z0-9._:-]{8,200}$/.test(sessionId)) throw new Error('Invalid sessionId');
  if (mcpConfigFile && !fs.existsSync(mcpConfigFile)) throw new Error(`MCP config not found: ${mcpConfigFile}`);
  return { requestId, prompt, apiKey, cwd, model, permissionMode, effort, sessionId, mcpConfigFile };
}

class WorkBuddyBroker {
  constructor() {
    this.socketPath = path.resolve(process.env.WORKBUDDY_BROKER_SOCKET || DEFAULT_SOCKET);
    this.runtimeDir = path.dirname(this.socketPath);
    this.options = runtimeOptions(process.env);
    this.options.env = daemonEnvironment(this.options);
    this.maxSessions = intEnv('WORKBUDDY_BROKER_MAX_SESSIONS', DEFAULT_MAX_SESSIONS, 4, 512);
    this.idleMs = intEnv('WORKBUDDY_BROKER_SESSION_IDLE_MS', DEFAULT_IDLE_MS, 60_000, 7 * 24 * 60 * 60 * 1000);
    this.promptTimeoutMs = intEnv('WORKBUDDY_BROKER_PROMPT_TIMEOUT_MS', DEFAULT_PROMPT_TIMEOUT_MS, 30_000, 60 * 60 * 1000);
    this.modelStartTimeoutMs = intEnv('WORKBUDDY_BROKER_MODEL_START_TIMEOUT_MS', DEFAULT_MODEL_START_TIMEOUT_MS, 1_000, 10 * 60 * 1000);
    this.maxLineBytes = intEnv('WORKBUDDY_BROKER_MAX_LINE_BYTES', DEFAULT_MAX_LINE_BYTES, 1024 * 1024, 64 * 1024 * 1024);
    this.rpc = null;
    this.rpcStarting = null;
    this.accountType = 'personal';
    this.server = null;
    this.sessions = new Map();
    this.requests = new Map();
    this.locks = new Map();
    this.stopping = false;
    this.startedAt = Date.now();
    this.janitor = null;
  }

  log(message, fields = {}) {
    const safe = Object.entries(fields).map(([key, value]) => `${key}=${String(value)}`).join(' ');
    process.stderr.write(`[workbuddy-broker] ${message}${safe ? ` ${safe}` : ''}\n`);
  }

  async ensureDaemon() {
    if (this.rpc) return this.rpc;
    if (this.rpcStarting) return this.rpcStarting;
    this.rpcStarting = (async () => {
      const rpc = new RpcProcess(this.options);
      await rpc.start();
      const account = await waitForAuth(rpc, this.options.authWaitMs);
      this.accountType = String(account.type || account.accountType || 'personal');
      this.rpc = rpc;
      this.log('daemon-ready', { accountType: this.accountType });
      return rpc;
    })();
    try {
      return await this.rpcStarting;
    } finally {
      this.rpcStarting = null;
    }
  }

  async resetDaemon(reason) {
    const previous = this.rpc;
    this.rpc = null;
    this.sessions.clear();
    if (previous) await previous.stop().catch(() => {});
    this.log('daemon-reset', { reason: safeErrorMessage(reason, 180).replace(/\s+/g, '_') });
  }

  async withLock(lockKey, fn) {
    const previous = this.locks.get(lockKey) || Promise.resolve();
    let release;
    const barrier = new Promise((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => barrier);
    this.locks.set(lockKey, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(lockKey) === tail) this.locks.delete(lockKey);
    }
  }

  async evictIfNeeded(rpc) {
    if (this.sessions.size < this.maxSessions) return;
    const candidates = [...this.sessions.entries()]
      .filter(([sid]) => ![...this.requests.values()].some((request) => request.sessionId === sid))
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const victim = candidates[0];
    if (!victim) throw new Error('WorkBuddy session capacity is busy');
    await rpc.invoke('session:destroy', victim[0]).catch(() => {});
    this.sessions.delete(victim[0]);
    this.log('session-evicted', { session: sessionHash(victim[0]), reason: 'capacity' });
  }

  async createSession(rpc, request, replacedSessionId = '') {
    await this.evictIfNeeded(rpc);
    const created = await rpc.invoke('session:create', {
      cwd: request.cwd,
      config: {
        permissionMode: request.permissionMode,
        useSandboxCLI: false,
        model: request.model,
        sessionSettings: { thoughtLevel: request.effort }
      },
      model: request.model,
      permissionMode: request.permissionMode,
      env: {
        CODEBUDDY_API_KEY: request.apiKey,
        CODEBUDDY_DISABLE_BUILTIN_MODELS: '1',
        CODEBUDDY_SKIP_GIT_BASH_CHECK: '1',
        CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
        CODEBUDDY_DISABLE_CRON: '1',
        CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP: '1',
        DISABLE_TELEMETRY: '1'
      }
    });
    const sessionId = String(created && (created.sessionId || created.id) || '');
    if (!sessionId) throw new Error('WorkBuddy session:create returned no session id');
    this.sessions.set(sessionId, {
      cwd: request.cwd,
      model: request.model,
      permissionMode: request.permissionMode,
      effort: request.effort,
      keyId: keyHash(request.apiKey),
      createdAt: Date.now(),
      lastUsedAt: Date.now()
    });
    this.log('session-created', {
      session: sessionHash(sessionId),
      key: keyHash(request.apiKey),
      replaced: replacedSessionId ? sessionHash(replacedSessionId) : 'none'
    });
    return { sessionId, replacedSessionId };
  }

  async resolveSession(rpc, request) {
    if (!request.sessionId) return this.createSession(rpc, request);
    const existing = this.sessions.get(request.sessionId);
    if (!existing) return this.createSession(rpc, request, request.sessionId);
    if (existing.cwd !== request.cwd || existing.keyId !== keyHash(request.apiKey)) {
      await rpc.invoke('session:destroy', request.sessionId).catch(() => {});
      this.sessions.delete(request.sessionId);
      return this.createSession(rpc, request, request.sessionId);
    }
    existing.lastUsedAt = Date.now();
    return { sessionId: request.sessionId, replacedSessionId: '' };
  }

  async configureSession(rpc, sessionId, request) {
    await rpc.invoke('session:setModel', sessionId, request.model).catch(() => {});
    await rpc.invoke('session:setMode', sessionId, request.permissionMode).catch(() => {});
    await rpc.invoke('session:setConfigOption', sessionId, 'thought_level', request.effort).catch(() => {});
    const state = this.sessions.get(sessionId);
    if (state) {
      state.model = request.model;
      state.permissionMode = request.permissionMode;
      state.effort = request.effort;
      state.lastUsedAt = Date.now();
    }
  }

  async executePrompt(socket, request) {
    const lockKey = request.sessionId || `new:${request.requestId}`;
    return this.withLock(lockKey, async () => {
      const rpc = await this.ensureDaemon();
      const resolved = await this.resolveSession(rpc, request);
      const sessionId = resolved.sessionId;
      const active = {
        requestId: request.requestId,
        socket,
        sessionId,
        cancelled: false,
        completed: false,
        bridge: null
      };
      this.requests.set(request.requestId, active);
      await this.configureSession(rpc, sessionId, request);

      writeFrame(socket, {
        type: 'event',
        requestId: request.requestId,
        event: {
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          model: request.model,
          apiKeySource: 'www.workbuddy.ai',
          account_type: this.accountType,
          session_replaced: Boolean(resolved.replacedSessionId)
        }
      });

      const bridge = new AcpClaudeBridge(sessionId, (event) => {
        writeFrame(socket, { type: 'event', requestId: request.requestId, event });
      }, { heartbeatMs: this.options.heartbeatMs });
      active.bridge = bridge;
      const unsubscribe = rpc.onEvent((channel, payload) => bridge.onPayload(channel, payload));
      bridge.start();
      let modelStartTimer;
      let totalTimer;
      const failAfter = (timeoutMs, message, modelStartOnly = false) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (modelStartOnly && bridge.hasModelStarted()) {
            resolve(null);
            return;
          }
          active.cancelled = true;
          rpc.invoke('session:cancel', sessionId).catch(() => {});
          reject(new Error(message));
        }, timeoutMs);
        timer.unref?.();
        if (modelStartOnly) modelStartTimer = timer;
        else totalTimer = timer;
      });

      try {
        const promptPromise = rpc.invoke('session:sendMessage', sessionId, request.prompt, {
          'codebuddy.ai': { source: 'telegram-bot-workbuddy-broker' }
        });
        const promptResult = await Promise.race([
          promptPromise,
          failAfter(this.modelStartTimeoutMs, `WorkBuddy model start timeout after ${this.modelStartTimeoutMs}ms`, true),
          failAfter(this.promptTimeoutMs, `WorkBuddy prompt timeout after ${this.promptTimeoutMs}ms`)
        ]);
        if (active.cancelled) throw new Error('WorkBuddy prompt cancelled');
        await new Promise((resolve) => setTimeout(resolve, 200));
        let finalText = assistantTextFromPromptResult(promptResult) || bridge.finalText();
        if (!finalText) {
          const session = await rpc.invoke('session:get', sessionId).catch(() => null);
          finalText = latestAgentTextFromSession(session);
        }
        const stopReason = String(promptResult && promptResult.stopReason || 'end_turn');
        if (!finalText && stopReason === 'refusal') throw new Error('WorkBuddy prompt refused without output');
        if (finalText) {
          writeFrame(socket, {
            type: 'event',
            requestId: request.requestId,
            event: {
              type: 'assistant',
              session_id: sessionId,
              message: { role: 'assistant', content: [{ type: 'text', text: finalText }] }
            }
          });
        }
        writeFrame(socket, {
          type: 'event',
          requestId: request.requestId,
          event: {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            result: finalText,
            stop_reason: stopReason
          }
        });
        active.completed = true;
        const state = this.sessions.get(sessionId);
        if (state) state.lastUsedAt = Date.now();
        writeFrame(socket, { type: 'done', requestId: request.requestId, sessionId, exitCode: 0 });
      } catch (error) {
        const message = safeErrorMessage(error, 1800);
        writeFrame(socket, {
          type: 'event',
          requestId: request.requestId,
          event: {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            session_id: sessionId,
            error: message,
            result: ''
          }
        });
        writeFrame(socket, { type: 'done', requestId: request.requestId, sessionId, exitCode: 1 });
        if (/daemon exited|not writable|EPIPE|ECONNRESET/i.test(String(error && error.message || error))) {
          await this.resetDaemon(error);
        }
      } finally {
        if (modelStartTimer) clearTimeout(modelStartTimer);
        if (totalTimer) clearTimeout(totalTimer);
        bridge.stop();
        unsubscribe();
        this.requests.delete(request.requestId);
      }
    });
  }

  cancelRequest(requestId) {
    const active = this.requests.get(requestId);
    if (!active || active.completed) return false;
    active.cancelled = true;
    this.rpc?.invoke('session:cancel', active.sessionId).catch(() => {});
    return true;
  }

  handleConnection(socket) {
    socket.setNoDelay(true);
    let buffer = '';
    let currentRequestId = '';
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      if (currentRequestId) this.cancelRequest(currentRequestId);
    };
    socket.on('close', close);
    socket.on('error', close);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > this.maxLineBytes) {
        socket.destroy(new Error('Broker request exceeds line limit'));
        return;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let raw;
        try { raw = JSON.parse(line); } catch {
          writeFrame(socket, { type: 'error', error: 'Invalid JSON request' });
          socket.end();
          return;
        }
        if (raw.type === 'ping') {
          writeFrame(socket, {
            type: 'pong',
            ready: Boolean(this.rpc),
            uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
            sessions: this.sessions.size,
            activeRequests: this.requests.size
          });
          continue;
        }
        if (raw.type === 'cancel') {
          writeFrame(socket, { type: 'cancelled', requestId: raw.requestId, accepted: this.cancelRequest(String(raw.requestId || '')) });
          continue;
        }
        try {
          const request = validateRequest(raw);
          if (currentRequestId) throw new Error('One prompt per broker connection is allowed');
          currentRequestId = request.requestId;
          this.executePrompt(socket, request).catch((error) => {
            writeFrame(socket, { type: 'error', requestId: request.requestId, error: safeErrorMessage(error, 1200) });
            writeFrame(socket, { type: 'done', requestId: request.requestId, exitCode: 1 });
          });
        } catch (error) {
          writeFrame(socket, { type: 'error', requestId: raw.requestId, error: safeErrorMessage(error, 1200) });
          writeFrame(socket, { type: 'done', requestId: raw.requestId, exitCode: 1 });
        }
      }
    });
  }

  async sweepIdleSessions() {
    const rpc = this.rpc;
    if (!rpc) return;
    const cutoff = Date.now() - this.idleMs;
    const busy = new Set([...this.requests.values()].map((request) => request.sessionId));
    for (const [sessionId, state] of [...this.sessions.entries()]) {
      if (busy.has(sessionId) || state.lastUsedAt >= cutoff) continue;
      await rpc.invoke('session:destroy', sessionId).catch(() => {});
      this.sessions.delete(sessionId);
      this.log('session-evicted', { session: sessionHash(sessionId), reason: 'idle' });
    }
  }

  async start() {
    fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.runtimeDir, 0o700);
    if (fs.existsSync(this.socketPath)) fs.unlinkSync(this.socketPath);
    await this.ensureDaemon();
    this.server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
    fs.chmodSync(this.socketPath, 0o600);
    this.janitor = setInterval(() => this.sweepIdleSessions().catch(() => {}), Math.min(this.idleMs, 10 * 60 * 1000));
    this.janitor.unref?.();
    this.log('listening', { socket: this.socketPath });
  }

  async stop(signal = 'shutdown') {
    if (this.stopping) return;
    this.stopping = true;
    if (this.janitor) clearInterval(this.janitor);
    for (const request of this.requests.values()) {
      request.cancelled = true;
      this.rpc?.invoke('session:cancel', request.sessionId).catch(() => {});
    }
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
    if (this.rpc) {
      for (const sessionId of this.sessions.keys()) await this.rpc.invoke('session:destroy', sessionId).catch(() => {});
      await this.rpc.stop().catch(() => {});
    }
    this.sessions.clear();
    try { fs.unlinkSync(this.socketPath); } catch {}
    this.log('stopped', { signal });
  }
}

async function main() {
  const broker = new WorkBuddyBroker();
  const terminate = (signal) => broker.stop(signal).finally(() => process.exit(signal === 'SIGINT' ? 130 : 0));
  process.once('SIGTERM', () => { terminate('SIGTERM').catch(() => process.exit(1)); });
  process.once('SIGINT', () => { terminate('SIGINT').catch(() => process.exit(1)); });
  await broker.start();
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[workbuddy-broker] fatal ${safeErrorMessage(error, 3000)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { WorkBuddyBroker, keyHash, sessionHash, validateRequest, writeFrame };
