'use strict';

const CURRENT_CLAUDE_OPUS_MODEL = 'claude-opus-5';
const LEGACY_CLAUDE_OPUS_MODELS = new Set(['claude-opus-4-8', 'claude-opus-4.8']);

function upgradeLegacyClaudeOpusModelId(model) {
  const value = String(model || '').trim();
  return LEGACY_CLAUDE_OPUS_MODELS.has(value.toLowerCase())
    ? CURRENT_CLAUDE_OPUS_MODEL
    : value;
}

const FREEMODEL_GPT_KNOWN_MODELS = Object.freeze([
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex'
]);

const FREEMODEL_CLAUDE_KNOWN_MODELS = Object.freeze([
  CURRENT_CLAUDE_OPUS_MODEL,
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
  'claude-fable-5'
]);

function freeModelFamilyForModel(model) {
  const value = String(model || '').trim().toLowerCase();
  if (value.startsWith('gpt-')) return 'gpt';
  if (value.startsWith('claude-')) return 'claude';
  return '';
}

function normalizeFreeModelModelIds(input, family = '') {
  const rows = Array.isArray(input)
    ? input
    : (Array.isArray(input && input.data) ? input.data : []);
  const expectedFamily = String(family || '').trim().toLowerCase();
  const seen = new Set();
  const ids = [];
  for (const row of rows) {
    const id = upgradeLegacyClaudeOpusModelId(typeof row === 'string' ? row : (row && row.id) || '');
    const modelFamily = freeModelFamilyForModel(id);
    if (!id || !modelFamily || (expectedFamily && modelFamily !== expectedFamily) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function prioritizeFreeModelModel(ids, preferredModel, family = '') {
  const normalized = normalizeFreeModelModelIds(ids, family);
  const preferred = String(preferredModel || '').trim();
  if (!preferred || !normalized.includes(preferred)) return normalized;
  return [preferred, ...normalized.filter((id) => id !== preferred)];
}

function normalizeFreeModelRefreshMs(value, fallbackMs = 6 * 60 * 60 * 1000) {
  const requested = Number(value);
  const fallback = Number(fallbackMs);
  const safeFallback = Number.isFinite(fallback) && fallback >= 60 * 1000
    ? fallback
    : 6 * 60 * 60 * 1000;
  return Number.isFinite(requested) ? Math.max(60 * 1000, requested) : safeFallback;
}

function resolveFreeModelClaudeRouteModel(selectedModel, primaryModel, fallbackModel, exact = false) {
  const selected = upgradeLegacyClaudeOpusModelId(selectedModel || primaryModel || '');
  if (exact) return selected;
  const primary = upgradeLegacyClaudeOpusModelId(primaryModel || '');
  const fallback = upgradeLegacyClaudeOpusModelId(fallbackModel || '');
  return selected && selected === primary ? (fallback || selected) : selected;
}

function buildFreeModelModelOptions(gptModels, claudeModels) {
  const gpt = normalizeFreeModelModelIds(gptModels, 'gpt');
  const claude = normalizeFreeModelModelIds(claudeModels, 'claude');
  return [
    ...gpt.map((model) => ({
      value: model,
      routeModel: model,
      displayModel: model,
      label: model,
      provider: 'freemodel',
      family: 'gpt',
      engine: 'codex',
      capability: null
    })),
    ...claude.map((model) => ({
      value: model,
      routeModel: model,
      displayModel: model,
      label: model,
      provider: 'freemodel',
      family: 'claude',
      engine: 'claude',
      capability: null
    }))
  ];
}

function freeModelRoutePreferenceForOption(option) {
  const model = String((option && (option.routeModel || option.value)) || '').trim();
  const family = String((option && option.family) || freeModelFamilyForModel(model)).trim().toLowerCase();
  if (!model || (family !== 'gpt' && family !== 'claude')) return '';
  return `${family === 'gpt' ? 'freemodel-gpt' : 'freemodel-claude'}:${model}`;
}

function parseFreeModelRoutePreference(preference) {
  const raw = String(preference || '').trim();
  for (const family of ['gpt', 'claude']) {
    const prefix = `freemodel-${family}:`;
    if (!raw.startsWith(prefix)) continue;
    const model = upgradeLegacyClaudeOpusModelId(raw.slice(prefix.length));
    if (freeModelFamilyForModel(model) !== family) return null;
    return { family, model };
  }
  return null;
}

module.exports = {
  CURRENT_CLAUDE_OPUS_MODEL,
  FREEMODEL_CLAUDE_KNOWN_MODELS,
  FREEMODEL_GPT_KNOWN_MODELS,
  buildFreeModelModelOptions,
  freeModelFamilyForModel,
  freeModelRoutePreferenceForOption,
  normalizeFreeModelModelIds,
  normalizeFreeModelRefreshMs,
  parseFreeModelRoutePreference,
  prioritizeFreeModelModel,
  resolveFreeModelClaudeRouteModel,
  upgradeLegacyClaudeOpusModelId
};
