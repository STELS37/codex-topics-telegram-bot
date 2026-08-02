'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = source.indexOf(nextMarker, start);
  assert.ok(end > start, `${nextMarker} must follow ${name}`);
  return source.slice(start, end);
}

function buildHarness() {
  return new Function(
    'codexReasoningEffort',
    'getPrimaryCodexRoute',
    'CODEX_REASONING_EFFORT',
    'CODEX_APPROVAL_POLICY',
    'CODEX_AUTO_COMPACT_TOKEN_LIMIT',
    'CODEX_REQUEST_MAX_RETRIES',
    'CODEX_STREAM_MAX_RETRIES',
    'CODEX_WORKDIR',
    'shouldUseCodexFastMode',
    `${functionSource('freeModelSanitizerEnvHeaders', '\nfunction buildCodexArgs')}\n${functionSource('buildCodexArgs', '\nfunction shouldUseCodexFastMode')}\nreturn buildCodexArgs;`
  )(
    () => 'medium',
    () => { throw new Error('default route should not be used'); },
    'medium',
    'never',
    100000,
    0,
    0,
    '/',
    () => false
  );
}

test('custom Codex providers disable both request and stream retries', () => {
  const buildCodexArgs = buildHarness();
  const settings = { model: 'gpt-5.6-sol', reasoning: 'medium', fullAccess: true };
  const args = buildCodexArgs('', '/tmp/out', settings, {
    provider: 'freemodel',
    model: 'gpt-5.6-sol',
    baseUrl: 'http://127.0.0.1:19787/v1',
    wireApi: 'responses'
  });

  assert.ok(args.includes('model_providers.freemodel.request_max_retries=0'));
  assert.ok(args.includes('model_providers.freemodel.stream_max_retries=0'));
});

test('built-in OpenAI provider is not overridden', () => {
  const buildCodexArgs = buildHarness();
  const settings = { model: 'gpt-5.6', reasoning: 'medium', fullAccess: true };
  const args = buildCodexArgs('', '/tmp/out', settings, {
    provider: 'openai',
    model: 'gpt-5.6'
  });

  assert.equal(args.some((arg) => String(arg).startsWith('model_providers.openai.')), false);
});

