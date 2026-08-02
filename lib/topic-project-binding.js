'use strict';

const fs = require('node:fs');
const path = require('node:path');

// `match` is a deliberate, human-authored signal: the user named the project in the message, or
// the topic title itself names it. It is never matched against stored topic memory, because a
// topic about one project routinely *mentions* another one by name and even by path (a server
// migration topic describes moving Example Chat; a post-mortem quotes the wrong working directory
// it is complaining about). Memory may only bind a project through repeated path evidence
// (dominantMemoryRoot), which needs the same project root to dominate the whole file.
const KNOWN_PROJECT_RULES = [
  {
    id: 'acme-front',
    name: 'ACME CRM',
    root: '/var/acme/front',
    match: /(?:https?:\/\/)?(?:test-)?crm\.example\.com\b|\/var\/acme\/(?:front|worktrees\/front-[^\s/]+)/i
  },
  {
    id: 'example-chat',
    name: 'Example Chat',
    root: '/opt/example_chat',
    match: /example_chat|example chat/i
  },
  {
    id: 'codex-topics-telegram-bot',
    name: 'Codex Topics Telegram Bot',
    root: '/opt/codex-topics-telegram-bot',
    match: /codex_topics_telegram_bot|@YourCodexBot|Codex Topics Telegram Bot/i
  }
];

// Every topic memory file lives under the bot's own project directory, so a topic about any
// other project still mentions the bot path. A generic name match against that memory used to
// win over the real project, silently moving the topic (and its resumable session) into the
// wrong working directory. Counting real project paths keeps the dominant project authoritative.
const MEMORY_ROOT_MIN_HITS = 3;
// The weakest accepted memory evidence: the same project root repeated at least twice, used only
// after every deliberate signal (message, stored binding, topic title) has failed to bind.
const MEMORY_ROOT_FALLBACK_MIN_HITS = 2;

// Absolute prefixes under which this deployment keeps its project checkouts. The path scanners
// below are generated from this one list: a deployment adds its own root here instead of editing
// the same escaped regexp in several places (and instead of leaking a host layout into a literal).
const PROJECT_ROOT_PREFIXES = Array.from(new Set(['/opt', '/var/acme', '/opt']));

function escapeRegExpLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function projectPathPattern() {
  const roots = PROJECT_ROOT_PREFIXES.map(escapeRegExpLiteral).join('|');
  return new RegExp(`(?:${roots})/[A-Za-z0-9._@+~:/-]+`, 'g');
}

