'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sourcePath = process.env.BOT_SOURCE_PATH
  ? path.resolve(process.env.BOT_SOURCE_PATH)
  : path.join(__dirname, '..', 'bot.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const estimatorStart = source.indexOf('function estimateCodexSessionTokens(');
const nextFunction = source.indexOf('function appendSessionResetNotice(', estimatorStart);

assert.ok(estimatorStart >= 0, 'Codex token estimator must exist');
assert.ok(nextFunction > estimatorStart, 'Codex preflight source block must be extractable');

const sessionSource = source.slice(estimatorStart, nextFunction);
const retireStart = source.indexOf('function retireOverflowedSession(');
const retireEnd = source.indexOf('function retireLargeCodexSessionAfterFreeModel5xx(', retireStart);

assert.ok(retireStart >= 0, 'runtime overflow reset must exist');
assert.ok(retireEnd > retireStart, 'runtime overflow reset source must be extractable');

const retireSource = source.slice(retireStart, retireEnd);

function tokenCount(inputTokens, modelContextWindow = 258400) {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model_context_window: modelContextWindow,
        last_token_usage: { input_tokens: inputTokens }
      }
    }
  });
}

function compacted() {
  return JSON.stringify({ type: 'compacted', payload: { replacement_history: [] } });
}

function loadSessionPolicy(raw, size = 39217167, options = {}) {
  const fakeFs = {
    readFileSync: () => raw,
    statSync: (target) => (options.statSync ? options.statSync(String(target || '')) : { size })
  };
  const sessions = { topic: 'session-id' };
  const sessionEngines = { topic: 'codex' };
  const factory = new Function(
    'fs',
    'ENGINE_CODEX',
    'ENGINE_CLAUDE',
    'resumeMaxSessionBytesForEngine',
    'findAgentSessionFile',
    'CLAUDE_RESUME_TOKEN_PREFLIGHT',
    'CODEX_RESUME_TOKEN_PREFLIGHT',
    'claudeResumeMaxTokensForRoute',
    'estimateClaudeSessionTokens',
    'CODEX_RESUME_TOKEN_SCAN_BYTES',
    'CODEX_RESUME_HARD_MAX_SESSION_BYTES',
    'CODEX_RESUME_WINDOW_FRACTION',
    'readTail',
    'claudeAutoCompactWindowForRoute',
    'sessions',
    'sessionEngines',
    'rememberPrevSession',
    'saveJson',
    'sessionsFile',
    'sessionEnginesFile',
    'safeErrorMessage',
    'path',
    'CLAUDE_CODE_PROJECTS_DIR',
    `${sessionSource}\nreturn { estimateCodexSessionTokens, prepareSessionForResume, claudeProjectDirectoryForWorkdir, claudeSessionMatchesWorkdir, sessions, sessionEngines };`
  );

  return factory(
    fakeFs,
    'codex',
    'claude',
    () => 30 * 1024 * 1024,
    () => Object.prototype.hasOwnProperty.call(options, 'sessionFile') ? options.sessionFile : '/virtual/session.jsonl',
    true,
    true,
    () => 170000,
    () => ({ ok: false, tokens: 0 }),
    16 * 1024 * 1024,
    0,
    0.92,
    () => raw,
    () => 150000,
    sessions,
    sessionEngines,
    () => {},
    () => {},
    '/virtual/sessions.json',
    '/virtual/session-engines.json',
    (error) => String(error && error.message || error),
    path,
    options.projectsDir || '/root/.claude/projects'
  );
}

test('large Codex rollout keeps resume when native compaction left a small live context', () => {
  const raw = [
    tokenCount(235000),
    compacted(),
    tokenCount(122977)
  ].join('\n');
  const policy = loadSessionPolicy(raw);

  assert.deepEqual(
    policy.estimateCodexSessionTokens('/virtual/session.jsonl', 39217167),
    { ok: true, tokens: 122977, window: 258400, turns: 1, compacted: false }
  );
  assert.deepEqual(
    policy.prepareSessionForResume('topic', 'session-id', 'codex'),
    { sessionId: 'session-id', reset: false, reason: '' }
  );
});

