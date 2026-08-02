'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = source.indexOf(nextMarker, start);
  assert.ok(end > start, `${name} must end before ${nextMarker}`);
  return source.slice(start, end);
}

test('model auto-retry offers use fsync-backed primary and backup files', () => {
  const save = functionSource('savePendingSwitches', '\nfunction scheduleSwitchExpiry');
  assert.match(save, /saveJsonDurable\(pendingSwitchesFile, obj, \{ backup: true \}\)/);

  const load = functionSource('loadPendingSwitches', '\nloadPendingSwitches\(\);');
  assert.match(load, /loadJsonWithBackup\(pendingSwitchesFile, \{\}\)/);
});

test('non-durable auxiliary JSON writes still create private files', () => {
  const save = functionSource('saveJson', '\nfunction ensureDir');
  assert.match(save, /writeFileSync\(tmp, JSON\.stringify\(value, null, 2\), \{ mode: 0o600 \}\)/);
  assert.match(save, /chmodSync\(tmp, 0o600\)/);
  assert.ok(save.indexOf('chmodSync(tmp, 0o600)') < save.indexOf('renameSync(tmp, file)'));
});
