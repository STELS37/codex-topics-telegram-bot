'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'bot.js'), 'utf8');

const GPT_MODELS = [
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex'
];
const CLAUDE_MODELS = [
  'claude-opus-5',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
  'claude-fable-5'
];

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = nextMarker ? source.indexOf(nextMarker, start) : -1;
  return source.slice(start, end > start ? end : undefined);
}

test('forced FreeModel is exposed as one lowercase freemodel provider with all catalog models', () => {
  const providerOptionsSource = functionSource('buildAiProviderOptions', '\nfunction prettyModelName');
  assert.match(providerOptionsSource, /value:\s*AI_PROVIDER_FREEMODEL\b/);
  assert.match(source, /\[AI_PROVIDER_FREEMODEL\]:\s*'freemodel'/);

  const fixtureOptions = [
    ...GPT_MODELS.map((model) => ({ value: model, routeModel: model, label: model, family: 'gpt', engine: 'codex' })),
    ...CLAUDE_MODELS.map((model) => ({ value: model, routeModel: model, label: model, family: 'claude', engine: 'claude' }))
  ];
  const buildAiModelOptions = new Function(
    'AI_PROVIDER_AUTO',
    'AI_PROVIDER_PRIMARY',
    'MODEL_OPTIONS',
    'AI_PROVIDER_VMPROTECT',
    'FREEMODEL_CLAUDE_MODEL_PRESETS',
    'AI_PROVIDER_FREEMODEL_DIRECT',
    'FREEMODEL_DIRECT_MODEL_PRESETS',
    'AI_PROVIDER_CLAUDE_RELAY',
    'CLAUDE_RELAY_MODEL_PRESETS',
    'AI_PROVIDER_WELLFLOW',
    'WELLFLOW_MODEL_PRESETS',
    'AI_PROVIDER_FREEMODEL_CLAUDE',
    'AI_PROVIDER_FREEMODEL_FABLE',
    'AI_PROVIDER_FREEMODEL_MYTHOS',
    'FREEMODEL_FABLE_MODEL',
    'FMCLAUDE_MYTHOS_MODEL',
    'FREEMODEL_CLAUDE_CODE_MODEL',
    'buildFreeModelClaudeOptions',
    'getOmniRouteProviderCatalog',
    'selectedAiProvider',
    'AI_PROVIDER_FREEMODEL',
    'buildFreeModelModelOptions',
    'FREEMODEL_GPT_MODEL_PRESETS',
    `${functionSource('buildAiModelOptions', '\nfunction selectedAiProvider')}\nreturn buildAiModelOptions;`
  )(
    'auto',
    'primary',
    [],
    'vmprotect',
    [],
    'freemodel-claude-direct',
    ['claude-opus-5'],
    'relay',
    [],
    'wellflow',
    [],
    'freemodel-claude',
    'freemodel-fable',
    'freemodel-mythos',
    'claude-fable-5',
    'claude-mythos-1',
    'claude-opus-5',
    () => [],
    () => ({ modelsByProvider: {} }),
    () => 'auto',
    'freemodel',
    () => fixtureOptions,
    GPT_MODELS
  );

  const models = buildAiModelOptions({}, 'freemodel');
  assert.equal(models.length, 14);
  assert.deepEqual(new Set(models.map((model) => model.value)), new Set([...GPT_MODELS, ...CLAUDE_MODELS]));
  assert.ok(models.filter((model) => model.family === 'gpt').every((model) => model.engine === 'codex'));
  assert.ok(models.filter((model) => model.family === 'claude').every((model) => model.engine === 'claude'));
});

