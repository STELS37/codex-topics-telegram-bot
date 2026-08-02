"use strict";

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, endMarker) {
  const start = botSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} start`);
  const end = botSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${name} end`);
  return botSource.slice(start, end);
}

function routeHarness(enabled, options = {}) {
  const code = [
    functionSource('workBuddyGptApiKey', '\nfunction workBuddyBrokerReady'),
    functionSource('workBuddyBrokerReady', '\nfunction workBuddyGptRouteReady'),
    functionSource('workBuddyGptRouteReady', '\nfunction buildWorkBuddyGptRoute'),
    functionSource('buildWorkBuddyGptRoute', '\n// Build one GPT route'),
    functionSource('buildGptProxyRoutes', '\n// Final exact-model reserve')
  ].join('\n');
  return new Function(
    'WORKBUDDY_GPT_API_KEY', 'loadGptProxyPool', 'WORKBUDDY_GPT_KEY_NODE', 'WORKBUDDY_GPT_KEY_ID',
    'freeModelSharedApiKeys', 'freeModelLeaseKeyId', 'WORKBUDDY_GPT_ENABLED', 'WORKBUDDY_GPT_MODEL',
    'WORKBUDDY_GPT_BIN', 'WORKBUDDY_BROKER_SOCKET', 'fs',
    'WORKBUDDY_GPT_MODELS_FILE', 'isKeyBlacklisted', 'ENGINE_CODEBUDDY',
    'WORKBUDDY_GPT_PROVIDER', 'WORKBUDDY_GPT_PROVIDER_NAME', 'WORKBUDDY_GPT_ENDPOINT',
    'AI_PROVIDER_FREEMODEL_GPT', 'WORKBUDDY_GPT_STALL_TIMEOUT_MS',
    'GPT_PROXY_POOL_ENABLED', 'FREEMODEL_GPT_SKIP_MODELS', 'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'ENGINE_CODEX', 'ROUTE_PRIMARY', 'ROUTE_FREEMODEL_GPT_PREFIX', 'FREEMODEL_GPT_PROVIDER',
    'FREEMODEL_GPT_BASE_URL', 'FREEMODEL_GPT_MODEL', 'isLocalhostUrl', 'OPUS_PROXY_POOL_ENABLED', 'loadOpusProxyPool',
    'reachProxyTag', 'buildFreeModelEndpointVariants', `${code}\nreturn buildGptProxyRoutes;`
  )(
    '',
    () => options.pool || [{ key: 'shared-key', endpoint: 'DIRECT', node: 'subs-jp' }],
    'subs-jp',
    String(options.keyId || ''),
    () => options.sharedKeys || ['shared-key', 'second-key'],
    (key) => require('node:crypto').createHash('sha256').update(String(key || '')).digest('hex').slice(-12),
    enabled,
    'gpt-5.6-sol',
    '/opt/workbuddy-desktop-agent/workbuddy-daemon-adapter.js',
    '/run/workbuddy-desktop-agent/broker.sock',
    { existsSync: () => true, statSync: () => ({ isSocket: () => options.brokerReady !== false }) },
    '/var/lib/codex-workbuddy/.codebuddy/models.json',
    () => false,
    'codebuddy',
    'workbuddy-freemodel',
    'FreeModel WorkBuddy',
    'https://work.freemodel.dev/v1/chat/completions',
    'freemodel-gpt',
    300000,
    true,
    [],
    [],
    'codex',
    'primary',
    'freemodel-gpt:',
    'freemodel',
    'https://api.freemodel.dev',
    'gpt-5.6-sol',
    () => false,
    false,
    () => [],
    (value) => value || 'direct',
    (route) => [route]
  );
}

test('disabled WorkBuddy preserves the legacy FreeModel GPT route set', () => {
  const routes = routeHarness(false)({ model: 'gpt-5.6-sol' });
  assert.deepEqual(routes.map((route) => route.engine), ['codex', 'codex']);
  assert.deepEqual(routes.map((route) => route.apiKey), ['shared-key', 'second-key']);
});

