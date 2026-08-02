'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createEuroModelsCatalog,
  displayEuroModelsModelId,
  normalizeEuroModelsModelIds,
  normalizeEuroModelsRefreshMs
} = require('../lib/euromodels-provider');

test('EuroModels catalog preserves exact unusual model ids and removes duplicates', () => {
  const ids = normalizeEuroModelsModelIds({
    data: [
      { id: 'accounts/euromodels/models/gpt-5.6' },
      { id: 'accounts/euromodes/models/claude-sonnet-5' },
      { id: 'accounts/euromodels/claude-opus-4.7' },
      { id: 'accounts/euromodels/models/gpt-5.6' },
      { id: '' },
      null
    ]
  });

  assert.deepEqual(ids, [
    'accounts/euromodels/models/gpt-5.6',
    'accounts/euromodes/models/claude-sonnet-5',
    'accounts/euromodels/claude-opus-4.7'
  ]);
  assert.equal(displayEuroModelsModelId(ids[1]), 'claude-sonnet-5');
  assert.equal(normalizeEuroModelsRefreshMs(1), 60_000);
  assert.equal(normalizeEuroModelsRefreshMs('invalid'), 15 * 60_000);
});

test('EuroModels catalog atomically adds and removes models on successful refresh', async () => {
  const responses = [
    ['accounts/euromodels/models/old', 'accounts/euromodels/models/new'],
    ['accounts/euromodels/models/newer']
  ];
  const persisted = [];
  const catalog = createEuroModelsCatalog({
    initialModels: ['accounts/euromodels/models/old'],
    fetchModels: async () => responses.shift(),
    persistModels: async (models) => persisted.push([...models])
  });

  await catalog.refresh('startup');
  assert.deepEqual(catalog.models(), [
    'accounts/euromodels/models/old',
    'accounts/euromodels/models/new'
  ]);

  await catalog.refresh('periodic');
  assert.deepEqual(catalog.models(), ['accounts/euromodels/models/newer']);
  assert.deepEqual(persisted.at(-1), ['accounts/euromodels/models/newer']);
});

test('EuroModels catalog keeps the last successful list after HTTP-like and empty failures', async () => {
  let mode = 'error';
  const catalog = createEuroModelsCatalog({
    initialModels: ['accounts/euromodels/models/known-good'],
    fetchModels: async () => {
      if (mode === 'error') throw new Error('HTTP 503');
      return [];
    }
  });

  await assert.rejects(catalog.refresh('periodic'), /HTTP 503/);
  assert.deepEqual(catalog.models(), ['accounts/euromodels/models/known-good']);

  mode = 'empty';
  await assert.rejects(catalog.refresh('periodic'), /empty model list/);
  assert.deepEqual(catalog.models(), ['accounts/euromodels/models/known-good']);
});

test('EuroModels catalog coalesces concurrent refreshes and throttles menu refreshes', async () => {
  let calls = 0;
  let now = 1_000;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const catalog = createEuroModelsCatalog({
    initialModels: ['accounts/euromodels/models/initial'],
    now: () => now,
    fetchModels: async () => {
      calls += 1;
      await pending;
      return ['accounts/euromodels/models/live'];
    }
  });

  const first = catalog.refresh('menu', { minAgeMs: 60_000 });
  const second = catalog.refresh('menu', { minAgeMs: 60_000 });
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);

  now += 30_000;
  const skipped = await catalog.refresh('menu', { minAgeMs: 60_000 });
  assert.equal(skipped.skipped, true);
  assert.equal(calls, 1);
});
