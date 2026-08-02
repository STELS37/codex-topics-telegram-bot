'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
function functionSource(name, next) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `${name} source missing`);
  return source.slice(start, end);
}
const normalizeBody = functionSource('normalizeClaudeResultStopReason', '\nfunction isClaudeNonterminalResultStopReason');
const nonterminalBody = functionSource('isClaudeNonterminalResultStopReason', '\nfunction isClaudeModelProgressEvent');
const isNonterminal = new Function(`${normalizeBody}\n${nonterminalBody}\nreturn isClaudeNonterminalResultStopReason;`)();

test('tool_use and pause_turn are nonterminal Claude result reasons', () => {
  assert.equal(isNonterminal('tool_use'), true);
  assert.equal(isNonterminal('PAUSE_TURN'), true);
});

test('end_turn, refusal and empty reasons remain terminal', () => {
  assert.equal(isNonterminal('end_turn'), false);
  assert.equal(isNonterminal('refusal'), false);
  assert.equal(isNonterminal(''), false);
});

test('Claude result handler records stop_reason and does not promote tool_use text to final output', () => {
  const body = functionSource('handleClaudeJsonLine', '\nfunction handleClaudeAssistantMessage');
  assert.match(body, /state\.claudeResultStopReason\s*=\s*normalizeClaudeResultStopReason/);
  assert.match(body, /isClaudeNonterminalResultStopReason\(state\.claudeResultStopReason\)/);
  const nonterminal = body.indexOf('state.claudeNonterminalResult = true');
  const finalWrite = body.indexOf("fs.writeFileSync(state.files.outFile");
  assert.ok(nonterminal >= 0 && finalWrite > nonterminal);
  assert.match(body, /fs\.unlinkSync\(state\.files\.outFile\)/);
});

test('code-zero nonterminal Claude result is durably resumed before final-answer promotion', () => {
  const body = source.slice(
    source.indexOf('async function finalizeCodexJob('),
    source.indexOf('\n// LEAK FIX:', source.indexOf('async function finalizeCodexJob('))
  );
  const guard = body.indexOf('const claudeNonterminalStop');
  const promotion = body.indexOf('state.pendingAgentMessage && !state.deferredFinalAgentMessage');
  assert.ok(guard >= 0 && promotion > guard);
  assert.match(body, /rememberObservedSession\(key, state, settings\)/);
  assert.match(body, /releaseFreeModelExecutionLease\(state, state\.jobId\)/);
  assert.match(body, /session\.nonterminal_result_retry/);
  assert.match(body, /persistJobState\(key, state, \{ force: true, durable: true, status: 'running' \}\)/);
  assert.match(body, /await retryModelRateLimitedTurn\(key, state\)/);
});
