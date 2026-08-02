'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const recheckSource = fs.readFileSync(path.join(__dirname, '..', 'tools', 'recheck-unique-proxies.js'), 'utf8');

const PRIMARY_KEY = 'fe_oa_primary-health-key-111111';
const FALLBACK_KEY = 'fe_oa_fallback-health-key-222222';

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = nextMarker ? source.indexOf(nextMarker, start) : -1;
  return source.slice(start, end > start ? end : undefined);
}

function buildHealthHarness() {
  const routeHealth = {};
  const recentOkCalls = [];
  const keyUsageCalls = [];
  const helpers = new Function(
    'crypto',
    'routeHealth',
    'keyBlacklist',
    'saveJson',
    'routeHealthFile',
    'isRouteCompatibilityCoolingDown',
    'clearAgentRouterCompatibilityHold',
    'markClaudeRouteRecentOk',
    'freeModelFailureScope',
    'noteFreeModelEndpointOutcome',
    'isClaudeAccessRestrictionError',
    'AI_PROVIDER_FREEMODEL_GPT',
    'AI_PROVIDER_FREEMODEL_CLAUDE',
    'AI_PROVIDER_FREEMODEL_DIRECT',
    'AI_PROVIDER_FREEMODEL_FABLE',
    'AI_PROVIDER_FREEMODEL_MYTHOS',
    'FREEMODEL_GPT_PROVIDER',
    'FREEMODEL_GPT_BASE_URL',
    'FREEMODEL_CLAUDE_CODE_BASE_URL',
    'FREEMODEL_CLAUDE_CODE_API_KEY',
    'FREEMODEL_CLAUDE_FALLBACK_API_KEYS',
    'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'freeModelSharedApiKeys',
    'FREEMODEL_CLAUDE_FALLBACK_BASE_URL',
    'ENGINE_CLAUDE',
    'noteKeyUsage',
    'isClaudeRuntimeSuccessSource',
    'isFreeModelGptLaneCoolingDown',
    `${functionSource('routeHealthKey', '\nfunction routeGlobalHealthKey')}
${functionSource('routeGlobalHealthKey', '\nfunction isFreeModelSharedApiKey')}
${functionSource('isFreeModelSharedApiKey', '\nfunction isFreeModelGptRoute')}
${functionSource('isFreeModelGptRoute', '\nfunction isFreeModelClaudeRoute')}
${functionSource('isFreeModelClaudeRoute', '\nfunction isFreeModelSharedRoute')}
${functionSource('isFreeModelSharedRoute', '\nfunction freeModelRouteFamily')}
${functionSource('freeModelRouteFamily', '\nfunction freeModelRouteEndpoint')}
${functionSource('freeModelRouteEndpoint', '\nfunction routeScopedHealthKey')}
${functionSource('routeScopedHealthKey', '\nfunction routeFailureHealthKey')}
${functionSource('routeFailureHealthKey', '\nfunction routeActiveHealthEntries')}
${functionSource('routeActiveHealthEntries', '\nfunction inferRouteAiProvider')}
${functionSource('claudeProviderAccessHoldStats', '\nfunction freeModelClaudeReadinessStats')}
${functionSource('routeHoldRequiresRuntimeSuccess', '\nfunction blacklistHoldRequiresRuntimeSuccess')}
${functionSource('migrateLegacyFreeModelHealth', '\nfunction markRouteFailure')}
${functionSource('markRouteSuccess', '\nfunction isRouteCoolingDown')}
${functionSource('isRouteCoolingDown', '\n// --- Long-term blacklist')}
${functionSource('claudeKeyPoolStats', '\n// One-line shortage forecast')}
return {
  routeGlobalHealthKey,
  routeScopedHealthKey,
  routeFailureHealthKey,
  routeActiveHealthEntries,
  routeHealthEntriesForFamilyKeyId,
  claudeProviderAccessHoldStats,
  migrateLegacyFreeModelHealth,
  markRouteSuccess,
  isRouteCoolingDown,
  claudeKeyPoolStats
};`
  )(
    crypto,
    routeHealth,
    {},
    () => {},
    '/tmp/not-written.json',
    () => false,
    () => {},
    (route, meta) => recentOkCalls.push({ route, meta }),
    (route, kind) => {
      const base = String(route && route.baseUrl || '');
      if (/api-cc|cc-t2|vip-sg|api-t2-sg/.test(base)) return 'endpoint';
      return ['invalid', 'dead'].includes(String(kind || '')) ? 'key-global' : 'endpoint';
    },
    () => false,
    (reason) => /403|official claude code client|forbidden/i.test(String(reason || '')),
    'freemodel-gpt',
    'freemodel-claude',
    'freemodel-claude-direct',
    'freemodel-fable',
    'freemodel-mythos',
    'freemodel',
    'https://api.freemodel.dev',
    'https://cc.freemodel.dev',
    PRIMARY_KEY,
    [FALLBACK_KEY],
    [FALLBACK_KEY],
    () => [PRIMARY_KEY, FALLBACK_KEY],
    'https://cc.freemodel.dev',
    'claude',
    // Долговременный журнал использования ключей: в стенде только фиксируем вызовы,
    // чтобы проверить, что markRouteSuccess/markRouteFailure действительно его дёргают.
    (route, outcome, meta) => keyUsageCalls.push({ route, outcome, meta }),
    (source) => ['runtime', 'finalize', 'turn', 'runtime_progress'].includes(String(source || '').trim()),
    // Мягкий GPT-lane cooldown живёт в своей карте и здесь не тестируется:
    // стенд проверяет изоляцию route-health, поэтому lane всегда «не остывает».
    () => false
  );
  return { routeHealth, recentOkCalls, keyUsageCalls, helpers };
}

