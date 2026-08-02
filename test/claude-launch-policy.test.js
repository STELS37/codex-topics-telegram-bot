'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  claudeBinaryForRoute,
  routeRequiresClaudeOAuth,
  sanitizeClaudeChildAuthEnv
} = require('../lib/claude-launch-policy');

const oauthBin = '/usr/local/bin/claude-direct';
const apiKeyBin = '/usr/bin/claude';

test('only explicit login routes use the OAuth wrapper', () => {
  assert.equal(routeRequiresClaudeOAuth({ requiresClaudeLogin: true }), true);
  assert.equal(routeRequiresClaudeOAuth({ requiresClaudeLogin: false }), false);
  assert.equal(routeRequiresClaudeOAuth({ authMode: 'auth_token' }), false);
  assert.equal(routeRequiresClaudeOAuth({ customHeaderName: 'X-API-Key' }), false);
  assert.equal(routeRequiresClaudeOAuth(null), false);
});

test('API-key, auth-token and custom-header routes bypass the OAuth wrapper', () => {
  for (const route of [
    { apiKey: 'free' },
    { authMode: 'auth_token', apiKey: 'relay' },
    { customHeaderName: 'X-API-Key', apiKey: 'gateway' },
    { disableBareMode: true, apiKey: 'compatibility-route' }
  ]) {
    assert.equal(claudeBinaryForRoute(route, { oauthBin, apiKeyBin }), apiKeyBin);
  }
  assert.equal(
    claudeBinaryForRoute({ requiresClaudeLogin: true }, { oauthBin, apiKeyBin }),
    oauthBin
  );
});

test('non-OAuth routes cannot inherit a global Claude OAuth token', () => {
  const apiEnv = {
    CLAUDE_CODE_OAUTH_TOKEN: 'must-be-removed',
    ANTHROPIC_API_KEY: 'kept-by-route-auth-layer'
  };
  sanitizeClaudeChildAuthEnv(apiEnv, { apiKey: 'free' });
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in apiEnv, false);
  assert.equal(apiEnv.ANTHROPIC_API_KEY, 'kept-by-route-auth-layer');

  const oauthEnv = { CLAUDE_CODE_OAUTH_TOKEN: 'keep' };
  sanitizeClaudeChildAuthEnv(oauthEnv, { requiresClaudeLogin: true });
  assert.equal(oauthEnv.CLAUDE_CODE_OAUTH_TOKEN, 'keep');
});

test('cached launcher never performs a per-invocation fleet OAuth sync', () => {
  const script = fs.readFileSync(
    path.join(__dirname, '..', 'tools', 'claude-cached-auth.sh'),
    'utf8'
  );
  assert.doesNotMatch(script, /sync-omniroute-claude-code-oauth/);
  assert.match(script, /\.omniroute-runtime-env\.json/);
  assert.match(script, /exec "\$official"/);
});

test('bot routes main jobs, probes and the 1C bridge through route-aware binary selection', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(source, /const CLAUDE_CODE_API_KEY_BIN =/);
  assert.match(source, /function claudeCodeBinaryForRoute\(route\)/);
  assert.match(source, /buildAgentWrapperScript\(claudeCodeBinaryForRoute\(route\), args/);
  assert.match(source, /spawn\(claudeCodeBinaryForRoute\(route\), probeArgs/);
  assert.match(source, /spawn\(claudeCodeBinaryForRoute\(route\), args/);
  assert.match(source, /sanitizeClaudeChildAuthEnv\(childEnv, route\)/);
});
