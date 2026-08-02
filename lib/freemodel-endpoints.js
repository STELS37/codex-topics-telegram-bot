'use strict';

const crypto = require('node:crypto');

const STORE_VERSION = 1;
const LATENCY_SAMPLE_LIMIT = 24;
const CAPABILITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INCOMPATIBLE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ENDPOINT_BREAKER_WINDOW_MS = 60 * 1000;
const ENDPOINT_BREAKER_HOLD_MS = 60 * 1000;
const ENDPOINT_BREAKER_DISTINCT_KEYS = 3;

const ENDPOINTS = Object.freeze({
  claude: Object.freeze([
    Object.freeze({ id: 'cc', family: 'claude', tier: 0, url: 'https://cc.freemodel.dev', defaultLatencyMs: 9000 }),
    Object.freeze({ id: 'api-cc', family: 'claude', tier: 1, url: 'https://api-cc.freemodel.dev', defaultLatencyMs: 7000 }),
    Object.freeze({ id: 'cc-t2', family: 'claude', tier: 2, url: 'https://cc-t2.freemodel.dev', defaultLatencyMs: 6500 })
  ]),
  gpt: Object.freeze([
    Object.freeze({ id: 'api', family: 'gpt', tier: 0, url: 'https://api.freemodel.dev', defaultLatencyMs: 9000 }),
    Object.freeze({ id: 'vip-sg', family: 'gpt', tier: 1, url: 'https://vip-sg.freemodel.dev', defaultLatencyMs: 7500 }),
    Object.freeze({ id: 'api-t2-sg', family: 'gpt', tier: 2, url: 'https://api-t2-sg.freemodel.dev', defaultLatencyMs: 6500 }),
    Object.freeze({ id: 'work', family: 'gpt', tier: 0, url: 'https://work.freemodel.dev', defaultLatencyMs: 3000, clientGated: true, productionEligible: false })
  ])
});

const ENDPOINT_BY_KEY = new Map();
const ENDPOINT_BY_HOST = new Map();
for (const list of Object.values(ENDPOINTS)) {
  for (const endpoint of list) {
    ENDPOINT_BY_KEY.set(`${endpoint.family}:${endpoint.id}`, endpoint);
    ENDPOINT_BY_HOST.set(new URL(endpoint.url).hostname.toLowerCase(), endpoint);
  }
}

function keyId(apiKey) {
  const raw = String(apiKey || '');
  if (!raw) return '';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(-12);
}

function endpointKey(family, endpointId) {
  return `${String(family || '').trim().toLowerCase()}:${String(endpointId || '').trim().toLowerCase()}`;
}

function endpointById(family, endpointId) {
  return ENDPOINT_BY_KEY.get(endpointKey(family, endpointId)) || null;
}

function endpointFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ENDPOINT_BY_HOST.get(url.hostname.toLowerCase()) || null;
  } catch (_) {
    return null;
  }
}

function routeEndpoint(route) {
  if (!route) return null;
  const family = String(route.freeModelEndpointFamily || '').trim().toLowerCase();
  const id = String(route.freeModelEndpointId || '').trim().toLowerCase();
  return endpointById(family, id) || endpointFromUrl(route.freeModelUpstreamUrl || route.baseUrl || '');
}

function emptyStore() {
  return { version: STORE_VERSION, updatedAt: 0, keys: {}, endpoints: {} };
}

function normalizeStore(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    version: STORE_VERSION,
    updatedAt: Number(source.updatedAt || 0),
    keys: source.keys && typeof source.keys === 'object' ? source.keys : {},
    endpoints: source.endpoints && typeof source.endpoints === 'object' ? source.endpoints : {}
  };
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function normalizeKind(kind) {
  const value = String(kind || 'error').trim().toLowerCase();
  if (['ok', 'tier1_required', 'tier2_required', 'client_gate', 'endpoint_access', 'model_unavailable', 'route_incompatible', 'server_error', 'timeout', 'network_error', 'proxy_error', 'invalid', 'dead', 'rate_limit', 'aborted'].includes(value)) return value;
  return 'error';
}

function isEndpointIncompatibility(kind) {
  return ['tier1_required', 'tier2_required', 'client_gate', 'endpoint_access', 'route_incompatible'].includes(normalizeKind(kind));
}

function isEndpointAvailabilityFailure(kind) {
  return ['server_error', 'timeout', 'network_error'].includes(normalizeKind(kind));
}

function capabilityState(record, now = Date.now()) {
  if (!record || typeof record !== 'object') return 'unknown';
  if (record.state === 'eligible') {
    const at = Number(record.lastOkAt || 0);
    return at && now - at <= CAPABILITY_TTL_MS ? 'eligible' : 'unknown';
  }
  if (record.state === 'ineligible') {
    const at = Number(record.lastIncompatibleAt || record.lastFailureAt || 0);
    return at && now - at <= INCOMPATIBLE_TTL_MS ? 'ineligible' : 'unknown';
  }
  return 'unknown';
}