test('legacy FreeModel transient holds migrate to Claude scope while global holds stay global', () => {
  const { routeHealth, helpers } = buildHealthHarness();
  const primaryId = PRIMARY_KEY.slice(-12);
  const fallbackId = FALLBACK_KEY.slice(-12);
  routeHealth[primaryId] = {
    kind: 'error',
    reason: 'HTTP 403 restricted to the official Claude Code client',
    at: 100,
    coolUntil: Date.now() + 60_000
  };
  routeHealth[fallbackId] = {
    kind: 'invalid',
    at: 200,
    coolUntil: Date.now() + 60_000
  };

  assert.equal(helpers.migrateLegacyFreeModelHealth(), 1);
  assert.equal(routeHealth[primaryId], undefined);
  const scopedId = helpers.routeScopedHealthKey({
    apiKey: PRIMARY_KEY,
    engine: 'claude',
    aiProvider: 'freemodel-claude',
    baseUrl: 'https://cc.freemodel.dev'
  });
  assert.equal(routeHealth[scopedId].kind, 'error');
  assert.equal(routeHealth[scopedId].keyId, primaryId);
  assert.equal(routeHealth[scopedId].scope, 'freemodel:claude');
  assert.equal(routeHealth[fallbackId].kind, 'invalid');
});

test('FreeModel shares global key health while isolating Claude and GPT route failures', () => {
  const { routeHealth, helpers } = buildHealthHarness();
  const apiKey = 'fe_oa_shared-health-key-000001';
  const claude = {
    apiKey,
    engine: 'claude',
    aiProvider: 'freemodel-claude',
    provider: 'claude-code',
    baseUrl: 'https://cc.freemodel.dev',
    model: 'claude-opus-5'
  };
  const fable = { ...claude, aiProvider: 'freemodel-fable', model: 'claude-fable-5' };
  const gpt = {
    apiKey,
    engine: 'codex',
    aiProvider: 'freemodel-gpt',
    provider: 'freemodel',
    baseUrl: 'https://api.freemodel.dev',
    model: 'gpt-5.6-sol'
  };
  const t1 = { ...claude, baseUrl: 'https://api-cc.freemodel.dev', healthKey: `t1:${apiKey.slice(-12)}` };

  const globalId = helpers.routeGlobalHealthKey(claude);
  const claudeId = helpers.routeScopedHealthKey(claude);
  const fableId = helpers.routeScopedHealthKey(fable);
  const gptId = helpers.routeScopedHealthKey(gpt);
  const t1Id = helpers.routeScopedHealthKey(t1);

  assert.equal(claudeId, fableId, 'Opus and Fable use the same Claude endpoint scope');
  assert.notEqual(claudeId, gptId, 'Claude and GPT protocol failures must be isolated');
  assert.notEqual(claudeId, t1Id, 'api-cc T1 remains separate from the ordinary Claude endpoint');
  assert.equal(helpers.routeFailureHealthKey(claude, 'error'), claudeId);
  assert.equal(helpers.routeFailureHealthKey(gpt, 'error'), gptId);
  assert.equal(helpers.routeFailureHealthKey(claude, 'invalid'), globalId);
  assert.equal(helpers.routeFailureHealthKey(gpt, 'dead'), globalId);
  assert.equal(helpers.routeFailureHealthKey(t1, 'rate_limit'), t1Id);

  routeHealth[claudeId] = { kind: 'error', coolUntil: Date.now() + 60_000 };
  assert.equal(helpers.isRouteCoolingDown(claude), true);
  assert.equal(helpers.isRouteCoolingDown(fable), true);
  assert.equal(helpers.isRouteCoolingDown(gpt), false);
  assert.equal(helpers.isRouteCoolingDown(t1), false);

  delete routeHealth[claudeId];
  routeHealth[gptId] = { kind: 'error', coolUntil: Date.now() + 60_000 };
  assert.equal(helpers.isRouteCoolingDown(gpt), true);
  assert.equal(helpers.isRouteCoolingDown(claude), false);

  routeHealth[globalId] = { kind: 'invalid', coolUntil: Date.now() + 60_000 };
  assert.equal(helpers.isRouteCoolingDown(claude), true);
  assert.equal(helpers.isRouteCoolingDown(fable), true);
  assert.equal(helpers.isRouteCoolingDown(gpt), true);
  assert.equal(helpers.isRouteCoolingDown(t1), true);
});

