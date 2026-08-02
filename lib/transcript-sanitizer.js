'use strict';

// Claude Code session transcripts sometimes store assistant `thinking` blocks with an
// EMPTY `thinking` string (a truncated/aborted reasoning stream, most often produced when
// a compaction attempt is killed mid-flight). On the next `--resume` the whole transcript
// is replayed upstream, and strict relays answer:
//   API Error: 400 ... thinking: each thinking block must contain thinking
// The turn then dies in a few seconds, forever — a poison pill that freezes the topic.
//
// This module removes ONLY those empty reasoning blocks and repairs the parent chain, so
// resume keeps the real conversation history. Nothing else in the transcript is touched.

const fs = require('node:fs');

const ROLLING_BACKUP_SUFFIX = '.bak-sanitizer';

function isEmptyThinkingBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type !== 'thinking') return false;
  return !String(block.thinking == null ? '' : block.thinking).trim();
}

function countEmptyThinkingBlocks(records) {
  let count = 0;
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || record.type !== 'assistant') continue;
    const content = record.message && record.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isEmptyThinkingBlock(block)) count += 1;
    }
  }
  return count;
}

// Pure transform: takes parsed transcript records, returns repaired records + stats.
function sanitizeTranscriptRecords(records) {
  const input = Array.isArray(records) ? records : [];
  const droppedParents = new Map();
  const output = [];
  let removedBlocks = 0;
  let droppedRecords = 0;

  for (const record of input) {
    const message = record && record.message;
    const content = message && message.content;
    if (record && record.type === 'assistant' && Array.isArray(content)) {
      const kept = content.filter((block) => !isEmptyThinkingBlock(block));
      if (kept.length !== content.length) {
        removedBlocks += content.length - kept.length;
        if (kept.length) {
          message.content = kept;
        } else {
          // The whole assistant turn was nothing but an empty reasoning block: drop the
          // record and remember its parent so children keep a valid chain.
          droppedParents.set(record.uuid, record.parentUuid);
          droppedRecords += 1;
          continue;
        }
      }
    }
    output.push(record);
  }

  const resolveParent = (uuid) => {
    let current = uuid;
    const seen = new Set();
    while (droppedParents.has(current) && !seen.has(current)) {
      seen.add(current);
      current = droppedParents.get(current);
    }
    return current;
  };

  let relinked = 0;
  if (droppedParents.size) {
    for (const record of output) {
      if (!record || !droppedParents.has(record.parentUuid)) continue;
      record.parentUuid = resolveParent(record.parentUuid);
      relinked += 1;
    }
  }

  return { records: output, removedBlocks, droppedRecords, relinked };
}

function parseTranscript(text) {
  const records = [];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // A single unparsable line means we cannot safely rewrite the file.
      return null;
    }
    records.push(record);
  }
  return records;
}

function serializeTranscript(records) {
  return records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : '');
}

// Repairs one transcript file in place. Never throws: the launch path must not break
// because a transcript is missing, unreadable or oddly shaped.
function sanitizeTranscriptFile(filePath, options = {}) {
  const target = String(filePath || '').trim();
  if (!target) return { status: 'skipped', reason: 'no-path', removedBlocks: 0 };
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (error) {
    return { status: 'skipped', reason: `unreadable: ${error && error.code ? error.code : 'error'}`, removedBlocks: 0 };
  }
  const records = parseTranscript(text);
  if (!records) return { status: 'skipped', reason: 'unparsable-line', removedBlocks: 0 };
  if (!countEmptyThinkingBlocks(records)) return { status: 'clean', removedBlocks: 0 };

  const result = sanitizeTranscriptRecords(records);
  const payload = serializeTranscript(result.records);
  try {
    if (options.backup !== false) {
      // One rolling backup per session file: enough to recover, no unbounded growth in
      // a projects directory that already holds >100k session files.
      fs.copyFileSync(target, `${target}${ROLLING_BACKUP_SUFFIX}`);
    }
    const tmp = `${target}.sanitize-tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    return {
      status: 'failed',
      reason: error && error.message ? error.message : 'write error',
      removedBlocks: result.removedBlocks
    };
  }
  return {
    status: 'fixed',
    removedBlocks: result.removedBlocks,
    droppedRecords: result.droppedRecords,
    relinked: result.relinked,
    path: target
  };
}

module.exports = {
  ROLLING_BACKUP_SUFFIX,
  countEmptyThinkingBlocks,
  isEmptyThinkingBlock,
  sanitizeTranscriptFile,
  sanitizeTranscriptRecords
};
