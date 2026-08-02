'use strict';

const REASONING_OPTIONS = Object.freeze(['ultra', 'max', 'xhigh', 'high', 'medium', 'low']);
const STANDARD_REASONING = new Set(['low', 'medium', 'high', 'xhigh']);
const GPT56_REASONING_CEILING = new Map([
  ['gpt-5.6', 'ultra'],
  ['gpt-5.6-sol', 'ultra'],
  ['gpt-5.6-terra', 'ultra'],
  ['gpt-5.6-luna', 'max']
]);

function claudeEffort(reasoning) {
  const value = String(reasoning || 'xhigh').trim().toLowerCase();
  // Ultra is a Codex multi-agent mode. Claude Code has no ultra tier, so keep
  // cross-provider topic settings safe by using Claude's strongest tier.
  if (value === 'ultra') return 'max';
  if (value === 'max' || STANDARD_REASONING.has(value)) return value;
  return 'xhigh';
}

function codexReasoningEffort(reasoning, model, provider = 'openai', fallback = 'ultra') {
  const requested = String(reasoning || fallback).trim().toLowerCase();
  const modelId = String(model || '').trim().toLowerCase().split('/').pop();
  if (STANDARD_REASONING.has(requested)) return requested;
  if (requested !== 'ultra' && requested !== 'max') return 'xhigh';
  // Third-party GPT gateways currently expose the older reasoning contract and
  // reject both max and the max sub-requests created by ultra.
  if (String(provider || '').trim().toLowerCase() !== 'openai') return 'xhigh';
  const ceiling = GPT56_REASONING_CEILING.get(modelId) || 'xhigh';
  return requested === 'max' && ceiling === 'ultra' ? 'max' : ceiling;
}

module.exports = {
  REASONING_OPTIONS,
  claudeEffort,
  codexReasoningEffort
};