test('GPT success clears its route and global exhaustion but preserves Claude 403', () => {
  const { routeHealth, recentOkCalls, helpers } = buildHealthHarness();
  const apiKey = 'fe_oa_shared-health-key-000002';
  const claude = {
    apiKey,
    engine: 'claude',
    aiProvider: 'freemodel-claude',
    baseUrl: 'https://cc.freemodel.dev'
  };
  const gpt = {
    apiKey,
    engine: 'codex',
    aiProvider: 'freemodel-gpt',
    provider: 'freemodel',
    baseUrl: 'https://api.freemodel.dev'
  };
  const globalId = helpers.routeGlobalHealthKey(claude);
  const claudeId = helpers.routeScopedHealthKey(claude);
  const gptId = helpers.routeScopedHealthKey(gpt);

  routeHealth[claudeId] = {
    kind: 'error',
    reason: 'HTTP 403 restricted to the official Claude Code client',
    coolUntil: Date.now() + 60_000
  };
  routeHealth[gptId] = { kind: 'error', coolUntil: Date.now() + 60_000 };
  routeHealth[globalId] = { kind: 'rate_limit', coolUntil: Date.now() + 60_000 };

  helpers.markRouteSuccess(gpt, { source: 'runtime' });

  assert.ok(routeHealth[claudeId], 'GPT must not erase the Claude access hold');
  assert.equal(routeHealth[gptId], undefined, 'GPT runtime success clears its own scoped hold');
  assert.equal(routeHealth[globalId], undefined, 'runtime success proves the shared key is not globally exhausted');
  assert.equal(recentOkCalls.length, 0, 'GPT must not write Claude recent-OK state');

  routeHealth[globalId] = { kind: 'rate_limit', coolUntil: Date.now() + 60_000 };
  helpers.markRouteSuccess(claude, { source: 'prestart' });
  assert.equal(routeHealth[globalId], undefined, 'a successful probe resets a recoverable quota strike');
  assert.ok(routeHealth[claudeId], 'a tiny Claude probe must not erase a hard Claude 403');
  assert.equal(recentOkCalls.at(-1).meta.source, 'prestart:held');

  helpers.markRouteSuccess(claude, { source: 'runtime' });
  assert.equal(routeHealth[claudeId], undefined, 'a completed Claude turn may revive its own scope');
  assert.equal(recentOkCalls.at(-1).meta.source, 'runtime');
});

