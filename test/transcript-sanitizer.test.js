'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ROLLING_BACKUP_SUFFIX,
  countEmptyThinkingBlocks,
  sanitizeTranscriptFile,
  sanitizeTranscriptRecords
} = require('../lib/transcript-sanitizer');

function tmpFile(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-sanitizer-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

function readRecords(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('empty thinking blocks are counted, real reasoning is not', () => {
  const records = [
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '   ' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'real reasoning' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }
  ];
  assert.equal(countEmptyThinkingBlocks(records), 2);
});

test('an empty thinking block is stripped but the rest of the turn survives', () => {
  const result = sanitizeTranscriptRecords([
    {
      type: 'assistant',
      uuid: 'a',
      parentUuid: null,
      message: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'answer' }] }
    }
  ]);
  assert.equal(result.removedBlocks, 1);
  assert.equal(result.droppedRecords, 0);
  assert.deepEqual(result.records[0].message.content, [{ type: 'text', text: 'answer' }]);
});

test('a turn that is only an empty thinking block is dropped and children are relinked', () => {
  const result = sanitizeTranscriptRecords([
    { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'q' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', message: { content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', uuid: 'a3', parentUuid: 'a2', message: { content: [{ type: 'text', text: 'ok' }] } }
  ]);
  assert.equal(result.records.length, 2);
  assert.equal(result.droppedRecords, 2);
  assert.equal(result.relinked, 1);
  assert.equal(result.records[1].parentUuid, 'u1');
});

test('a clean transcript is left byte-identical and reports clean', () => {
  const file = tmpFile([
    { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'q' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'thinking', thinking: 'real' }] } }
  ]);
  const before = fs.readFileSync(file);
  const result = sanitizeTranscriptFile(file);
  assert.equal(result.status, 'clean');
  assert.equal(result.removedBlocks, 0);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(`${file}${ROLLING_BACKUP_SUFFIX}`), false);
});

test('a poisoned transcript is repaired in place and backed up once', () => {
  const file = tmpFile([
    { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'q' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', message: { content: [{ type: 'text', text: 'ok' }] } }
  ]);
  const result = sanitizeTranscriptFile(file);
  assert.equal(result.status, 'fixed');
  assert.equal(result.removedBlocks, 1);
  const records = readRecords(file);
  assert.equal(records.length, 2);
  assert.equal(records[1].parentUuid, 'u1');
  assert.equal(countEmptyThinkingBlocks(records), 0);
  assert.equal(fs.existsSync(`${file}${ROLLING_BACKUP_SUFFIX}`), true);
  assert.equal(countEmptyThinkingBlocks(readRecords(`${file}${ROLLING_BACKUP_SUFFIX}`)), 1);
});

test('a transcript with an unparsable line is never rewritten', () => {
  const file = tmpFile([
    { type: 'assistant', uuid: 'a1', parentUuid: null, message: { content: [{ type: 'thinking', thinking: '' }] } }
  ]);
  fs.appendFileSync(file, '{not json\n');
  const before = fs.readFileSync(file);
  const result = sanitizeTranscriptFile(file);
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'unparsable-line');
  assert.deepEqual(fs.readFileSync(file), before);
});

test('a missing transcript is skipped without throwing', () => {
  const result = sanitizeTranscriptFile('/nonexistent/path/session.jsonl');
  assert.equal(result.status, 'skipped');
  assert.ok(String(result.reason).startsWith('unreadable'));
});

test('bot.js sanitizes the stored transcript before every resume', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.ok(source.includes("require('./lib/transcript-sanitizer')"), 'sanitizer module must be wired in');
  assert.ok(
    /if \(sessionId && \(engine === ENGINE_CLAUDE \|\| engine === ENGINE_CODEBUDDY\)\) \{\s*\n\s*repairClaudeSessionTranscript\(/.test(source),
    'resume path must repair the transcript before building launch args'
  );
  const repairIndex = source.indexOf('repairClaudeSessionTranscript(sessionId, key, jobId)');
  const claudeArgsIndex = source.indexOf('args = buildClaudeArgs(');
  assert.ok(repairIndex > 0 && claudeArgsIndex > repairIndex, 'repair must run before --resume args are built');
});