test('FreeModel catalog helpers merge, filter and preserve the two protocol families', () => {
  const helperPath = path.join(projectRoot, 'lib', 'freemodel-provider.js');
  assert.ok(fs.existsSync(helperPath), 'the shared FreeModel catalog contract must exist');
  const {
    buildFreeModelModelOptions,
    freeModelRoutePreferenceForOption,
    normalizeFreeModelModelIds,
    normalizeFreeModelRefreshMs,
    resolveFreeModelClaudeRouteModel
  } = require(helperPath);

  const options = buildFreeModelModelOptions(
    { data: [...GPT_MODELS, 'gpt-5.5', 'claude-opus-5', '', null].map((id) => ({ id })) },
    { data: [...CLAUDE_MODELS, 'claude-opus-5', 'gpt-5.5'].map((id) => ({ id })) }
  );
  assert.equal(options.length, 14);
  assert.deepEqual(normalizeFreeModelModelIds({ data: GPT_MODELS.map((id) => ({ id })) }, 'gpt'), GPT_MODELS);
  assert.equal(freeModelRoutePreferenceForOption(options.find((item) => item.value === 'gpt-5.5')), 'freemodel-gpt:gpt-5.5');
  assert.equal(freeModelRoutePreferenceForOption(options.find((item) => item.value === 'claude-sonnet-5')), 'freemodel-claude:claude-sonnet-5');
  assert.equal(normalizeFreeModelRefreshMs('not-a-number'), 6 * 60 * 60 * 1000);
  assert.equal(normalizeFreeModelRefreshMs(1), 60 * 1000);
  assert.equal(
    resolveFreeModelClaudeRouteModel('claude-opus-5', 'claude-opus-5', 'claude-opus-4-7', true),
    'claude-opus-5'
  );
  assert.equal(
    resolveFreeModelClaudeRouteModel('claude-opus-5', 'claude-opus-5', 'claude-opus-4-7', false),
    'claude-opus-4-7'
  );
});

test('forced FreeModel GPT routes preserve the exact selected model and stay inside FreeModel', () => {
  const buildGptProxyRoutes = new Function(
    'GPT_PROXY_POOL_ENABLED',
    'FREEMODEL_GPT_SKIP_MODELS',
    'freeModelSharedApiKeys',
    'loadGptProxyPool',
    'isKeyBlacklisted',
    'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'ENGINE_CODEX',
    'ROUTE_PRIMARY',
    'ROUTE_FREEMODEL_GPT_PREFIX',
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
    `${functionSource('buildGptProxyRoutes', '\nfunction buildCodexFallbackRoutes')}\nreturn buildGptProxyRoutes;`
  )(
    true,
    [],
    () => ['fe_oa_free_key', 'fe_oa_priority_key'],
    () => [],
    () => false,
    ['fe_oa_priority_key'],
    'codex',
    'primary',
    'freemodel-gpt:',
    'freemodel',
    'https://api.freemodel.dev',
    'gpt-5.6-sol',
    'freemodel-gpt',
    (value) => /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(value || '')),
    true,
    () => [],
    () => 'direct',
    (route) => [route],
    () => null
  );

  const routes = buildGptProxyRoutes(
    { model: 'gpt-5.6-sol' },
    { forced: true, model: 'gpt-5.5', preference: 'freemodel-gpt:gpt-5.5' }
  );
  assert.ok(routes.length > 0);
  assert.ok(routes.every((route) => route.engine === 'codex'));
  assert.ok(routes.every((route) => route.provider === 'freemodel'));
  assert.ok(routes.every((route) => route.model === 'gpt-5.5'));
  assert.ok(routes.every((route) => route.preference === 'freemodel-gpt:gpt-5.5'));
  assert.equal(routes[0].apiKey, 'fe_oa_free_key');

  const automaticRoutes = buildGptProxyRoutes({ model: 'gpt-5.4' });
  assert.ok(automaticRoutes.every((route) => route.model === 'gpt-5.6-sol'));
  assert.ok(automaticRoutes.every((route) => route.preference === 'primary'));
  assert.equal(automaticRoutes[0].apiKey, 'fe_oa_free_key');

  const buildWithAutomaticPoolDisabled = new Function(
    'GPT_PROXY_POOL_ENABLED',
    'FREEMODEL_GPT_SKIP_MODELS',
    'freeModelSharedApiKeys',
    'loadGptProxyPool',
    'isKeyBlacklisted',
    'FREEMODEL_CLAUDE_PRIORITY_API_KEYS',
    'ENGINE_CODEX',
    'ROUTE_PRIMARY',
    'ROUTE_FREEMODEL_GPT_PREFIX',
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
    `${functionSource('buildGptProxyRoutes', '\nfunction buildCodexFallbackRoutes')}\nreturn buildGptProxyRoutes;`
  )(
    false,
    [],
    () => ['fe_oa_free_key', 'fe_oa_priority_key'],
    () => [{ key: 'fe_oa_test_key', endpoint: 'http://proxy.invalid' }],
    () => false,
    ['fe_oa_priority_key'],
    'codex',
    'primary',
    'freemodel-gpt:',
    'freemodel',
    'https://api.freemodel.dev',
    'gpt-5.6-sol',
    'freemodel-gpt',
    (value) => /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(value || '')),
    true,
    () => [],
    () => 'direct',
    (route) => [route],
    () => null
  );
  assert.equal(buildWithAutomaticPoolDisabled({ model: 'gpt-5.4' }).length, 0);
  const forcedWithoutAutomaticPool = buildWithAutomaticPoolDisabled(
    { model: 'gpt-5.6-sol' },
    { forced: true, model: 'gpt-5.5', preference: 'freemodel-gpt:gpt-5.5' }
  );
  assert.ok(forcedWithoutAutomaticPool.length > 0);
  assert.ok(forcedWithoutAutomaticPool.every((route) => route.model === 'gpt-5.5'));
  assert.ok(forcedWithoutAutomaticPool.every((route) => route.proxyUrl === ''));
  assert.equal(forcedWithoutAutomaticPool[0].apiKey, 'fe_oa_free_key');
});