test('healthy Codex rollout is not retired when its append-only archive grows past 80 MiB', () => {
  const raw = [
    tokenCount(235000),
    compacted(),
    tokenCount(122977)
  ].join('\n');
  const policy = loadSessionPolicy(raw, 100 * 1024 * 1024);
  const result = policy.prepareSessionForResume('topic', 'session-id', 'codex');

  assert.deepEqual(result, { sessionId: 'session-id', reset: false, reason: '' });
});

test('a just-compacted Codex rollout remains resumable before the next token event', () => {
  const raw = [tokenCount(235000), compacted()].join('\n');
  const policy = loadSessionPolicy(raw, 100 * 1024 * 1024);

  assert.deepEqual(
    policy.estimateCodexSessionTokens('/virtual/session.jsonl', 100 * 1024 * 1024),
    { ok: true, tokens: 0, window: 258400, turns: 0, compacted: true }
  );
  assert.deepEqual(
    policy.prepareSessionForResume('topic', 'session-id', 'codex'),
    { sessionId: 'session-id', reset: false, reason: '' }
  );
});

test('Codex preflight still retires a genuinely near-full live context', () => {
  const policy = loadSessionPolicy(tokenCount(240000));
  const result = policy.prepareSessionForResume('topic', 'session-id', 'codex');

  assert.equal(result.reset, true);
  assert.equal(result.reason, 'context-window-tokens');
  assert.equal(result.tokens, 240000);
  assert.equal(result.maxTokens, Math.round(258400 * 0.92));
});

test('Codex preflight falls back to the byte guard for an unparseable large rollout', () => {
  const policy = loadSessionPolicy('{not-json}\n');
  const result = policy.prepareSessionForResume('topic', 'session-id', 'codex');

  assert.equal(result.reset, true);
  assert.equal(result.reason, 'session-too-large-bytes');
});


test('Claude preflight retires a session stored under another project namespace', () => {
  const policy = loadSessionPolicy('{}\n', 2048, {
    sessionFile: '/root/.claude/projects/-/session-id.jsonl',
    projectsDir: '/root/.claude/projects'
  });
  const result = policy.prepareSessionForResume(
    'topic',
    'session-id',
    'claude',
    null,
    '/opt/example_chat'
  );

  assert.equal(result.reset, true);
  assert.equal(result.reason, 'session-project-mismatch');
  assert.equal(result.sessionId, null);
  assert.equal(result.expectedProjectDir, '/root/.claude/projects/-opt-example-chat');
  assert.equal(policy.sessions.topic, undefined);
  assert.equal(policy.sessionEngines.topic, undefined);
});

test('Claude preflight retires a missing native session even without a project binding', () => {
  const policy = loadSessionPolicy('{}\n', 0, {
    sessionFile: '',
    projectsDir: '/root/.claude/projects'
  });
  const result = policy.prepareSessionForResume('topic', 'session-id', 'claude');

  assert.equal(result.reset, true);
  assert.equal(result.reason, 'session-file-missing');
  assert.equal(result.sessionId, null);
  assert.equal(result.expectedProjectDir, '');
  assert.equal(policy.sessions.topic, undefined);
});

test('Claude preflight keeps a session inside the authoritative project namespace', () => {
  const policy = loadSessionPolicy('{}\n', 2048, {
    sessionFile: '/root/.claude/projects/-opt-example-chat/session-id.jsonl',
    projectsDir: '/root/.claude/projects'
  });
  const result = policy.prepareSessionForResume(
    'topic',
    'session-id',
    'claude',
    null,
    '/opt/example_chat'
  );

  assert.deepEqual(result, { sessionId: 'session-id', reset: false, reason: '' });
});

// A bind mount or symlink lets one physical directory answer to two spellings, so the Claude
// project slug can differ while the conversation is perfectly valid. Observed 2026-08-02: the DE2
// migration flipped /opt between a symlink and a bind mount and five topics lost live
// sessions (up to 6.2MB of context) to 'session-project-mismatch'.
test('Claude preflight keeps a session whose project namespace is a bind-mount twin of the workdir', () => {
  const policy = loadSessionPolicy('{"type":"user","cwd":"/srv/projects/example_chat"}\n', 2048, {
    sessionFile: '/root/.claude/projects/-srv-projects-example-chat/session-id.jsonl',
    projectsDir: '/root/.claude/projects',
    statSync: (target) => (
      target === '/srv/projects/example_chat' || target === '/opt/example_chat'
        ? { dev: 65028, ino: 1431108, size: 2048 }
        : { size: 2048 }
    )
  });
  const result = policy.prepareSessionForResume(
    'topic',
    'session-id',
    'claude',
    null,
    '/opt/example_chat'
  );

  assert.equal(result.reset, false);
  assert.equal(result.sessionId, 'session-id');
  // The run must switch to the spelling the session was created with, otherwise the CLI looks in
  // the wrong project namespace and the resume fails at runtime.
  assert.equal(result.workdir, '/srv/projects/example_chat');
  assert.equal(policy.sessions.topic, 'session-id');
});

