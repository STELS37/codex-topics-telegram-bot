#!/usr/bin/env node
// Parallel Opus-eligibility tester for the FULL live IP pool.
// FreeModel rule: 1 egress IP = 1 key in the moment -> Opus throughput is bounded by the
// number of DISTINCT egress IPs we route through, NOT by key count. The old assign-opus
// only probed ~21 curated nodes sequentially; this tests ALL live IPs concurrently
// (distinct key per concurrent probe), and writes a sticky key<->IP map of every IP that
// answers Opus OK. Memory-bounded concurrency (each real `claude` client is heavy).
const { execFile, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const LIVE = process.env.LIVE_API || 'http://127.0.0.1:18099/live.json';
const OUT = process.env.OUT || '/etc/codex-topics-telegram-bot.opus-pool.json';
const DATA_DIR = process.env.DATA_DIR || '/opt/codex-topics-telegram-bot/data';
const CONC = Number(process.env.CONC || 3);
const SAMPLE = Number(process.env.SAMPLE || 0);   // 0 = all
const TIMEOUT = Number(process.env.TIMEOUT || 45);
const RETRY = Number(process.env.RETRY || 2);
const CFG = '/tmp/opus-pool-probe-settings.json';
const OFFICIAL_CLAUDE_BIN = '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
const MAP_COLLAPSE_MIN_OLD_ROUTES = Math.max(1, Number(process.env.MAP_COLLAPSE_MIN_OLD_ROUTES || 4));
const MAP_COLLAPSE_MIN_RATIO = Math.max(0, Math.min(1, Number(process.env.MAP_COLLAPSE_MIN_RATIO || 0.5)));
const MAP_COLLAPSE_MAX_OLD_AGE_MS = Math.max(0, Number(process.env.MAP_COLLAPSE_MAX_OLD_AGE_MS || 12 * 60 * 60 * 1000));

function ensureProbeConfig() {
  fs.writeFileSync(CFG, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://cc.freemodel.dev', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, permissions: { allow: [], deny: [] }, apiKeyHelper: 'printf %s "$FREEMODEL_CLAUDE_CODE_API_KEY"' }));
}

function readJson(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return fallback; }
}

function keyId(key) {
  return String(key || '').trim().slice(-12);
}

function keyMasked(key) {
  const s = String(key || '');
  return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : '****';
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

function keyIsCoolingBad(key, health, now) {
  const h = health[keyId(key)];
  if (!h || Number(h.coolUntil || 0) <= now) return false;
  return ['dead', 'invalid', 'rate_limit'].includes(String(h.kind || ''));
}

function orderedUsableKeys(rawKeys) {
  const blacklist = readJson(`${DATA_DIR}/key-blacklist.json`, {});
  const health = readJson(`${DATA_DIR}/route-health.json`, {});
  const success = readJson(`${DATA_DIR}/claude-key-success.json`, {});
  const now = Date.now();
  const excluded = { blacklist: 0, coolingBad: 0 };
  const keys = [];
  for (const key of rawKeys) {
    const id = keyId(key);
    if (!id) continue;
    if (blacklist[id]) { excluded.blacklist += 1; continue; }
    if (keyIsCoolingBad(key, health, now)) { excluded.coolingBad += 1; continue; }
    keys.push(key);
  }
  keys.sort((a, b) => {
    const sa = Number(success[keyId(a)] && success[keyId(a)].lastOkAt || 0);
    const sb = Number(success[keyId(b)] && success[keyId(b)].lastOkAt || 0);
    if (sb !== sa) return sb - sa;
    return rawKeys.indexOf(a) - rawKeys.indexOf(b);
  });
  return { keys, excluded };
}

function classifyProbeFailure(error, stdout, stderr) {
  const text = `${String(stdout || '')}\n${String(stderr || '')}\n${String(error && error.message || '')}`.toLowerCase();
  if ((error && (error.killed || error.signal)) || /timed?\s*out|timeout/.test(text)) return 'timeout';
  if (/\b(?:500|502|503|504)\b|server[_ -]?error|overloaded/.test(text)) return 'server_error';
  if (/\b429\b|rate[_ -]?limit|usage limit|quota/.test(text)) return 'rate_limit';
  if (/\b(?:401|403)\b|unauthorized|forbidden|official claude code client|authentication/.test(text)) return 'access';
  if (/proxy|econn|connection refused|connection reset|socket|tls|certificate|dns|resolve host/.test(text)) return 'proxy_error';
  if (/subtype[^\n]*success/.test(text)) return 'empty_success';
  return 'error';
}

function buildProbeProcess(px, key, baseEnv = process.env) {
  const env = {
    ...baseEnv,
    HOME: baseEnv.HOME || '/root',
    FREEMODEL_CLAUDE_CODE_API_KEY: key,
    HTTPS_PROXY: px,
    HTTP_PROXY: px,
    ALL_PROXY: px,
    NO_PROXY: '127.0.0.1,localhost'
  };
  for (const name of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX'
  ]) delete env[name];
  return {
    file: baseEnv.OPUS_POOL_CLAUDE_BIN || OFFICIAL_CLAUDE_BIN,
    args: ['--bare', '--settings', CFG, '-p', 'say OK', '--model', 'claude-opus-5', '--output-format', 'stream-json', '--verbose'],
    options: { env, timeout: TIMEOUT * 1000, maxBuffer: 8 * 1024 * 1024 }
  };
}

function probe(px, key) {
  return new Promise((res) => {
    const startedAt = Date.now();
    const command = buildProbeProcess(px, key);
    execFile(command.file, command.args, command.options,
      (error, stdout, stderr) => {
        const ok = String(stdout || '').includes('"subtype":"success"');
        res({ ok, key, kind: ok ? 'ok' : classifyProbeFailure(error, stdout, stderr), durationMs: Date.now() - startedAt });
      });
  });
}

function atomicWriteJson(file, value) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}

