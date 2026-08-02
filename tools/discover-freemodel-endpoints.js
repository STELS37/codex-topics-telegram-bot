#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { emptyStore, normalizeStore } = require('../lib/freemodel-endpoints');
const { selectDiscoveryKeyIds } = require('../lib/freemodel-endpoint-discovery');
const { loadJsonWithBackup, saveJsonDurable } = require('../lib/durable-json');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const ENV_FILE = process.env.BOT_ENV_FILE || '/etc/codex-topics-telegram-bot.env';
const STORE_FILE = process.env.ENDPOINT_STORE_FILE || path.join(DATA_DIR, 'freemodel-endpoint-capabilities.json');
const STATE_FILE = process.env.DISCOVERY_STATE_FILE || path.join(DATA_DIR, 'freemodel-endpoint-discovery-state.json');
const BATCH_SIZE = Math.max(1, Number(process.env.DISCOVERY_BATCH_SIZE || 8));
const MAX_ACTIVE_JOBS = Math.max(0, Number(process.env.DISCOVERY_MAX_ACTIVE_JOBS || 2));
const DRY_RUN = ['1', 'true', 'yes', 'on'].includes(String(process.env.DISCOVERY_DRY_RUN || '').toLowerCase());
const MATRIX = path.join(ROOT, 'tools', 'freemodel-endpoint-matrix.js');
const IMPORTER = path.join(ROOT, 'tools', 'import-freemodel-endpoint-audit.js');

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!match) continue;
    out[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}
function split(value) {
  return String(value || '').split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
}
function health() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:18089/healthz', { timeout: 2500 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function safeRun(command, args, env, timeout) {
  const result = spawnSync(command, args, {
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    signal: result.signal || '',
    error: result.error ? String(result.error.message || result.error) : '',
    stdout: String(result.stdout || '').slice(-8000),
    stderr: String(result.stderr || '').slice(-8000)
  };
}
async function main() {
  const currentHealth = await health();
  const app = currentHealth && currentHealth.app || {};
  if (!currentHealth || currentHealth.ready !== true) {
    console.log(JSON.stringify({ skipped: true, reason: 'bot_not_ready' }));
    return;
  }
  if (Number(app.activeJobs || 0) > MAX_ACTIVE_JOBS || Number(app.probesInUse || 0) > 0 || Number(app.probeWaiters || 0) > 0) {
    console.log(JSON.stringify({ skipped: true, reason: 'bot_busy', activeJobs: Number(app.activeJobs || 0), probesInUse: Number(app.probesInUse || 0), probeWaiters: Number(app.probeWaiters || 0) }));
    return;
  }
  const envFile = loadEnv(ENV_FILE);
  const keys = [...new Set([
    envFile.FREEMODEL_CLAUDE_CODE_API_KEY,
    ...split(envFile.FREEMODEL_CLAUDE_FALLBACK_API_KEYS),
    ...split(envFile.FREEMODEL_CLAUDE_PRIORITY_API_KEYS)
  ].filter(Boolean))];
  const store = normalizeStore(loadJsonWithBackup(STORE_FILE, emptyStore(), { log: () => {} }));
  const state = loadJsonWithBackup(STATE_FILE, { version: 1, updatedAt: 0, keys: {} }, { log: () => {} });
  const jobs = loadJsonWithBackup(path.join(DATA_DIR, 'jobs.json'), {}, { log: () => {} });
  const excludedKeyIds = new Set();
  for (const record of Object.values(jobs || {})) {
    if (!record || !['starting', 'running'].includes(String(record.status || ''))) continue;
    const item = record.item && typeof record.item === 'object' ? record.item : {};
    const apiKey = String(record.routeApiKey || item.routeApiKey || '');
    if (apiKey) excludedKeyIds.add(require('../lib/freemodel-endpoints').keyId(apiKey));
  }
  const selected = selectDiscoveryKeyIds(store, keys, state, {
    batchSize: BATCH_SIZE,
    excludeKeyIds: [...excludedKeyIds]
  });
  if (!selected.length) {
    console.log(JSON.stringify({ skipped: true, reason: 'capabilities_fresh', configuredKeys: keys.length }));
    return;
  }
  if (DRY_RUN) {
    console.log(JSON.stringify({ dryRun: true, configuredKeys: keys.length, excludedActiveKeyIds: excludedKeyIds.size, batchSize: selected.length, selected }, null, 2));
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  const report = path.join(DATA_DIR, `freemodel-endpoint-discovery-${stamp}.json`);
  const childEnv = {
    ...process.env,
    AUDIT_OUT: report,
    AUDIT_KEY_IDS: selected.map((row) => row.id).join(','),
    AUDIT_ENDPOINTS: 'anthropic:api-cc,anthropic:cc-t2,openai:vip-sg,openai:api-t2-sg',
    CLAUDE_CONCURRENCY: '1',
    HTTP_CONCURRENCY: '2',
    CLAUDE_TIMEOUT_MS: '20000',
    HTTP_TIMEOUT_MS: '12000',
    SAMPLE_PRIORITY: '0',
    SAMPLE_ORDINARY: '0'
  };
  const audit = safeRun(process.execPath, [MATRIX], childEnv, 12 * 60 * 1000);
  const now = Date.now();
  state.version = 1;
  state.updatedAt = now;
  if (!state.keys || typeof state.keys !== 'object') state.keys = {};
  for (const row of selected) {
    state.keys[row.id] = {
      lastAttemptAt: now,
      lastResult: audit.ok ? 'completed' : 'failed',
      unknownAtSelection: row.unknown
    };
  }
  saveJsonDurable(STATE_FILE, state, { backup: true });
  fs.chmodSync(STATE_FILE, 0o600);
  fs.chmodSync(`${STATE_FILE}.bak`, 0o600);
  if (!audit.ok) {
    console.error(JSON.stringify({ ok: false, stage: 'audit', status: audit.status, signal: audit.signal, error: audit.error, stderr: audit.stderr.replace(/fe_oa_[A-Za-z0-9_.-]+/g, 'fe_oa_…') }));
    process.exitCode = 1;
    return;
  }
  const imported = safeRun(process.execPath, [IMPORTER, report], process.env, 60 * 1000);
  if (!imported.ok) {
    console.error(JSON.stringify({ ok: false, stage: 'import', status: imported.status, signal: imported.signal, error: imported.error, stderr: imported.stderr.replace(/fe_oa_[A-Za-z0-9_.-]+/g, 'fe_oa_…') }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ ok: true, report: path.basename(report), batchSize: selected.length, selectedIds: selected.map((row) => row.id), audit: JSON.parse(audit.stdout || '{}'), imported: JSON.parse(imported.stdout || '{}') }, null, 2));
}
main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error && error.message || error) }));
  process.exit(1);
});
