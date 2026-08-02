'use strict';


function isLegacyClaudeOpusModelId(modelId) {
  const leaf = String(modelId || '').trim().split('/').filter(Boolean).at(-1) || '';
  return leaf === 'claude-opus-4.8' || leaf === 'claude-opus-4-8';
}

function normalizeEuroModelsModelIds(input) {
  const rows = Array.isArray(input)
    ? input
    : (Array.isArray(input && input.data) ? input.data : []);
  const seen = new Set();
  const ids = [];
  for (const row of rows) {
    const id = String(typeof row === 'string' ? row : (row && row.id) || '').trim();
    if (!id || isLegacyClaudeOpusModelId(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function displayEuroModelsModelId(modelId) {
  const id = String(modelId || '').trim();
  if (!id) return '';
  const parts = id.split('/').filter(Boolean);
  return parts.at(-1) || id;
}

function normalizeEuroModelsRefreshMs(value, fallbackMs = 15 * 60 * 1000) {
  const requested = Number(value);
  const fallback = Number(fallbackMs);
  const safeFallback = Number.isFinite(fallback) && fallback >= 60_000
    ? fallback
    : 15 * 60_000;
  return Number.isFinite(requested) ? Math.max(60_000, requested) : safeFallback;
}

async function fetchEuroModelsModels(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
  const baseUrl = String(options.baseUrl || 'https://euromodels.xyz/v1').replace(/\/+$/, '');
  const apiKey = String(options.apiKey || '').trim();
  if (!apiKey) throw new Error('EuroModels API key is not configured');
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 8000));
  const response = await fetchImpl(`${baseUrl}/models`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      'user-agent': String(options.userAgent || 'curl/8.5.0')
    },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const ids = normalizeEuroModelsModelIds(await response.json());
  if (!ids.length) throw new Error('empty model list');
  return ids;
}

function createEuroModelsCatalog(options = {}) {
  const fetchModels = options.fetchModels;
  if (typeof fetchModels !== 'function') throw new TypeError('fetchModels must be a function');
  const persistModels = typeof options.persistModels === 'function'
    ? options.persistModels
    : async () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let currentModels = normalizeEuroModelsModelIds(options.initialModels);
  let lastAttemptAt = 0;
  let lastSuccessAt = 0;
  let inFlight = null;

  function models() {
    return [...currentModels];
  }

  function refresh(reason = 'periodic', refreshOptions = {}) {
    if (inFlight) return inFlight;
    const minAgeMs = Math.max(0, Number(refreshOptions.minAgeMs || 0));
    const currentTime = Number(now());
    if (minAgeMs && lastAttemptAt && currentTime - lastAttemptAt < minAgeMs) {
      return Promise.resolve({
        changed: false,
        models: models(),
        reason,
        skipped: true
      });
    }
    lastAttemptAt = currentTime;
    inFlight = (async () => {
      const nextModels = normalizeEuroModelsModelIds(await fetchModels());
      if (!nextModels.length) throw new Error('empty model list');
      await persistModels(nextModels);
      const changed = nextModels.join('\n') !== currentModels.join('\n');
      currentModels = nextModels;
      lastSuccessAt = Number(now());
      return { changed, models: models(), reason, skipped: false };
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    models,
    refresh,
    snapshot() {
      return { lastAttemptAt, lastSuccessAt, models: models(), refreshing: Boolean(inFlight) };
    }
  };
}

module.exports = {
  createEuroModelsCatalog,
  displayEuroModelsModelId,
  fetchEuroModelsModels,
  isLegacyClaudeOpusModelId,
  normalizeEuroModelsModelIds,
  normalizeEuroModelsRefreshMs
};