function liveRouteForOld(route, liveByIp, usableKeys) {
  if (!route || !route.ip || !route.key || !usableKeys.has(route.key)) return null;
  const live = liveByIp.get(route.ip);
  if (!live) return null;
  return {
    ...route,
    endpoint: live.proxy,
    node: route.node || live.label || `ip-${route.ip}`,
    label: route.label || `FreeModel Opus @ ${live.label || ''}/${route.ip}`
  };
}

function preservableOldRoutes(oldMap, live, keys) {
  const liveByIp = new Map(live.map((route) => [route.ip, route]));
  const usableKeys = new Set(keys);
  const seenIps = new Set();
  const seenKeys = new Set();
  const routes = [];
  for (const raw of Array.isArray(oldMap && oldMap.routes) ? oldMap.routes : []) {
    const route = liveRouteForOld(raw, liveByIp, usableKeys);
    if (!route || seenIps.has(route.ip) || seenKeys.has(route.key)) continue;
    seenIps.add(route.ip);
    seenKeys.add(route.key);
    routes.push(route);
  }
  return routes;
}

function mapUpdateDecision(oldMap, oldRoutes, candidateRoutes, now = Date.now(), options = {}) {
  const minOldRoutes = Math.max(1, Number(options.minOldRoutes ?? MAP_COLLAPSE_MIN_OLD_ROUTES));
  const minRatio = Math.max(0, Math.min(1, Number(options.minRatio ?? MAP_COLLAPSE_MIN_RATIO)));
  const maxOldAgeMs = Math.max(0, Number(options.maxOldAgeMs ?? MAP_COLLAPSE_MAX_OLD_AGE_MS));
  const oldCount = oldRoutes.length;
  const candidateCount = candidateRoutes.length;
  const oldAt = Date.parse(String(oldMap && (oldMap.last_full_rebuild_at || oldMap.generated_at) || '')) || 0;
  const oldAgeMs = oldAt ? Math.max(0, now - oldAt) : Number.POSITIVE_INFINITY;
  const ratio = oldCount ? candidateCount / oldCount : 1;
  if (!candidateCount) return { write: false, reason: 'zero_candidate', oldCount, candidateCount, ratio, oldAgeMs };
  if (oldCount < minOldRoutes) return { write: true, reason: 'small_old_map', oldCount, candidateCount, ratio, oldAgeMs };
  if (maxOldAgeMs && oldAgeMs > maxOldAgeMs) return { write: true, reason: 'old_map_stale', oldCount, candidateCount, ratio, oldAgeMs };
  if (candidateCount < oldCount && ratio < minRatio) {
    return { write: false, reason: 'collapse_guard', oldCount, candidateCount, ratio, oldAgeMs };
  }
  return { write: true, reason: 'candidate_accepted', oldCount, candidateCount, ratio, oldAgeMs };
}

