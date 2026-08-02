'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = nextMarker ? source.indexOf(nextMarker, start) : -1;
  return source.slice(start, end > start ? end : undefined);
}

test('EuroModels is a separate dynamic provider in the settings menu', () => {
  assert.match(source, /const AI_PROVIDER_EUROMODELS = 'euromodels'/);
  assert.match(source, /const ROUTE_EUROMODELS_PREFIX = 'euromodels:'/);
  assert.match(
    functionSource('buildAiProviderOptions', '\nfunction prettyModelName'),
    /value:\s*AI_PROVIDER_EUROMODELS/
  );
  assert.match(
    functionSource('buildAiModelOptions', '\nfunction selectedAiProvider'),
    /EUROMODELS_MODEL_PRESETS\.map/
  );
  assert.match(source, /refreshEuroModelsModels\('startup'/);
  assert.match(source, /refreshEuroModelsModels\('periodic'/);
  assert.match(source, /refreshEuroModelsModels\('menu'/);
});

test('an explicit EuroModels selection builds one strict route or an unavailable sentinel', () => {
  const builder = functionSource('buildCodexRoutesForPreference', '\nfunction normalizedRoutePreference');
  assert.match(builder, /routePreferenceEuroModelsModel\(preference\)/);
  assert.match(builder, /EUROMODELS_MODEL_PRESETS\.includes\(euroModelsModel\)/);
  assert.match(builder, /buildEuroModelsRoute\(euroModelsModel/);
  assert.match(builder, /buildUnavailableSelectedRoute/);
  assert.match(source, /wireApi:\s*'responses'/);
  assert.match(source, /baseUrl:\s*EUROMODELS_PROXY_BASE_URL/);
});

test('long EuroModels ids still produce Telegram callback data below 64 bytes', () => {
  const stableShortId = new Function(
    'crypto',
    `${functionSource('stableShortId', '\nfunction topicNameForKey')}\nreturn stableShortId;`
  )(crypto);
  const id = 'accounts/euromodels/models/' + 'very-long-model-name-'.repeat(8);
  const callback = `ai_model:${stableShortId(id)}`;
  assert.ok(Buffer.byteLength(callback, 'utf8') < 64);
  assert.match(functionSource('aiModelCallbackValue', '\nfunction findAiModelCallbackSelection'), /stableShortId\(value\)/);
});

test('EuroModels remains isolated from FreeModel Claude and Fable automatic chains', () => {
  const automaticClaude = functionSource('buildFreeModelClaudeChain', '\nfunction reachProxyTag');
  assert.doesNotMatch(automaticClaude, /EuroModels|euromodels|EUROMODELS/);
  assert.match(
    functionSource('buildCodexRoutesForPreference', '\nfunction normalizedRoutePreference'),
    /return \[\{\s*\.\.\.buildEuroModelsRoute/
  );
});
