'use strict';

const fs = require('node:fs');
const path = require('node:path');

function normalizeSessionIds(sessionIds) {
  return new Set(
    (Array.isArray(sessionIds) ? sessionIds : [])
      .map((value) => String(value || '').trim())
      .filter(Boolean)
  );
}

function matchingSessionId(fileName, remainingIds, exact) {
  if (!fileName.endsWith('.jsonl')) return '';
  const stem = fileName.slice(0, -'.jsonl'.length);
  if (exact) return remainingIds.has(stem) ? stem : '';
  for (const sessionId of remainingIds) {
    if (stem.endsWith(sessionId)) return sessionId;
  }
  return '';
}

function indexSessionFiles(root, sessionIds, options = {}) {
  const remainingIds = normalizeSessionIds(sessionIds);
  const found = new Map();
  if (!remainingIds.size || !root) return found;

  const stack = [String(root)];
  while (stack.length && remainingIds.size) {
    const directory = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const sessionId = matchingSessionId(entry.name, remainingIds, Boolean(options.exact));
      if (!sessionId) continue;
      found.set(sessionId, fullPath);
      remainingIds.delete(sessionId);
      if (!remainingIds.size) break;
    }
  }

  return found;
}

module.exports = {
  indexSessionFiles
};