function keyEndpointRecord(store, apiKey, endpoint, create = false) {
  const normalized = normalizeStore(store);
  const id = keyId(apiKey);
  if (!id || !endpoint) return null;
  if (!normalized.keys[id]) {
    if (!create) return null;
    normalized.keys[id] = { endpoints: {} };
  }
  const keyRecord = normalized.keys[id];
  if (!keyRecord.endpoints || typeof keyRecord.endpoints !== 'object') keyRecord.endpoints = {};
  const eKey = endpointKey(endpoint.family, endpoint.id);
  if (!keyRecord.endpoints[eKey] && create) keyRecord.endpoints[eKey] = {};
  return keyRecord.endpoints[eKey] || null;
}

function endpointGlobalRecord(store, endpoint, create = false) {
  const normalized = normalizeStore(store);
  if (!endpoint) return null;
  const eKey = endpointKey(endpoint.family, endpoint.id);
  if (!normalized.endpoints[eKey] && create) normalized.endpoints[eKey] = { events: [] };
  return normalized.endpoints[eKey] || null;
}

function endpointPaused(store, endpoint, now = Date.now()) {
  const record = endpointGlobalRecord(store, endpoint, false);
  return Boolean(record && Number(record.pausedUntil || 0) > now);
}

function recordEndpointEvent(store, endpoint, apiKey, kind, now) {
  if (!isEndpointAvailabilityFailure(kind)) return;
  const global = endpointGlobalRecord(store, endpoint, true);
  const cutoff = now - ENDPOINT_BREAKER_WINDOW_MS;
  const events = Array.isArray(global.events) ? global.events : [];
  const next = events.filter((event) => event && Number(event.at || 0) >= cutoff);
  next.push({ at: now, keyId: keyId(apiKey), kind });
  global.events = next.slice(-64);
  const distinct = new Set(next.map((event) => event.keyId).filter(Boolean));
  if (distinct.size >= ENDPOINT_BREAKER_DISTINCT_KEYS) {
    global.pausedUntil = Math.max(Number(global.pausedUntil || 0), now + ENDPOINT_BREAKER_HOLD_MS);
    global.pauseKind = kind;
    global.distinctFailures = distinct.size;
  }
}

function clearEndpointBreakerOnSuccess(store, endpoint, now) {
  const global = endpointGlobalRecord(store, endpoint, true);
  global.lastOkAt = now;
  global.pausedUntil = 0;
  global.pauseKind = '';
  global.distinctFailures = 0;
  global.events = [];
}

function recordOutcome(storeValue, payload = {}) {
  const store = normalizeStore(storeValue);
  const endpoint = endpointById(payload.family, payload.endpointId) || endpointFromUrl(payload.url || '');
  const apiKey = String(payload.apiKey || '');
  if (!endpoint || !apiKey) return store;
  const now = Number(payload.at || Date.now());
  const kind = payload.ok ? 'ok' : normalizeKind(payload.kind);
  const record = keyEndpointRecord(store, apiKey, endpoint, true);
  record.tier = endpoint.tier;
  record.lastKind = kind;
  record.lastStatus = Number(payload.status || 0);
  record.lastObservedAt = now;
  if (kind === 'ok') {
    record.state = 'eligible';
    record.lastOkAt = now;
    record.okCount = Number(record.okCount || 0) + 1;
    const duration = Math.round(Number(payload.durationMs || 0));
    if (duration > 0) {
      const samples = Array.isArray(record.latencySamplesMs) ? record.latencySamplesMs : [];
      samples.push(duration);
      record.latencySamplesMs = samples.slice(-LATENCY_SAMPLE_LIMIT);
      const sorted = record.latencySamplesMs.slice().sort((a, b) => a - b);
      record.p50Ms = percentile(sorted, 0.50);
      record.p95Ms = percentile(sorted, 0.95);
      record.ewmaMs = record.ewmaMs ? Math.round(Number(record.ewmaMs) * 0.7 + duration * 0.3) : duration;
    }
    clearEndpointBreakerOnSuccess(store, endpoint, now);
  } else {
    record.lastFailureAt = now;
    if (kind !== 'proxy_error') record.failureCount = Number(record.failureCount || 0) + 1;
    if (isEndpointIncompatibility(kind) || endpoint.clientGated) {
      record.state = 'ineligible';
      record.lastIncompatibleAt = now;
    }
    recordEndpointEvent(store, endpoint, apiKey, kind, now);
  }
  store.updatedAt = now;
  return store;
}

function endpointEligibility(store, apiKey, endpoint, options = {}) {
  if (!endpoint || endpoint.productionEligible === false || endpoint.clientGated) return 'ineligible';
  if (endpoint.tier === 0) return 'eligible';
  const state = capabilityState(keyEndpointRecord(store, apiKey, endpoint, false), Number(options.now || Date.now()));
  if (state !== 'unknown') return state;
  if (endpoint.tier === 1 && options.assumeTier1) return 'bootstrap';
  return 'unknown';
}