function cleanPathCandidate(value) {
  return String(value || '')
    .trim()
    .replace(/[),.;:!?\]}>]+$/g, '')
    .replace(/^['"`]+|['"`]+$/g, '');
}

function nearestProjectRoot(inputPath, options = {}) {
  const existsSync = options.existsSync || fs.existsSync;
  const statSync = options.statSync || fs.statSync;
  const realpathSync = options.realpathSync || fs.realpathSync;
  let candidate = cleanPathCandidate(inputPath);
  if (!candidate || !path.isAbsolute(candidate) || !existsSync(candidate)) return '';
  try {
    if (!statSync(candidate).isDirectory()) candidate = path.dirname(candidate);
    candidate = realpathSync(candidate);
  } catch {
    return '';
  }
  let cursor = candidate;
  for (let depth = 0; depth < 10; depth += 1) {
    if (existsSync(path.join(cursor, '.git'))
        || existsSync(path.join(cursor, 'package.json'))
        || existsSync(path.join(cursor, 'pom.xml'))
        || existsSync(path.join(cursor, 'go.mod'))
        || existsSync(path.join(cursor, 'Cargo.toml'))
        || existsSync(path.join(cursor, '.codegraphrc.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor || cursor === '/') break;
    cursor = parent;
  }
  return candidate === '/' ? '' : candidate;
}

function normalizeProjectBinding(binding, options = {}) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return null;
  const root = nearestProjectRoot(binding.root, options);
  if (!root) return null;
  return {
    version: 1,
    id: String(binding.id || path.basename(root)).trim().slice(0, 120),
    name: String(binding.name || path.basename(root)).trim().slice(0, 180),
    root,
    source: String(binding.source || 'stored').trim().slice(0, 80),
    updatedAt: String(binding.updatedAt || new Date().toISOString()),
    evidence: String(binding.evidence || '').trim().slice(0, 500)
  };
}

function explicitAbsolutePaths(text) {
  const raw = String(text || '');
  const matches = raw.match(projectPathPattern()) || [];
  return Array.from(new Set(matches.map(cleanPathCandidate).filter(Boolean)));
}

function dominantMemoryRoot(memoryText, options = {}, minHits = MEMORY_ROOT_MIN_HITS) {
  const raw = String(memoryText || '');
  if (!raw) return '';
  const matches = raw.match(projectPathPattern()) || [];
  if (!matches.length) return '';
  const resolved = new Map();
  const counts = new Map();
  for (const match of matches) {
    const candidate = cleanPathCandidate(match);
    if (!candidate) continue;
    if (!resolved.has(candidate)) resolved.set(candidate, nearestProjectRoot(candidate, options));
    const root = resolved.get(candidate);
    if (!root || root === '/') continue;
    counts.set(root, (counts.get(root) || 0) + 1);
  }
  let bestRoot = '';
  let bestCount = 0;
  for (const [root, count] of counts) {
    if (count > bestCount) {
      bestRoot = root;
      bestCount = count;
    }
  }
  const threshold = Number.isFinite(minHits) && minHits > 0 ? minHits : MEMORY_ROOT_MIN_HITS;
  return bestCount >= threshold ? bestRoot : '';
}

// A manual pin is a deliberate human decision about where a topic works, and pinned topics are
// usually the ones whose subject *is* other projects: a server migration moves Example Chat and
// quotes its paths in every message; a post-mortem discusses the repository it complains about.
// Letting such a mention replace the pin is the same silent-relocation bug in a different guise,
// so a pinned topic only moves when the message actually asks to switch projects.
const MANUAL_BINDING_SOURCE = 'manual-verified';
const PROJECT_SWITCH_INTENT = /переключ\w*|перейд\w*|перекинь|смен\w+\s+проект|друг\w+\s+проект|теперь\s+(?:работаем|работай|делаем|занимаемся)|работай\s+(?:в|над|с)\b|switch\s+to\b|change\s+(?:the\s+)?project|work\s+(?:on|in)\b/i;

function hasProjectSwitchIntent(text = '') {
  return PROJECT_SWITCH_INTENT.test(String(text || ''));
}

function knownRuleTopicSignal(rule, topicName = '') {
  if (!rule || !rule.match) return '';
  const title = String(topicName || '');
  return title && rule.match.test(title) ? title : '';
}

function inferTopicProjectBinding({ text = '', topicName = '', memoryText = '', currentBinding = null } = {}, options = {}) {
  const current = normalizeProjectBinding(currentBinding, options);
  const pinned = !!current && current.source === MANUAL_BINDING_SOURCE;
  const switchRequested = hasProjectSwitchIntent(text);
  const blockedByPin = (root) => pinned && root !== current.root && !switchRequested;

  for (const candidate of explicitAbsolutePaths(text)) {
    const root = nearestProjectRoot(candidate, options);
    if (!root) continue;
    if (blockedByPin(root)) continue;
    return normalizeProjectBinding({
      id: path.basename(root),
      name: path.basename(root),
      root,
      source: 'explicit-path',
      evidence: candidate,
      updatedAt: new Date().toISOString()
    }, options);
  }

  for (const rule of KNOWN_PROJECT_RULES) {
    if (!rule.match.test(String(text || ''))) continue;
    if (blockedByPin(nearestProjectRoot(rule.root, options) || rule.root)) continue;
    const normalized = normalizeProjectBinding({
      id: rule.id,
      name: rule.name,
      root: rule.root,
      source: 'explicit-signal',
      evidence: String(text || '').slice(0, 500),
      updatedAt: new Date().toISOString()
    }, options);
    if (normalized) return normalized;
  }

  if (current) return current;

  const memoryRoot = dominantMemoryRoot(memoryText, options);
  if (memoryRoot) {
    const normalized = normalizeProjectBinding({
      id: path.basename(memoryRoot),
      name: path.basename(memoryRoot),
      root: memoryRoot,
      source: 'memory-dominant-path',
      evidence: memoryRoot,
      updatedAt: new Date().toISOString()
    }, options);
    if (normalized) return normalized;
  }

  for (const rule of KNOWN_PROJECT_RULES) {
    const signal = knownRuleTopicSignal(rule, topicName);
    if (!signal) continue;
    const normalized = normalizeProjectBinding({
      id: rule.id,
      name: rule.name,
      root: rule.root,
      source: 'topic-signal',
      evidence: signal.slice(0, 500),
      updatedAt: new Date().toISOString()
    }, options);
    if (normalized) return normalized;
  }

  // Last resort: a repeated project path in memory. A single mention is never enough — a topic
  // often quotes a foreign path once (a post-mortem about a wrong working directory quotes that
  // directory), and binding on one mention is exactly how a topic gets relocated by accident.
  const repeatedMemoryRoot = dominantMemoryRoot(memoryText, options, MEMORY_ROOT_FALLBACK_MIN_HITS);
  if (repeatedMemoryRoot) {
    const normalized = normalizeProjectBinding({
      id: path.basename(repeatedMemoryRoot),
      name: path.basename(repeatedMemoryRoot),
      root: repeatedMemoryRoot,
      source: 'memory-path',
      evidence: repeatedMemoryRoot,
      updatedAt: new Date().toISOString()
    }, options);
    if (normalized) return normalized;
  }
  return null;
}

function projectBindingChanged(previous, next) {
  const a = previous && normalizeProjectBinding(previous);
  const b = next && normalizeProjectBinding(next);
  if (!a && !b) return false;
  if (!a || !b) return true;
  return a.root !== b.root || a.id !== b.id || a.name !== b.name;
}

function projectBindingPromptSection(binding, options = {}) {
  const value = normalizeProjectBinding(binding, options);
  if (!value) return '';
  return [
    'Authoritative project binding for this Telegram topic:',
    `- Project: ${value.name} (${value.id})`,
    `- Working directory: ${value.root}`,
    '- Treat this as the default project and repository for ambiguous follow-up messages.',
    '- A short new message is normally a clarification of the existing project goal, not permission to switch repositories.',
    '- Change projects only when the user explicitly names another project, domain, or absolute project path.',
    '- Before editing, verify that the target files belong to this working directory or an explicitly named related backend.'
  ].join('\n');
}

module.exports = {
  KNOWN_PROJECT_RULES,
  MANUAL_BINDING_SOURCE,
  dominantMemoryRoot,
  explicitAbsolutePaths,
  hasProjectSwitchIntent,
  inferTopicProjectBinding,
  knownRuleTopicSignal,
  nearestProjectRoot,
  normalizeProjectBinding,
  projectBindingChanged,
  projectBindingPromptSection
};