test('Claude preflight still retires a session from a genuinely different project', () => {
  const policy = loadSessionPolicy('{"type":"user","cwd":"/srv/projects/other_project"}\n', 2048, {
    sessionFile: '/root/.claude/projects/-srv-projects-other-project/session-id.jsonl',
    projectsDir: '/root/.claude/projects',
    statSync: (target) => (
      target === '/srv/projects/other_project'
        ? { dev: 65028, ino: 999999, size: 2048 }
        : { dev: 65028, ino: 1431108, size: 2048 }
    )
  });
  const result = policy.prepareSessionForResume(
    'topic',
    'session-id',
    'claude',
    null,
    '/opt/example_chat'
  );

  assert.equal(result.reset, true);
  assert.equal(result.reason, 'session-project-mismatch');
  assert.equal(result.sessionId, null);
});

test('launch realigns the run workdir onto the session spelling instead of dropping the session', () => {
  assert.match(source, /runWorkdir = resumePreflight\.workdir;/);
  assert.match(source, /let runWorkdir = attachTopicProjectBinding\(key, item\);/);
});

test('Claude missing-resume errors are structural session failures, not provider failures', () => {
  const start = source.indexOf('function isMissingResumeSessionError(');
  const end = source.indexOf('// A truncated/garbled tool call', start);
  assert.ok(start >= 0 && end > start);
  const classify = new Function(`${source.slice(start, end)}\nreturn { isMissingResumeSessionError, isIncompatibleSessionError };`)();

  const message = 'No conversation found with session ID: 3cf1e17e-0cf5-469c-a248-4c04ff4188f0';
  assert.equal(classify.isMissingResumeSessionError(message), true);
  assert.equal(classify.isIncompatibleSessionError(message), true);
  assert.equal(classify.isIncompatibleSessionError('Provider HTTP 503'), false);
});

test('launch preflight validates Claude resume against the bound run workdir', () => {
  assert.match(source, /prepareSessionForResume\(key, sessionId, engine, route, runWorkdir\)/);
});

test('runtime overflow retires a fresh observed session even before it is mapped', () => {
  const fakeFs = {
    existsSync: () => true,
    statSync: () => ({ size: 1024 })
  };
  const sessions = {};
  const sessionEngines = {};
  const prevSessions = {};
  const prevSessionEngines = {};
  const factory = new Function(
    'fs',
    'ENGINE_CLAUDE',
    'resumeMaxSessionBytesForEngine',
    'findAgentSessionFile',
    'buildOverflowSessionSummary',
    'rememberPrevSession',
    'sessions',
    'sessionEngines',
    'prevSessions',
    'prevSessionEngines',
    'saveJson',
    'sessionsFile',
    'sessionEnginesFile',
    'prevSessionsFile',
    'prevSessionEnginesFile',
    'mergeContextRecoveryLedger',
    'appendSessionResetNotice',
    `${retireSource}\nreturn retireOverflowedSession;`
  );
  const retire = factory(
    fakeFs,
    'claude',
    () => 30 * 1024 * 1024,
    () => '/virtual/fresh-session.jsonl',
    () => ({ text: 'compact summary', itemCount: 4 }),
    () => {},
    sessions,
    sessionEngines,
    prevSessions,
    prevSessionEngines,
    () => {},
    '/virtual/sessions.json',
    '/virtual/session-engines.json',
    '/virtual/prev-sessions.json',
    '/virtual/prev-session-engines.json',
    (_item, summary) => summary,
    (prompt) => `${prompt}\ncompact summary`
  );
  const state = {
    sessionId: null,
    observedSessionId: 'fresh-session-id',
    engine: 'codex'
  };
  const item = { prompt: 'original request' };
  const result = retire('topic', state, item);

  assert.equal(result.reset, true);
  assert.equal(result.resetContext.retiredSessionId, 'fresh-session-id');
  assert.match(item.prompt, /original request[\s\S]*compact summary/);
  assert.equal(state.observedSessionId, null);
});

