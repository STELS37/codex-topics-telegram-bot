#!/usr/bin/env node
const { execSync } = require('child_process');
const fs = require('fs');

const MAP = process.env.OPUS_PROXY_POOL_FILE || '/etc/codex-topics-telegram-bot.opus-pool.json';
const DATA_DIR = process.env.DATA_DIR || '/opt/codex-topics-telegram-bot/data';
const FAIL = process.argv.includes('--fail');

function readJson(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return fallback; }
}

function keyId(key) {
  return String(key || '').trim().slice(-12);
}

function parseStringList(value) {
  return String(value || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function readProcessEnv(pid) {
  const env = {};
  const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  for (const item of raw.split('\0')) {
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    env[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return env;
}

function claudeKeysFromEnv(env) {
  const keys = [
    env.FREEMODEL_CLAUDE_CODE_API_KEY || env.ANTHROPIC_API_KEY || '',
    ...parseStringList(env.FREEMODEL_CLAUDE_FALLBACK_API_KEYS),
    ...parseStringList(env.FREEMODEL_CLAUDE_PRIORITY_API_KEYS)
  ];
  return [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))];
}

function duplicateCount(values) {
  const seen = new Set();
  const dup = new Set();
  for (const v of values.filter(Boolean)) {
    if (seen.has(v)) dup.add(v);
    else seen.add(v);
  }
  return dup.size;
}

function main() {
  const pid = execSync('systemctl show codex-topics-telegram-bot.service -p MainPID --value').toString().trim();
  const env = readProcessEnv(pid);
  const envKeys = claudeKeysFromEnv(env);
  const envIds = new Set(envKeys.map(keyId));
  const map = readJson(MAP, { routes: [] });
  const routes = Array.isArray(map.routes) ? map.routes : [];
  const blacklist = readJson(`${DATA_DIR}/key-blacklist.json`, {});
  const health = readJson(`${DATA_DIR}/route-health.json`, {});
  const success = readJson(`${DATA_DIR}/claude-key-success.json`, {});
  const now = Date.now();

  const routeIds = routes.map((r) => keyId(r && r.key));
  const missingFields = routes.filter((r) => !r || !r.key || !r.ip || !r.endpoint || r.endpoint === 'DIRECT').length;
  const blacklisted = routes.filter((r) => blacklist[keyId(r && r.key)]).length;
  const activeBad = routes.filter((r) => {
    const h = health[keyId(r && r.key)];
    return h && Number(h.coolUntil || 0) > now && ['dead', 'invalid', 'rate_limit'].includes(String(h.kind || ''));
  }).length;
  const unknownKeys = routes.filter((r) => !envIds.has(keyId(r && r.key))).length;
  const duplicateKeys = duplicateCount(routeIds);
  const duplicateIps = duplicateCount(routes.map((r) => r && r.ip));
  const duplicateEndpoints = duplicateCount(routes.map((r) => r && r.endpoint));
  const successIds = Object.keys(success);
  const green = successIds.filter((id) => envIds.has(id)
    && !blacklist[id]
    && !(health[id] && Number(health[id].coolUntil || 0) > now && ['dead', 'invalid', 'rate_limit'].includes(String(health[id].kind || ''))));
  const routeIdSet = new Set(routeIds);
  const greenInMap = green.filter((id) => routeIdSet.has(id)).length;

  const hardErrors = [];
  if (!routes.length) hardErrors.push('empty_map');
  if (missingFields) hardErrors.push(`missing_fields=${missingFields}`);
  if (blacklisted) hardErrors.push(`blacklisted=${blacklisted}`);
  if (activeBad) hardErrors.push(`active_bad_health=${activeBad}`);
  if (unknownKeys) hardErrors.push(`unknown_keys=${unknownKeys}`);
  if (duplicateKeys) hardErrors.push(`duplicate_keys=${duplicateKeys}`);
  if (duplicateIps) hardErrors.push(`duplicate_ips=${duplicateIps}`);
  if (duplicateEndpoints) hardErrors.push(`duplicate_endpoints=${duplicateEndpoints}`);

  console.log(`map=${MAP}`);
  console.log(`routes=${routes.length} env_keys=${envKeys.length} generated_at=${map.generated_at || ''} sanitized_at=${map.sanitized_at || ''}`);
  console.log(`hard: missing_fields=${missingFields} blacklisted=${blacklisted} active_bad_health=${activeBad} unknown_keys=${unknownKeys} duplicate_keys=${duplicateKeys} duplicate_ips=${duplicateIps} duplicate_endpoints=${duplicateEndpoints}`);
  console.log(`green_overlap=${greenInMap}/${green.length} recent_success_total=${successIds.length}`);
  console.log(hardErrors.length ? `verdict=FAIL ${hardErrors.join(' ')}` : 'verdict=OK');
  if (FAIL && hardErrors.length) process.exit(1);
}

main();
