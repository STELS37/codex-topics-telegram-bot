'use strict';

// Regression guard for the "Резервный маршрут упал" card cosmetics:
//  1. a gateway-side prompt refusal must never punish the API key;
//  2. the card must not carry a raw Node stack trace into Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = source.indexOf(nextMarker, start);
  assert.ok(end > start, `${nextMarker} must follow ${name}`);
  return source.slice(start, end);
}

function load(name, nextMarker) {
  return new Function(`${functionSource(name, nextMarker)}\nreturn ${name};`)();
}

const isGatewayPromptRefusalError = load('isGatewayPromptRefusalError', '\nfunction isModelAccessError');
const humanErrorSentence = load('humanErrorSentence', '\nfunction safeErrorMessage');

test('gateway prompt refusal is recognised, ordinary failures are not', () => {
  assert.equal(isGatewayPromptRefusalError('WorkBuddy prompt refused without output'), true);
  assert.equal(isGatewayPromptRefusalError('Error: WorkBuddy prompt refused without output\n    at /opt/a/b.js:297:59'), true);
  assert.equal(isGatewayPromptRefusalError('refused the request without output'), true);

  // Must stay narrow: these are real route failures and MUST keep punishing/rotating as before.
  assert.equal(isGatewayPromptRefusalError('429 rate limit exceeded'), false);
  assert.equal(isGatewayPromptRefusalError('503 upstream server error'), false);
  assert.equal(isGatewayPromptRefusalError('invalid api key'), false);
  assert.equal(isGatewayPromptRefusalError('proxy timed out, no response'), false);
  assert.equal(isGatewayPromptRefusalError(''), false);
});

test('stack frames are stripped from user-facing error text, sentence is kept', () => {
  const raw = 'Error: WorkBuddy prompt refused without output\n'
    + '    at WorkBuddyBroker.run (/opt/mcp/wb/broker.js:297:59)\n'
    + '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)';
  const out = humanErrorSentence(raw);
  assert.equal(out, 'WorkBuddy prompt refused without output');
  assert.ok(!out.includes('at '), 'no stack frames may survive');
  assert.ok(!out.includes('node:internal'), 'no node internals may survive');
  assert.ok(!/:\d+:\d+/.test(out), 'no line:col markers may survive');
});

test('meaningful text that merely contains the word "at" is preserved', () => {
  assert.equal(humanErrorSentence('request rejected at the gateway filter'), 'request rejected at the gateway filter');
  assert.equal(humanErrorSentence('   spaced   out   text  '), 'spaced out text');
  assert.equal(humanErrorSentence(''), '');
  assert.equal(humanErrorSentence(null), '');
});

test('a gateway refusal never marks the key as failed', () => {
  const start = source.indexOf('async function scheduleModelRateLimitRetry');
  assert.ok(start > 0, 'scheduleModelRateLimitRetry must exist');
  const body = source.slice(start, start + 20000);

  assert.ok(
    /const gatewayPromptRefusal = isGatewayPromptRefusalError\(reason\);/.test(body),
    'the refusal must be classified inside the retry scheduler'
  );

  const markCalls = body.split('markRouteFailure(').length - 1;
  assert.ok(markCalls >= 2, 'both key-punishment sites must still exist');

  // Every generic key-punishment guard must exempt the gateway refusal.
  assert.ok(
    /state\.engine === ENGINE_CODEBUDDY && routeRef && state\.routeApiKey && !gatewayPromptRefusal/.test(body),
    'the WorkBuddy punishment site must exempt gateway refusals'
  );
  assert.ok(
    /!endpointSpecificFailure && !gatewayPromptRefusal/.test(body),
    'the Claude/FreeModel punishment site must exempt gateway refusals'
  );
});

test('the card states the honest fate of the key and does not call it a crash', () => {
  const fateStart = source.indexOf('function keyFateLabel(');
  const fateBody = source.slice(fateStart, source.indexOf('\nfunction describeRouteFailure', fateStart));
  assert.ok(
    /isGatewayPromptRefusalError\(reason\)\) return '🛡 Ключ НЕ наказан/.test(fateBody),
    'keyFateLabel must report that the key is not punished'
  );

  assert.ok(
    source.includes('Шлюз отклонил запрос — беру другой маршрут'),
    'the card title must not claim the route crashed'
  );
  assert.ok(
    source.includes('const isGatewayRefusal = isGatewayPromptRefusalError(details.reason);'),
    'the notice builder must detect the gateway refusal'
  );
});

test('generic route error text goes through the stack-trace cleaner', () => {
  const ufStart = source.indexOf('function userFacingRouteError(');
  const ufBody = source.slice(ufStart, source.indexOf('\nfunction progressFacingRouteText', ufStart));
  assert.ok(
    ufBody.includes('oneLine(humanErrorSentence(redactForLog(raw)), 500)'),
    'userFacingRouteError must strip stack frames'
  );
  assert.ok(ufBody.includes('isGatewayPromptRefusalError(raw)'), 'userFacingRouteError must explain a gateway refusal');

  const pfStart = source.indexOf('function progressFacingRouteText(');
  const pfBody = source.slice(pfStart, source.indexOf('\nfunction isEmptyAnswerRetryResetError', pfStart));
  assert.ok(
    pfBody.includes('oneLine(humanErrorSentence(redactForLog(raw)), maxLen)'),
    'progress line must strip stack frames too'
  );
});