test('FreeModel model callbacks persist a family-specific forced route', () => {
  const persistCalls = [];
  const setAiModelFromCallback = new Function(
    'getEffectiveSettings',
    'selectedAiProvider',
    'buildAiModelOptions',
    'findAiModelCallbackSelection',
    'AI_PROVIDER_AUTO',
    'AI_PROVIDER_PRIMARY',
    'setTopicScopedSettings',
    'AI_PROVIDER_FREEMODEL_CLAUDE',
    'AI_PROVIDER_FREEMODEL_FABLE',
    'AI_PROVIDER_FREEMODEL_MYTHOS',
    'ROUTE_CLAUDE_PREFIX',
    'AI_PROVIDER_FREEMODEL_DIRECT',
    'ROUTE_FREEMODEL_CLAUDE_PREFIX',
    'AI_PROVIDER_VMPROTECT',
    'ROUTE_VMPROTECT_PREFIX',
    'AI_PROVIDER_CLAUDE_RELAY',
    'ROUTE_CLAUDE_RELAY_PREFIX',
    'AI_PROVIDER_WELLFLOW',
    'ROUTE_WELLFLOW_PREFIX',
    'AI_PROVIDER_FREEMODEL',
    'freeModelRoutePreferenceForOption',
    `${functionSource('setAiModelFromCallback', '\nfunction aiModelCallbackValue')}\nreturn setAiModelFromCallback;`
  )(
    () => ({ routePreference: 'freemodel-gpt:gpt-5.6-sol' }),
    () => 'freemodel',
    () => [
      { value: 'gpt-5.5', routeModel: 'gpt-5.5', family: 'gpt' },
      { value: 'claude-sonnet-5', routeModel: 'claude-sonnet-5', family: 'claude' }
    ],
    (_provider, models, value) => models.find((model) => model.value === value),
    'auto',
    'primary',
    (_userId, _topicKey, patch) => { persistCalls.push(patch); return patch; },
    'freemodel-claude',
    'freemodel-fable',
    'freemodel-mythos',
    'claude:',
    'freemodel-claude-direct',
    'freemodel-claude:',
    'vmprotect',
    'vmprotect:',
    'relay',
    'relay:',
    'wellflow',
    'wellflow:',
    'freemodel',
    (option) => `${option.family === 'claude' ? 'freemodel-claude' : 'freemodel-gpt'}:${option.value}`
  );

  setAiModelFromCallback('1', 'gpt-5.5', 'topic');
  setAiModelFromCallback('1', 'claude-sonnet-5', 'topic');
  assert.deepEqual(persistCalls, [
    { routePreference: 'freemodel-gpt:gpt-5.5' },
    { routePreference: 'freemodel-claude:claude-sonnet-5' }
  ]);
});