function endpointLatency(store, apiKey, endpoint) {
  const record = keyEndpointRecord(store, apiKey, endpoint, false);
  const value = Number(record && (record.ewmaMs || record.p50Ms) || 0);
  return value > 0 ? value : Number(endpoint && endpoint.defaultLatencyMs || 10000);
}

function endpointScore(store, apiKey, endpoint, options = {}) {
  const eligibility = endpointEligibility(store, apiKey, endpoint, options);
  if (eligibility === 'ineligible' || eligibility === 'unknown') return Number.POSITIVE_INFINITY;
  if (endpointPaused(store, endpoint, Number(options.now || Date.now()))) return Number.POSITIVE_INFINITY;
  const record = keyEndpointRecord(store, apiKey, endpoint, false) || {};
  let score = endpointLatency(store, apiKey, endpoint);
  const failures = Number(record.failureCount || 0);
  const successes = Number(record.okCount || 0);
  if (failures > successes) score += Math.min(15000, (failures - successes) * 1500);
  if (eligibility === 'bootstrap') score += Math.max(0, Number(options.bootstrapPenaltyMs ?? 1000));
  return score;
}

function rankEndpoints(store, apiKey, family, options = {}) {
  const list = (ENDPOINTS[String(family || '').toLowerCase()] || [])
    .filter((endpoint) => endpoint.productionEligible !== false && !endpoint.clientGated)
    .map((endpoint) => ({
      endpoint,
      eligibility: endpointEligibility(store, apiKey, endpoint, options),
      score: endpointScore(store, apiKey, endpoint, options)
    }))
    .filter((row) => Number.isFinite(row.score))
    .sort((a, b) => a.score - b.score || a.endpoint.tier - b.endpoint.tier);
  return list;
}

function failureScope(route, kind) {
  const endpoint = routeEndpoint(route);
  const normalized = normalizeKind(kind);
  if (!endpoint) return ['invalid', 'dead', 'rate_limit'].includes(normalized) ? 'key-global' : 'route';
  if (endpoint.tier > 0 || endpoint.clientGated) return 'endpoint';
  if (normalized === 'rate_limit') return 'endpoint';
  return ['invalid', 'dead'].includes(normalized) ? 'key-global' : 'endpoint';
}

function endpointRouteIdentity(route) {
  const endpoint = routeEndpoint(route);
  if (!endpoint) return '';
  return endpointKey(endpoint.family, endpoint.id);
}

function reconcileSuccessfulCredentialHealth(keyBlacklistValue, routeHealthValue, successfulApiKeys) {
  const keyBlacklist = keyBlacklistValue && typeof keyBlacklistValue === 'object' ? keyBlacklistValue : {};
  const routeHealth = routeHealthValue && typeof routeHealthValue === 'object' ? routeHealthValue : {};
  const tails = new Set((successfulApiKeys || []).map((apiKey) => String(apiKey || '').slice(-12)).filter(Boolean));
  let blacklistRemoved = 0;
  let globalHealthRemoved = 0;
  for (const tail of tails) {
    if (keyBlacklist[tail]) {
      delete keyBlacklist[tail];
      blacklistRemoved += 1;
    }
  }
  for (const [entryId, entry] of Object.entries(routeHealth)) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = String(entry.kind || '').toLowerCase();
    if (!['invalid', 'dead', 'rate_limit'].includes(kind)) continue;
    const entryTail = String(entry.keyId || '');
    const global = tails.has(entryId) || (tails.has(entryTail) && String(entry.scope || '').toLowerCase() === 'freemodel:global');
    if (!global) continue;
    delete routeHealth[entryId];
    globalHealthRemoved += 1;
  }
  return { keyBlacklist, routeHealth, blacklistRemoved, globalHealthRemoved };
}

function mergeAuditReport(storeValue, report, options = {}) {
  let store = normalizeStore(storeValue);
  const selected = new Map((report && report.selectedKeys || []).map((row) => [row.id, row]));
  const keyResolver = typeof options.resolveKey === 'function' ? options.resolveKey : () => '';
  for (const row of report && report.rows || []) {
    const apiKey = keyResolver(String(row.keyId || ''), selected.get(row.keyId) || null);
    if (!apiKey) continue;
    store = recordOutcome(store, {
      apiKey,
      family: row.family === 'anthropic' ? 'claude' : (row.family === 'openai' ? 'gpt' : row.family),
      endpointId: row.endpoint,
      ok: Boolean(row.ok),
      kind: row.kind,
      status: row.status,
      durationMs: row.totalMs,
      at: Date.parse(report.createdAt || '') || Date.now()
    });
  }
  return store;
}

module.exports = {
  STORE_VERSION,
  ENDPOINTS,
  emptyStore,
  normalizeStore,
  keyId,
  endpointKey,
  endpointById,
  endpointFromUrl,
  routeEndpoint,
  endpointRouteIdentity,
  capabilityState,
  endpointEligibility,
  endpointLatency,
  endpointScore,
  endpointPaused,
  rankEndpoints,
  recordOutcome,
  failureScope,
  reconcileSuccessfulCredentialHealth,
  mergeAuditReport,
  isEndpointIncompatibility,
  isEndpointAvailabilityFailure
};
