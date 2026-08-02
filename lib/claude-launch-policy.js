'use strict';

function routeRequiresClaudeOAuth(route) {
  return Boolean(route && route.requiresClaudeLogin === true);
}

function claudeBinaryForRoute(route, options = {}) {
  const oauthBin = String(options.oauthBin || '').trim();
  const apiKeyBin = String(options.apiKeyBin || '').trim();
  if (!oauthBin) throw new Error('Claude OAuth binary is not configured');
  if (!apiKeyBin) throw new Error('Claude API-key binary is not configured');
  return routeRequiresClaudeOAuth(route) ? oauthBin : apiKeyBin;
}

function sanitizeClaudeChildAuthEnv(childEnv, route) {
  if (!childEnv || typeof childEnv !== 'object') return childEnv;
  if (!routeRequiresClaudeOAuth(route)) {
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
  }
  return childEnv;
}

module.exports = {
  claudeBinaryForRoute,
  routeRequiresClaudeOAuth,
  sanitizeClaudeChildAuthEnv
};
