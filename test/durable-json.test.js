'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { saveJsonDurable } = require('../lib/durable-json');

function makeTempStateFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-json-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state.json');
}

test('durable JSON writes backup before primary commit point', (t) => {
  const file = makeTempStateFile(t);
  const calls = [];
  saveJsonDurable(file, { enabled: false }, {
    backup: true,
    writeDurable: (file, text) => calls.push({ file, text })
  });

  assert.deepEqual(calls.map((call) => call.file), [
    `${file}.bak`,
    file
  ]);
  assert.equal(JSON.parse(calls[0].text).enabled, false);
  assert.equal(calls[0].text, calls[1].text);
});

test('primary writer failure is reported only after the backup mirror was attempted', (t) => {
  const file = makeTempStateFile(t);
  const calls = [];
  assert.throws(() => saveJsonDurable(file, { revision: 2 }, {
    backup: true,
    writeDurable: (target) => {
      calls.push(target);
      if (target === file) throw new Error('primary-failed');
    }
  }), /primary-failed/);

  assert.deepEqual(calls, [`${file}.bak`, file]);
});

test('backup writer failure never reaches the primary commit point', (t) => {
  const file = makeTempStateFile(t);
  const calls = [];
  assert.throws(() => saveJsonDurable(file, { revision: 3 }, {
    backup: true,
    writeDurable: (target) => {
      calls.push(target);
      throw new Error('backup-failed');
    }
  }), /backup-failed/);

  assert.deepEqual(calls, [`${file}.bak`]);
});

test('post-side-effect writer failures converge when backup and primary exactly match', (t) => {
  const file = makeTempStateFile(t);
  const value = { revision: 4, enabled: true };
  const expected = `${JSON.stringify(value, null, 2)}\n`;
  const calls = [];

  assert.doesNotThrow(() => saveJsonDurable(file, value, {
    backup: true,
    writeDurable: (target, text) => {
      calls.push(target);
      fs.writeFileSync(target, text);
      throw new Error(`post-rename:${path.basename(target)}`);
    }
  }));

  assert.deepEqual(calls, [`${file}.bak`, file]);
  assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), expected);
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
});

test('post-side-effect writer failure is preserved when visible content differs', (t) => {
  const file = makeTempStateFile(t);

  assert.throws(() => saveJsonDurable(file, { revision: 5 }, {
    writeDurable: (target) => {
      fs.writeFileSync(target, '{"revision":"wrong"}\n');
      throw new Error('post-write-mismatch');
    }
  }), /post-write-mismatch/);
});