test('enabled WorkBuddy is the first FreeModel GPT route and standard routes remain fallback', () => {
  const routes = routeHarness(true)({ model: 'gpt-5.6-sol' });
  assert.deepEqual(routes.map((route) => route.engine), ['codebuddy', 'codex', 'codex']);
  assert.deepEqual(routes.map((route) => route.apiKey), ['shared-key', 'shared-key', 'second-key']);
  assert.equal(routes[0].provider, 'workbuddy-freemodel');
  assert.deepEqual(routes.map((route) => route.index), [0, 1, 2]);
});

test('WorkBuddy key id selects the verified key without storing it in configuration', () => {
  const crypto = require('node:crypto');
  const selectedId = crypto.createHash('sha256').update('second-key').digest('hex').slice(-12);
  const routes = routeHarness(true, { keyId: selectedId })({ model: 'gpt-5.6-sol' });
  assert.equal(routes[0].engine, 'codebuddy');
  assert.equal(routes[0].apiKey, 'second-key');
});

test('missing broker socket removes only WorkBuddy and preserves standard fallback', () => {
  const routes = routeHarness(true, { brokerReady: false })({ model: 'gpt-5.6-sol' });
  assert.deepEqual(routes.map((route) => route.engine), ['codex', 'codex']);
});

test('same API key on WorkBuddy and standard FreeModel is not treated as the same route', () => {
  const isSameRoute = new Function(
    'freeModelEndpointRouteIdentity',
    `${functionSource('isSameRoute', '\nfunction buildFreeModelClaudeChain')}\nreturn isSameRoute;`
  )((route) => route && route.freeModelEndpointId ? `${route.freeModelEndpointFamily || ''}:${route.freeModelEndpointId}` : '');
  assert.equal(isSameRoute({ engine: 'codebuddy', apiKey: 'same' }, { engine: 'codex', apiKey: 'same' }), false);
  assert.equal(isSameRoute({ engine: 'codebuddy', apiKey: 'same' }, { engine: 'codebuddy', apiKey: 'same' }), true);
});

test('CodeBuddy launch contract uses streaming JSON, stdin, exact custom model and native resume', () => {
  const buildCodeBuddyArgs = new Function(
    'WORKBUDDY_GPT_MODEL', 'claudeEffort', 'CODEX_WORKDIR',
    `${functionSource('buildCodeBuddyArgs', '\nfunction buildClaudeArgs')}\nreturn buildCodeBuddyArgs;`
  )('gpt-5.6-sol', () => 'high', '/workspace');
  const args = buildCodeBuddyArgs('session-123', { reasoning: 'high', fullAccess: true }, { model: 'gpt-5.6-sol' }, '/tmp/mcp.json');
  assert.ok(args.includes('--input-format') && args.includes('text'));
  assert.ok(args.includes('--output-format') && args.includes('stream-json'));
  assert.ok(args.includes('--include-partial-messages'));
  assert.ok(args.includes('custom-local:gpt-5.6-sol'));
  assert.deepEqual(args.slice(-2), ['--resume', 'session-123']);
});

test('WorkBuddy client gate is classified explicitly and isolated from Opus reach-through', () => {
  const classify = new Function(
    `${functionSource('isWorkBuddyClientRestrictionError', '\nfunction isModelAccessError')}\nreturn isWorkBuddyClientRestrictionError;`
  )();
  assert.equal(classify('403 unsupported_client'), true);
  assert.equal(classify('This API can only be used with the WorkBuddy client.'), true);
  assert.match(botSource, /OPUS_REACH_ENABLED\s*\n\s*&& state\.engine !== ENGINE_CODEBUDDY/);
  assert.match(botSource, /state\.engine === ENGINE_CODEBUDDY[\s\S]{0,900}WORKBUDDY_GPT_FIRST_PROGRESS_TIMEOUT_MS/);
  assert.match(botSource, /workBuddyShadowBasePrompt/);
});
