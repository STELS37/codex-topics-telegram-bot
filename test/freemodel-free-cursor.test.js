'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const start = source.indexOf('function rotateReachRoutesAfterCursor(');
const end = source.indexOf('\nfunction pickFreeModelReachBatch(', start);
assert.ok(start >= 0 && end > start, 'free route cursor helper missing');
const body = source.slice(start, end);
const routeKey = (route) => `freemodel:${route.id}`;
const rotate = new Function('opusReachRouteKey', `${body}\nreturn rotateReachRoutesAfterCursor;`)(routeKey);
const routes = ['a', 'b', 'c', 'd'].map((id) => ({ id }));

test('free recovery cursor continues strictly after the last attempted route', () => {
  assert.deepEqual(rotate(routes, 'freemodel:b').map((r) => r.id), ['c', 'd', 'a', 'b']);
});

test('cursor uses the full universe even when the cursor route is later filtered out', () => {
  const rotated = rotate(routes, 'freemodel:b');
  const eligible = rotated.filter((route) => route.id !== 'b' && route.id !== 'c');
  assert.deepEqual(eligible.map((r) => r.id), ['d', 'a']);
});

test('unknown or empty cursor preserves the current health order', () => {
  assert.deepEqual(rotate(routes, '').map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(rotate(routes, 'freemodel:z').map((r) => r.id), ['a', 'b', 'c', 'd']);
});

test('production wiring owns a shared durable cursor and advances it from picked free routes', () => {
  assert.match(source, /freeCursorRouteKey:\s*''/);
  assert.match(source, /item\.opusReachFreeCursorRouteKey\s*=\s*opusReachRouteKey\(pickedOrdinaryFree\.at\(-1\)\)/);
  assert.match(source, /episode\.freeCursorRouteKey\s*=\s*String\(item\.opusReachFreeCursorRouteKey\)/);
  assert.match(source, /item\.opusReachFreeCursorRouteKey\s*=\s*String\(episode\.freeCursorRouteKey\)/);
});
