#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  emptyStore,
  keyId,
  mergeAuditReport,
  normalizeStore,
  reconcileSuccessfulCredentialHealth
} = require('../lib/freemodel-endpoints');
const { loadJsonWithBackup, saveJsonDurable } = require('../lib/durable-json');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = process.env.BOT_ENV_FILE || '/etc/codex-topics-telegram-bot.env';
const OUT_FILE = process.env.ENDPOINT_STORE_FILE || path.join(ROOT, 'data', 'freemodel-endpoint-capabilities.json');
const reports = process.argv.slice(2);
if (!reports.length) {
  reports.push(
    path.join(ROOT, 'data', 'freemodel-endpoint-matrix-current.json'),
    path.join(ROOT, 'data', 'freemodel-endpoint-capability-sample.json')
  );
}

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

const env = loadEnv(ENV_FILE);
const rawKeys = [...new Set([
  env.FREEMODEL_CLAUDE_CODE_API_KEY,
  ...split(env.FREEMODEL_CLAUDE_FALLBACK_API_KEYS),
  ...split(env.FREEMODEL_CLAUDE_PRIORITY_API_KEYS)
].filter(Boolean))];
const byId = new Map(rawKeys.map((key) => [keyId(key), key]));
let store = normalizeStore(loadJsonWithBackup(OUT_FILE, emptyStore(), {
  log: (message) => console.error(message)
}));
const keyBlacklistFile = path.join(ROOT, 'data', 'key-blacklist.json');
const routeHealthFile = path.join(ROOT, 'data', 'route-health.json');
let keyBlacklist = loadJsonWithBackup(keyBlacklistFile, {}, { log: (message) => console.error(message) }) || {};
let routeHealth = loadJsonWithBackup(routeHealthFile, {}, { log: (message) => console.error(message) }) || {};
const successfulKeys = new Set();
const imported = [];
for (const reportFile of reports) {
  if (!fs.existsSync(reportFile)) continue;
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  store = mergeAuditReport(store, report, {
    resolveKey: (id) => byId.get(id) || ''
  });
  for (const row of report.rows || []) {
    if (!row || !row.ok) continue;
    const apiKey = byId.get(String(row.keyId || '')) || '';
    if (apiKey) successfulKeys.add(apiKey);
  }
  imported.push(path.basename(reportFile));
}
saveJsonDurable(OUT_FILE, store, { backup: true });
fs.chmodSync(OUT_FILE, 0o600);
fs.chmodSync(`${OUT_FILE}.bak`, 0o600);
const healed = reconcileSuccessfulCredentialHealth(keyBlacklist, routeHealth, [...successfulKeys]);
keyBlacklist = healed.keyBlacklist;
routeHealth = healed.routeHealth;
if (healed.blacklistRemoved || healed.globalHealthRemoved) {
  saveJsonDurable(keyBlacklistFile, keyBlacklist, { backup: true });
  saveJsonDurable(routeHealthFile, routeHealth, { backup: true });
  fs.chmodSync(keyBlacklistFile, 0o600);
  fs.chmodSync(`${keyBlacklistFile}.bak`, 0o600);
  fs.chmodSync(routeHealthFile, 0o600);
  fs.chmodSync(`${routeHealthFile}.bak`, 0o600);
}
const endpointRecords = Object.values(store.keys || {}).reduce(
  (sum, record) => sum + Object.keys(record && record.endpoints || {}).length,
  0
);
console.log(JSON.stringify({
  out: OUT_FILE,
  imported,
  configuredKeyCount: rawKeys.length,
  storedKeyIds: Object.keys(store.keys || {}).length,
  endpointRecords,
  rawKeysPersisted: rawKeys.some((key) => JSON.stringify(store).includes(key)),
  successfulKeys: successfulKeys.size,
  blacklistRemoved: healed.blacklistRemoved,
  globalHealthRemoved: healed.globalHealthRemoved
}, null, 2));