test('every Codex launch requests proactive native compaction with headroom', () => {
  assert.match(
    source,
    /CODEX_AUTO_COMPACT_TOKEN_LIMIT\s*=\s*parsePositiveInteger\(env\.CODEX_AUTO_COMPACT_TOKEN_LIMIT,\s*200000\)/
  );
  assert.match(
    source,
    /model_auto_compact_token_limit=\$\{CODEX_AUTO_COMPACT_TOKEN_LIMIT\}/
  );
});

test('a near-compaction FreeModel GPT 5xx resets the native session once before key exhaustion', () => {
  const helperStart = source.indexOf('function retireLargeCodexSessionAfterFreeModel5xx(');
  const helperEnd = source.indexOf('function retireClaudeSessionAfterProxyStalls(', helperStart);
  assert.ok(helperStart >= 0);
  assert.ok(helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let retireCalls = 0;
  const factory = new Function(
    'ENGINE_CODEX',
    'CODEX_FREEMODEL_5XX_SESSION_RESET_MIN_TOKENS',
    'AI_PROVIDER_FREEMODEL_GPT',
    'FREEMODEL_GPT_BASE_URL',
    'isFreeModelGptRoute',
    'findAgentSessionFile',
    'fs',
    'estimateCodexSessionTokens',
    'retireOverflowedSession',
    'safeErrorMessage',
    `${helperSource}
return retireLargeCodexSessionAfterFreeModel5xx;`
  );
  const retire = factory(
    'codex',
    180000,
    'freemodel_gpt',
    'http://127.0.0.1:19787',
    (route) => route.provider === 'freemodel' && Boolean(route.apiKey),
    () => '/virtual/large.jsonl',
    { existsSync: () => true, statSync: () => ({ size: 26 * 1024 * 1024 }) },
    () => ({ ok: true, compacted: false, tokens: 194123, window: 258400 }),
    (_key, state, item) => {
      retireCalls += 1;
      state.sessionId = null;
      item.prompt = 'compact handoff';
      return { reset: true, summaryItems: 12 };
    },
    (error) => String(error && error.message || error)
  );
  const item = { prompt: 'original' };
  const state = {
    engine: 'codex',
    sessionId: 'session-id',
    routeApiKey: 'fe_oa_test',
    codexRouteProvider: 'freemodel',
    codexRouteAiProvider: 'freemodel_gpt',
    codexUsefulProgress: false
  };
  const first = retire('topic', state, item);
  assert.equal(first.reset, true);
  assert.equal(first.tokens, 194123);
  assert.equal(retireCalls, 1);
  assert.equal(item.freeModelLargeSession5xxRetryDone, true);
  assert.equal(state.sessionId, null);

  state.sessionId = 'session-id-2';
  const second = retire('topic', state, item);
  assert.equal(second.reset, false, 'the structural retry is one-shot');
  assert.equal(retireCalls, 1);
});

test('FreeModel large-context recovery runs before the ordinary route rotator', () => {
  assert.match(
    source,
    /CODEX_FREEMODEL_5XX_SESSION_RESET_MIN_TOKENS[\s\S]*CODEX_AUTO_COMPACT_TOKEN_LIMIT \* 0\.9/
  );
  const finalizeStart = source.indexOf('async function finalizeCodexJob(');
  const endpointClassify = source.indexOf('const endpointFailureKind = classifyFreeModelEndpointError', finalizeStart);
  const classify = source.indexOf("let kind = 'error'", endpointClassify);
  const recovery = source.indexOf('retireLargeCodexSessionAfterFreeModel5xx(key, state, item)', classify);
  const retry = source.indexOf('await retryModelRateLimitedTurn(key, state)', recovery);
  const rotator = source.indexOf('await scheduleModelRateLimitRetry(key, state, reason, kind)', recovery);
  assert.ok(endpointClassify > finalizeStart);
  assert.ok(classify > endpointClassify);
  assert.ok(recovery > classify);
  assert.ok(retry > recovery);
  assert.ok(rotator > retry);
});