test('Claude diagnostics honor scoped holds and exclude GPT endpoint errors', () => {
  const { routeHealth, helpers } = buildHealthHarness();
  const primaryClaude = {
    apiKey: PRIMARY_KEY,
    engine: 'claude',
    aiProvider: 'freemodel-claude',
    baseUrl: 'https://cc.freemodel.dev'
  };
  const primaryGpt = {
    apiKey: PRIMARY_KEY,
    engine: 'codex',
    aiProvider: 'freemodel-gpt',
    provider: 'freemodel',
    baseUrl: 'https://api.freemodel.dev'
  };
  const fallbackClaude = {
    ...primaryClaude,
    apiKey: FALLBACK_KEY
  };
  routeHealth[helpers.routeScopedHealthKey(primaryClaude)] = {
    kind: 'error',
    reason: 'HTTP 403 restricted to the official Claude Code client',
    coolUntil: Date.now() + 60_000,
    scope: 'freemodel:claude'
  };
  routeHealth[helpers.routeScopedHealthKey(primaryGpt)] = {
    kind: 'error',
    reason: 'HTTP 403 forbidden',
    coolUntil: Date.now() + 60_000,
    scope: 'freemodel:gpt'
  };
  routeHealth[helpers.routeGlobalHealthKey(fallbackClaude)] = {
    kind: 'rate_limit',
    coolUntil: Date.now() + 120_000,
    scope: 'freemodel:global'
  };

  const accessStats = helpers.claudeProviderAccessHoldStats();
  assert.equal(accessStats.active, 1, 'GPT-scoped 403 must not count as a Claude access hold');
  assert.ok(accessStats.maxRemainingMs > 0);

  const poolStats = helpers.claudeKeyPoolStats();
  assert.equal(poolStats.total, 2);
  assert.equal(poolStats.live, 0);
  assert.equal(poolStats.cooldown, 1, 'Claude-scoped 403 must appear in the shortage forecast');
  assert.equal(poolStats.hold, 1, 'global rate-limit must appear in the shortage forecast');
});

test('Claude self-heal selection preserves an unrelated GPT scoped hold', () => {
  const { routeHealth, helpers } = buildHealthHarness();
  const apiKey = PRIMARY_KEY;
  const claude = {
    apiKey,
    engine: 'claude',
    aiProvider: 'freemodel-claude',
    baseUrl: 'https://cc.freemodel.dev'
  };
  const gpt = {
    apiKey,
    engine: 'codex',
    aiProvider: 'freemodel-gpt',
    provider: 'freemodel',
    baseUrl: 'https://api.freemodel.dev'
  };
  const globalId = helpers.routeGlobalHealthKey(claude);
  const claudeId = helpers.routeScopedHealthKey(claude);
  const gptId = helpers.routeScopedHealthKey(gpt);
  routeHealth[globalId] = {
    kind: 'rate_limit',
    keyId: globalId,
    scope: 'freemodel:global',
    coolUntil: Date.now() + 60_000
  };
  routeHealth[claudeId] = {
    kind: 'error',
    keyId: globalId,
    scope: 'freemodel:claude',
    coolUntil: Date.now() + 60_000
  };
  routeHealth[gptId] = {
    kind: 'error',
    keyId: globalId,
    scope: 'freemodel:gpt',
    coolUntil: Date.now() + 60_000
  };

  assert.deepEqual(
    helpers.routeHealthEntriesForFamilyKeyId(globalId, 'claude').map(({ id }) => id).sort(),
    [globalId, claudeId].sort()
  );
  assert.deepEqual(
    helpers.routeHealthEntriesForFamilyKeyId(globalId, 'gpt').map(({ id }) => id).sort(),
    [globalId, gptId].sort()
  );
});