async function mapLimit(items, concurrency, worker) {
  let index = 0;
  const result = [];
  async function run() {
    while (index < items.length) {
      const current = index++;
      result[current] = await worker(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, run));
  return result;
}

async function main() {
  ensureProbeConfig();
  const pid = execSync('systemctl show codex-topics-telegram-bot.service -p MainPID --value').toString().trim();
  const rawKeys = claudeKeysFromEnv(readProcessEnv(pid));
  const { keys, excluded } = orderedUsableKeys(rawKeys);
  if (!keys.length) {
    console.log(`NO usable keys -> NOT overwriting map (raw=${rawKeys.length} blacklist=${excluded.blacklist} cooling_bad=${excluded.coolingBad})`);
    process.exit(2);
  }
  let live = JSON.parse(execSync(`curl -s --max-time 10 ${LIVE}`).toString()).filter(x => x && x.proxy && x.ip);
  // unique by egress ip
  const seen = new Set(); live = live.filter(x => !seen.has(x.ip) && seen.add(x.ip));
  if (SAMPLE > 0) live = live.slice(0, SAMPLE);
  const oldMap = readJson(OUT, {});
  const oldRoutes = preservableOldRoutes(oldMap, live, keys);
  console.log(`[${new Date().toISOString()}] keys=${keys.length}/${rawKeys.length} excluded_blacklist=${excluded.blacklist} excluded_cooling_bad=${excluded.coolingBad} distinct_ips=${live.length} old_usable_routes=${oldRoutes.length} conc=${CONC} timeout=${TIMEOUT}s out=${OUT}`);

  const outcomes = {};
  const durations = [];
  const working = [];
  const usedKeys = new Set();
  const pinnedKeys = new Set(oldRoutes.map((route) => route.key));
  const pinnedIps = new Set(oldRoutes.map((route) => route.ip));
  const record = (result) => {
    outcomes[result.kind] = (outcomes[result.kind] || 0) + 1;
    durations.push(result.durationMs || 0);
  };

  // Verify the established key<->IP pairs first. This is the actual stickiness
  // contract: a rebuild must not randomly move a known key to another egress IP.
  await mapLimit(oldRoutes, CONC, async (route) => {
    let hit = null;
    for (let attempt = 0; !hit && attempt <= RETRY; attempt += 1) {
      const result = await probe(route.endpoint, route.key);
      record(result);
      if (result.ok) hit = result;
    }
    if (hit) {
      usedKeys.add(route.key);
      working.push({ ...route, last_verified_at: new Date().toISOString() });
    }
  });

  // New IPs receive only keys that were not pinned in the old map. A key is
  // reserved while its probe is in flight so two workers can never test it
  // concurrently through different IPs.
  const availableKeys = keys.filter((key) => !pinnedKeys.has(key));
  const inFlightKeys = new Set();
  const newLive = live.filter((route) => !pinnedIps.has(route.ip));
  let completedNew = 0;
  await mapLimit(newLive, CONC, async (route, routeIndex) => {
    let hit = null;
    let attempts = 0;
    for (let offset = 0; !hit && attempts <= RETRY && offset < availableKeys.length; offset += 1) {
      const key = availableKeys[(routeIndex + offset) % availableKeys.length];
      if (usedKeys.has(key) || inFlightKeys.has(key)) continue;
      inFlightKeys.add(key);
      attempts += 1;
      const result = await probe(route.proxy, key);
      inFlightKeys.delete(key);
      record(result);
      if (result.ok && !usedKeys.has(key)) hit = result;
    }
    if (hit) {
      usedKeys.add(hit.key);
      working.push({ ...route, key: hit.key, last_verified_at: new Date().toISOString() });
    }
    completedNew += 1;
    if (completedNew % 20 === 0) console.log(`  progress new=${completedNew}/${newLive.length} ok=${working.length} outcomes=${JSON.stringify(outcomes)}`);
  });

  // assign 1 key <-> 1 working IP (bounded by key count)
  const routes = [];
  for (let i = 0; i < working.length && i < keys.length; i++) {
    const f = working[i];
    routes.push({
      node: f.node || f.label || `ip-${i}`,
      ip: f.ip,
      endpoint: f.endpoint || f.proxy,
      key: f.key,
      label: f.label && String(f.label).startsWith('FreeModel Opus @') ? f.label : `FreeModel Opus @ ${f.label || ''}/${f.ip}`,
      last_verified_at: f.last_verified_at || new Date().toISOString()
    });
  }
  const decision = mapUpdateDecision(oldMap, oldRoutes, routes);
  const sortedDurations = durations.filter(Number.isFinite).sort((a, b) => a - b);
  const p50 = sortedDurations.length ? sortedDurations[Math.floor(sortedDurations.length * 0.5)] : 0;
  const p95 = sortedDurations.length ? sortedDurations[Math.min(sortedDurations.length - 1, Math.floor(sortedDurations.length * 0.95))] : 0;
  if (!decision.write) {
    console.warn(`[${new Date().toISOString()}] PROTECT old map reason=${decision.reason} old_usable=${decision.oldCount} candidate=${decision.candidateCount} ratio=${decision.ratio.toFixed(3)} old_age_ms=${Math.round(decision.oldAgeMs)} outcomes=${JSON.stringify(outcomes)} probe_p50_ms=${p50} probe_p95_ms=${p95}`);
    process.exitCode = 2;
    return;
  }
  try { if (fs.existsSync(OUT)) fs.copyFileSync(OUT, `${OUT}.bak-${Date.now()}`); } catch (_) {}
  const generatedAt = new Date().toISOString();
  atomicWriteJson(OUT, {
    generated_at: generatedAt,
    last_full_rebuild_at: generatedAt,
    sticky: true,
    parallel: true,
    probe_summary: {
      live_ips: live.length,
      old_usable_routes: oldRoutes.length,
      pinned_keys: pinnedKeys.size,
      candidate_routes: routes.length,
      outcomes,
      probe_p50_ms: p50,
      probe_p95_ms: p95
    },
    routes
  });
  console.log(`[${new Date().toISOString()}] DONE working_ips=${working.length} routes_written=${routes.length} old_usable=${oldRoutes.length} decision=${decision.reason} outcomes=${JSON.stringify(outcomes)} probe_p50_ms=${p50} probe_p95_ms=${p95} first_key=${keyMasked(routes[0] && routes[0].key)} -> ${OUT}`);
}

module.exports = {
  buildProbeProcess,
  classifyProbeFailure,
  mapUpdateDecision,
  preservableOldRoutes
};

if (require.main === module) {
  main().catch((error) => {
    console.error(`opus pool rebuild failed: ${error && error.stack || error}`);
    process.exit(1);
  });
}
