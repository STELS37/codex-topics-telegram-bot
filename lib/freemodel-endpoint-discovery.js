'use strict';

const { endpointById, endpointEligibility, keyId } = require('./freemodel-endpoints');

const DISCOVERY_ENDPOINTS = Object.freeze([
  ['claude', 'api-cc'],
  ['claude', 'cc-t2'],
  ['gpt', 'vip-sg'],
  ['gpt', 'api-t2-sg']
]);

function discoveryNeed(store, apiKey, now = Date.now()) {
  const unknown = [];
  for (const [family, endpointId] of DISCOVERY_ENDPOINTS) {
    const endpoint = endpointById(family, endpointId);
    if (!endpoint) continue;
    if (endpointEligibility(store, apiKey, endpoint, { now }) === 'unknown') {
      unknown.push(`${family}:${endpointId}`);
    }
  }
  return unknown;
}

function selectDiscoveryKeyIds(store, apiKeys, state = {}, options = {}) {
  const now = Number(options.now || Date.now());
  const batchSize = Math.max(1, Math.floor(Number(options.batchSize || 8)));
  const excludedKeyIds = new Set((options.excludeKeyIds || []).map((id) => String(id || '')).filter(Boolean));
  const rows = [...new Set((apiKeys || []).map((key) => String(key || '')).filter(Boolean))]
    .map((apiKey) => {
      const id = keyId(apiKey);
      const unknown = discoveryNeed(store, apiKey, now);
      const previous = state && state.keys && state.keys[id] || {};
      return {
        id,
        unknown,
        lastAttemptAt: Number(previous.lastAttemptAt || 0)
      };
    })
    .filter((row) => row.id && row.unknown.length && !excludedKeyIds.has(row.id))
    .sort((a, b) => (
      b.unknown.length - a.unknown.length
      || a.lastAttemptAt - b.lastAttemptAt
      || a.id.localeCompare(b.id)
    ));
  return rows.slice(0, batchSize);
}

module.exports = { DISCOVERY_ENDPOINTS, discoveryNeed, selectDiscoveryKeyIds };