test('GPT FreeModel routes participate in shared health writes and successful finalization', () => {
  const builder = functionSource('buildGptProxyRoutes', '\nfunction buildCodexFallbackRoutes');
  assert.match(builder, /aiProvider:\s*AI_PROVIDER_FREEMODEL_GPT/);
  assert.match(builder, /isKeyBlacklisted\(k\)/);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(scheduler, /isFreeModelSharedRoute\(routeRef\)/);
  assert.match(scheduler, /markRouteFailure\(routeRef, failKind, reason, \{ runtimeFailure: true \}\)/);
  assert.match(scheduler, /state\.engine === ENGINE_CLAUDE[\s\S]*?triggerClaudeFailureSweep/);

  const finalize = functionSource('finalizeCodexJob', '\nfunction scheduleFinalizeRetry');
  assert.match(finalize, /isFreeModelGptRoute\(successRoute\)/);
  assert.match(finalize, /markRouteSuccess\(successRoute/);
  assert.match(finalize, /state\.engine === ENGINE_CLAUDE[\s\S]*?noteClaudeKeySuccess/);

  assert.match(recheckSource, /function healthEntriesForKeyId\(/);
  assert.match(recheckSource, /String\(entry && entry\.keyId \|\| ''\) !== id/);
  assert.match(recheckSource, /healthEntriesForKeyId\(rh, i, family\)/);
  assert.match(recheckSource, /family:\s*'claude'/);
  assert.match(recheckSource, /healthEntries\.some\(\(\{ entry \}\) => routeHoldRequiresRuntimeSuccess\(entry\)\)/);
});

function syntheticFreeModelKeys(count = 226) {
  return Array.from({ length: count }, (_, index) => `fe_oa_shared-pool-${String(index + 1).padStart(6, '0')}`);
}

function buildDirectClaudeRoutesHarness({ keys, priorityKeys, blockedKeys = [] }) {
  const builder = functionSource('buildFreeModelDirectClaudeRoutes', '\nfunction buildFreeModelClaudeOption');
  return new Function(
    'FREEMODEL_CLAUDE_CODE_MODEL',
    'FREEMODEL_CLAUDE_FALLBACK_MODEL',
    'FREEMODEL_CLAUDE_CODE_API_KEY',
    'FREEMODEL_CLAUDE_CODE_BASE_URL',
    'FREEMODEL_CLAUDE_FALLBACK_API_KEYS',
    'FREEMODEL_CLAUDE_FALLBACK_BASE_URL',
    'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'freeModelSharedApiKeys',
    'FREEMODEL_NONFABLE_PRIORITY_LAST',
    'ROUTE_FREEMODEL_CLAUDE_PREFIX',
    'AI_PROVIDER_FREEMODEL_CLAUDE',
    'isKeyBlacklisted',
    'claudeKeyServesModel',
    'isLocalhostUrl',
    'buildFreeModelClaudeRoute',
    'isRouteCoolingDown',
    'isFableModel',
    'sortClaudeRoutesByReadiness',
    'resolveFreeModelClaudeRouteModel',
    'buildFreeModelEndpointVariants',
    `${builder}\nreturn buildFreeModelDirectClaudeRoutes;`
  )(
    'claude-opus-5',
    'claude-opus-5',
    keys[0],
    'https://cc.freemodel.dev',
    keys,
    'https://cc.freemodel.dev',
    priorityKeys,
    () => keys,
    true,
    'freemodel-claude:',
    'freemodel-claude',
    (key) => blockedKeys.includes(key),
    (model, key) => model !== 'claude-fable-5' || priorityKeys.includes(key),
    () => false,
    (index, model, overrides) => ({ index, model, ...overrides }),
    () => false,
    (model) => model === 'claude-fable-5',
    (routes) => routes,
    (selected, primary, fallback, exact) => exact ? selected : (selected === primary ? (fallback || selected) : selected),
    (route) => [route]
  );
}

function buildGptRoutesHarness({ keys, priorityKeys, poolRoutes, opusPoolRoutes = [], blockedKeys = [] }) {
  const builder = functionSource('buildGptProxyRoutes', '\nfunction buildCodexFallbackRoutes');
  return new Function(
    'GPT_PROXY_POOL_ENABLED',
    'FREEMODEL_GPT_SKIP_MODELS',
    'loadGptProxyPool',
    'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'freeModelSharedApiKeys',
    'isKeyBlacklisted',
    'ENGINE_CODEX',
    'ROUTE_PRIMARY',
    'FREEMODEL_GPT_PROVIDER',
    'FREEMODEL_GPT_BASE_URL',
    'FREEMODEL_GPT_MODEL',
    'AI_PROVIDER_FREEMODEL_GPT',
    'isLocalhostUrl',
    'OPUS_PROXY_POOL_ENABLED',
    'loadOpusProxyPool',
    'reachProxyTag',
    'buildFreeModelEndpointVariants',
    'buildWorkBuddyGptRoute',
    `${builder}\nreturn buildGptProxyRoutes;`
  )(
    true,
    [],
    () => poolRoutes,
    priorityKeys,
    () => keys,
    (key) => blockedKeys.includes(key),
    'codex',
    'primary',
    'freemodel',
    'https://api.freemodel.dev',
    'gpt-5.6-sol',
    'freemodel-gpt',
    (value) => /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(value || '')),
    true,
    () => opusPoolRoutes,
    (value) => value || 'direct',
    (route) => [route],
    () => null
  );
}

test('Opus and Fable each receive all 226 configured FreeModel keys', () => {
  const keys = syntheticFreeModelKeys();
  const priorityKeys = keys.slice(0, 16);
  const buildRoutes = buildDirectClaudeRoutesHarness({ keys, priorityKeys });

  const opusRoutes = buildRoutes('claude-opus-5');
  const fableRoutes = buildRoutes('claude-fable-5');

  assert.equal(new Set(opusRoutes.map((route) => route.apiKey)).size, 226);
  assert.equal(new Set(fableRoutes.map((route) => route.apiKey)).size, 226);
  assert.deepEqual(
    fableRoutes.slice(0, priorityKeys.length).map((route) => route.apiKey),
    priorityKeys,
    'Fable keeps priority keys first without dropping the rest of the shared pool'
  );

  const buildReadyRoutes = buildDirectClaudeRoutesHarness({ keys, priorityKeys, blockedKeys: [keys[20]] });
  const readyFableRoutes = buildReadyRoutes('claude-fable-5');
  assert.equal(new Set(readyFableRoutes.map((route) => route.apiKey)).size, 225);
  assert.equal(readyFableRoutes.some((route) => route.apiKey === keys[20]), false);
});

test('GPT receives all 226 configured FreeModel keys and preserves blacklist and sticky proxy routing', () => {
  const keys = syntheticFreeModelKeys();
  const priorityKeys = keys.slice(0, 16);
  const blocked = keys[20];
  const proxied = keys[21];
  const sharedOpusProxy = keys[22];
  const poolRoutes = [
    { key: blocked, endpoint: 'http://proxy.invalid:1001', node: 'blocked', ip: '192.0.2.1' },
    { key: proxied, endpoint: 'http://proxy.invalid:1002', node: 'healthy', ip: '192.0.2.2' }
  ];
  const opusPoolRoutes = [
    { key: sharedOpusProxy, endpoint: 'http://proxy.invalid:2001', node: 'shared', ip: '192.0.2.3' }
  ];
  const buildAllRoutes = buildGptRoutesHarness({ keys, priorityKeys, poolRoutes, opusPoolRoutes });
  const buildReadyRoutes = buildGptRoutesHarness({ keys, priorityKeys, poolRoutes, opusPoolRoutes, blockedKeys: [blocked] });

  const configuredRoutes = buildAllRoutes({ model: 'gpt-5.6-sol' });
  assert.equal(configuredRoutes.length, 226);
  assert.equal(new Set(configuredRoutes.map((route) => route.apiKey)).size, 226);
  assert.equal(configuredRoutes.find((route) => route.apiKey === proxied).proxyUrl, 'http://proxy.invalid:1002');
  assert.equal(configuredRoutes.find((route) => route.apiKey === sharedOpusProxy).proxyUrl, 'http://proxy.invalid:2001');

  const readyRoutes = buildReadyRoutes({ model: 'gpt-5.6-sol' });
  assert.equal(readyRoutes.length, 225);
  assert.equal(new Set(readyRoutes.map((route) => route.apiKey)).size, 225);
  assert.equal(readyRoutes.some((route) => route.apiKey === blocked), false);
});
