#!/usr/bin/env node
/*
 * recheck-unique-proxies.js — one-shot key health recheck where EACH key is probed
 * through its OWN unique live proxy (distinct exit IP), so a key is never left
 * dead/limited just because a SHARED test IP was bad or IP-rate-limited.
 *
 * Faithful to bot.js probeClaudeRoute(): same `claude -p "Reply exactly OK"` CLI,
 * same stream-json parsing, same error classifier. It does NOT import bot.js (which
 * would start polling) and does NOT mutate the bot's state files on its own — it only
 * probes and writes a report + a revive list. Applying revivals is a separate `--apply`
 * step, meant to run during the brief bot restart window (no file-write race).
 *
 * Recheck semantics are NON-DESTRUCTIVE: a key that answers OK is revived (its health
 * entry is dropped / it is removed from the blacklist). A key that fails is only
 * reported — we never add new penalties or push a key toward ЧС on a recheck.
 *
 * Usage:
 *   node recheck-unique-proxies.js                 # probe ALL pool keys, write report
 *   node recheck-unique-proxies.js --sample        # ~2 keys per status bucket (dry run)
 *   node recheck-unique-proxies.js --max 5         # probe only first N keys
 *   node recheck-unique-proxies.js --apply FILE    # apply revive list to state files
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

const ENV_FILE = process.env.BOT_ENV_FILE || '/etc/codex-topics-telegram-bot.env';
const PROJECT = '/opt/codex-topics-telegram-bot';

// ---- parse env file (KEY=VALUE; values may contain spaces/commas; strip quotes) ----
function loadEnvFile(file) {
  const env = {};
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return env; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}
const env = loadEnvFile(ENV_FILE);
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const splitList = (s) => String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

const CODE_BASE = trimSlash(env.FREEMODEL_CLAUDE_CODE_BASE_URL || env.ANTHROPIC_BASE_URL || 'https://cc.freemodel.dev');
const FB_BASE = trimSlash(env.FREEMODEL_CLAUDE_FALLBACK_BASE_URL || 'https://cc.freemodel.dev');
const CODE_MODEL = env.FREEMODEL_CLAUDE_CODE_MODEL || 'claude-opus-5';
const FB_MODEL = env.FREEMODEL_CLAUDE_FALLBACK_MODEL || CODE_MODEL;
const BIN = env.CLAUDE_CODE_BIN || '/usr/local/bin/claude';
const PROXY_API = trimSlash(env.LIVE_PROXY_API || 'http://127.0.0.1:18099');
const DATA_DIR = env.DATA_DIR || path.join(PROJECT, 'data');
const routeHealthFile = path.join(DATA_DIR, 'route-health.json');
const keyBlacklistFile = path.join(DATA_DIR, 'key-blacklist.json');

const CONCURRENCY = Number(process.env.RECHECK_CONCURRENCY || 10);
const TIMEOUT_MS = Number(process.env.RECHECK_TIMEOUT_MS || 75000);
const HARD_OK_CONFIRMATIONS = Math.max(1, Number(process.env.RECHECK_HARD_OK_CONFIRMATIONS || 2));

// ---- error matchers (mirror bot.js verbatim) ----
const lc = (e) => String(e || '').toLowerCase();
function isModelRateLimitError(e) {
  const l = lc(e);
  return l.includes('429') ||
    (l.includes('402') && (l.includes('usage limit') || l.includes('limit reached') || l.includes('will reset'))) ||
    l.includes('rate limit') || l.includes('usage limit') || l.includes('usage_limit') ||
    l.includes('limit reached') || l.includes('too many requests') || l.includes('quota exceeded') ||
    l.includes('resource_exhausted') || l.includes('ratelimit') || l.includes('лимит');
}
function isServerError(e) {
  const l = lc(e);
  if (isModelRateLimitError(l)) return false;
  return l.includes('server_error') || l.includes('internal server error') || l.includes('bad gateway') ||
    l.includes('service unavailable') || l.includes('gateway timeout') || l.includes('overloaded') ||
    /\b(500|502|503|504|520|521|522|523|524|529)\b/.test(l);
}
function isDeadKeyError(e) {
  const l = lc(e);
  if (l.includes('rate limit') || l.includes('usage limit') || l.includes('quota')) return false;
  return l.includes('organization has been disabled') || l.includes('account has been disabled') ||
    l.includes('account is disabled') || l.includes('organization disabled') ||
    (l.includes('403') && l.includes('disabled')) || l.includes('key has been disabled');
}
function isInvalidKeyError(e) {
  const l = lc(e);
  if (l.includes('rate limit') || l.includes('usage limit') || l.includes('quota')) return false;
  return l.includes('invalid token') || l.includes('unauthorized') || l.includes('invalid api key') ||
    l.includes('invalid x-api-key') || l.includes('invalid_api_key') || l.includes('authentication_error') ||
    l.includes('has been revoked') || l.includes('token has been revoked') || l.includes('401');
}
function isLiveProxyError(e) {
  const l = lc(e);
  return l.includes('proxy not responding') || l.includes('silent stream') ||
    (l.includes('proxy') && (l.includes('no response') || l.includes('timed out')));
}
function classifyProbeError(error, opts = {}) {
  const raw = String(error || '');
  const l = raw.toLowerCase();
  if (isInvalidKeyError(raw)) return 'invalid';
  if (isDeadKeyError(raw)) return 'dead';
  if (isModelRateLimitError(raw)) return 'rate_limit';
  if (isServerError(raw)) return 'server_error';
  if (opts.timedOut && opts.proxyUrl) return 'proxy_error';
  if (isLiveProxyError(raw)) return 'proxy_error';
  if (l.includes('econnreset') || l.includes('econnrefused') || l.includes('socket') || l.includes('tls') || l.includes('proxy')) return 'proxy_error';
  return 'error';
}

const maskKey = (k) => { const s = String(k || ''); return s.length <= 10 ? '****' : `${s.slice(0, 6)}…${s.slice(-4)}`; };
const id12 = (k) => String(k || '').slice(-12);
const trimText = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) : s; };

function healthEntriesForKeyId(routeHealth, keyId, family = '') {
  const id = id12(keyId);
  const expectedScope = family ? `freemodel:${String(family).trim().toLowerCase()}` : '';
  if (!id) return [];
  return Object.entries(routeHealth || {})
    .filter(([entryId, entry]) => {
      if (entryId === id) return true;
      if (String(entry && entry.keyId || '') !== id) return false;
      if (!expectedScope) return true;
      const scope = String(entry && entry.scope || '').trim().toLowerCase();
      if (scope) return scope === expectedScope;
      return expectedScope === 'freemodel:claude';
    })
    .map(([entryId, entry]) => ({ id: entryId, entry }));
}

// ---- single probe: faithful copy of bot.js probeClaudeRoute ----
function probe(route, proxyUrl) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    if (!route || !route.apiKey) return resolve({ ok: false, kind: 'error', error: 'missing key', durationMs: 0 });
    const cfg = path.join(os.tmpdir(), `recheck-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const settings = {
      env: { ANTHROPIC_BASE_URL: route.base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      permissions: { allow: [], deny: [] },
      apiKeyHelper: 'printf %s "$FREEMODEL_CLAUDE_CODE_API_KEY"'
    };
    try { fs.writeFileSync(cfg, JSON.stringify(settings), { mode: 0o600 }); }
    catch (err) { return resolve({ ok: false, kind: 'error', error: String(err && err.message || err), durationMs: 0 }); }
    const childEnv = {
      ...process.env,
      NO_COLOR: '1', TERM: process.env.TERM || 'xterm',
      FREEMODEL_CLAUDE_CODE_API_KEY: route.apiKey,
      ANTHROPIC_BASE_URL: route.base,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost'
    };
    if (proxyUrl) {
      childEnv.HTTPS_PROXY = proxyUrl; childEnv.HTTP_PROXY = proxyUrl; childEnv.ALL_PROXY = proxyUrl;
      childEnv.https_proxy = proxyUrl; childEnv.http_proxy = proxyUrl; childEnv.all_proxy = proxyUrl;
    }
    let child;
    try {
      const args = ['--bare', '--settings', cfg, '-p', 'Reply exactly OK', '--model', route.model, '--output-format', 'stream-json', '--verbose'];
      child = spawn(BIN, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      try { fs.unlinkSync(cfg); } catch (_) {}
      return resolve({ ok: false, kind: 'error', error: String(err && err.message || err), durationMs: Date.now() - startedAt });
    }
    let done = false, timedOut = false, stdout = '', stderr = '', lineBuf = '', success = false, eventError = '';
    const finish = (p) => { if (done) return; done = true; clearTimeout(timer); try { fs.unlinkSync(cfg); } catch (_) {} resolve({ ...p, durationMs: Date.now() - startedAt }); };
    const observe = (line) => {
      if (!line || !line.trim()) return;
      let ev; try { ev = JSON.parse(line); } catch (_) { return; }
      if (ev.type === 'result') {
        if (ev.is_error || ev.error) eventError = String(ev.result || (ev.error && (ev.error.message || ev.error)) || ev.message || eventError || 'error result');
        else if (ev.subtype === 'success' && String(ev.result || '').trim()) success = true;
      }
      if (ev.type === 'system' && ev.subtype === 'api_retry' && ev.error_status) {
        eventError = `API Error: ${ev.error_status} ${ev.error || 'provider retry'}`;
        try { child.kill('SIGTERM'); } catch (_) {}
      } else if (ev.type === 'error' || ev.error || ev.message) {
        eventError = ev.message || (ev.error && (ev.error.message || JSON.stringify(ev.error))) || eventError;
      }
    };
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch (_) {} setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 2000).unref(); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { const s = String(d || ''); stdout = trimText(stdout + s, 12000); lineBuf += s; const ls = lineBuf.split(/\r?\n/); lineBuf = ls.pop() || ''; for (const l of ls) observe(l); });
    child.stderr.on('data', (d) => { stderr = trimText(stderr + String(d || ''), 12000); });
    child.on('error', (err) => finish({ ok: false, kind: 'error', error: String(err && err.message || err) }));
    child.on('close', (code, signal) => {
      if (lineBuf) observe(lineBuf);
      if (success) return finish({ ok: true, kind: 'ok', error: '' });
      const raw = eventError || stderr || stdout || `claude probe exit code=${code} signal=${signal || ''}`;
      const error = timedOut ? `proxy timeout ${TIMEOUT_MS}ms` : trimText(raw, 2000);
      return finish({ ok: false, kind: classifyProbeError(error, { timedOut, proxyUrl }), error });
    });
  });
}

// ---- concurrency runner ----
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

function readJson(file, fb) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fb; } }

function isClaudeAccessRestrictionError(error) {
  const raw = String(error || '');
  const l = raw.toLowerCase();
  if (l.includes('rate limit') || l.includes('usage limit') || l.includes('quota')) return false;
  if (isDeadKeyError(raw) || isInvalidKeyError(raw)) return false;
  return l.includes('restricted to the official claude code client') ||
    l.includes('permission_denied') || l.includes('permission denied') ||
    l.includes('access denied') || l.includes('access forbidden') ||
    l.includes('forbidden') || l.includes('403');
}

function routeHoldRequiresRuntimeSuccess(entry) {
  if (!entry) return false;
  if (entry.kind === 'dead' || entry.kind === 'invalid') return true;
  if (entry.kind === 'error' && isClaudeAccessRestrictionError(entry.reason)) return true;
  return false;
}

function blacklistHoldRequiresRuntimeSuccess(entry) {
  if (!entry) return false;
  const reason = String(entry.reason || '').toLowerCase();
  return reason === 'invalid_key' || reason === 'invalid_token' ||
    reason === 'dead_key_disabled' || reason === 'limit_exhausted' ||
    reason.includes('access_403') || reason.includes('official claude code client');
}

// ---- build the full key set with correct base/model + current status ----
function buildKeys() {
  const primary = env.FREEMODEL_CLAUDE_CODE_API_KEY || env.ANTHROPIC_API_KEY || '';
  const fb = splitList(env.FREEMODEL_CLAUDE_FALLBACK_API_KEYS);
  const rh = readJson(routeHealthFile, {});
  const bl = readJson(keyBlacklistFile, {});
  const now = Date.now();
  const statusOf = (k) => {
    const i = id12(k);
    if (bl[i]) return { before: 'blacked', hardHold: blacklistHoldRequiresRuntimeSuccess(bl[i]), holdReason: bl[i].reason || '' };
    const active = healthEntriesForKeyId(rh, i, 'claude')
      .map(({ entry }) => entry)
      .filter((entry) => entry && Number(entry.coolUntil || 0) > now)
      .sort((a, b) => Number(b.coolUntil || 0) - Number(a.coolUntil || 0));
    if (!active.length) return { before: 'free', hardHold: false, holdReason: '' };
    const h = active[0];
    return {
      before: h.kind || 'error',
      hardHold: active.some(routeHoldRequiresRuntimeSuccess),
      holdReason: h.reason || ''
    };
  };
  const list = [];
  const seen = new Set();
  const add = (apiKey, base, model, label) => {
    if (!apiKey || seen.has(apiKey)) return;
    seen.add(apiKey);
    const status = statusOf(apiKey);
    list.push({ apiKey, base, model, label, before: status.before, hardHold: status.hardHold, holdReason: status.holdReason, id: id12(apiKey), preview: maskKey(apiKey) });
  };
  add(primary, CODE_BASE, CODE_MODEL, 'FreeModel Claude direct #0/primary');
  let n = 0;
  for (const k of fb) { n += 1; add(k, FB_BASE, FB_MODEL, `FreeModel Claude direct #${n}`); }
  return list;
}

// ---- apply mode: revive verified-OK keys (drop health entry / remove from ЧС) ----
function applyRevive(reviveFile) {
  const rev = readJson(reviveFile, null);
  if (!rev || !Array.isArray(rev.revive)) { console.error(`bad revive file: ${reviveFile}`); process.exit(2); }
  const rh = readJson(routeHealthFile, {});
  const bl = readJson(keyBlacklistFile, {});
  let droppedHealth = 0, unblacklisted = 0, skippedHard = 0;
  for (const r of rev.revive) {
    const i = r.id;
    const family = String(r.family || 'claude').trim().toLowerCase() || 'claude';
    const allowHardRevive = Boolean(r.hardOkConfirmed);
    const healthEntries = healthEntriesForKeyId(rh, i, family);
    if (!allowHardRevive && (healthEntries.some(({ entry }) => routeHoldRequiresRuntimeSuccess(entry)) || blacklistHoldRequiresRuntimeSuccess(bl[i]))) {
      skippedHard += 1;
      continue;
    }
    for (const { id: healthId } of healthEntries) {
      delete rh[healthId];
      droppedHealth += 1;
    }
    if (bl[i]) { delete bl[i]; unblacklisted += 1; }
  }
  fs.writeFileSync(routeHealthFile, JSON.stringify(rh, null, 0));
  fs.writeFileSync(keyBlacklistFile, JSON.stringify(bl, null, 0));
  console.log(`APPLIED: requested ${rev.revive.length} revivals → dropped ${droppedHealth} health holds, removed ${unblacklisted} from ЧС, skippedHard=${skippedHard}`);
}

async function leaseProxies() {
  const res = await fetch(`${PROXY_API}/live.json`, { signal: AbortSignal.timeout(8000) });
  const arr = await res.json();
  return (Array.isArray(arr) ? arr : []).map((x) => x && x.proxy ? { proxy: x.proxy, ip: x.ip, label: x.label } : null).filter(Boolean);
}

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

async function main() {
  const argv = process.argv.slice(2);
  const applyIdx = argv.indexOf('--apply');
  if (applyIdx >= 0) return applyRevive(argv[applyIdx + 1]);

  let keys = buildKeys();
  const sample = argv.includes('--sample');
  const heal = argv.includes('--heal');
  const maxIdx = argv.indexOf('--max');
  // Recovery mode: only re-test keys that are NOT currently usable (held or in ЧС).
  // Free keys are already in rotation — no need to spend a probe/proxy on them.
  if (heal) keys = keys.filter((k) => k.before !== 'free');
  if (sample) {
    const buckets = {};
    for (const k of keys) { (buckets[k.before] = buckets[k.before] || []).push(k); }
    keys = Object.values(buckets).flatMap((arr) => arr.slice(0, 2));
  }
  if (maxIdx >= 0) keys = keys.slice(0, Number(argv[maxIdx + 1]) || 5);

  const proxies = shuffle(await leaseProxies());
  if (proxies.length < keys.length) {
    console.error(`WARN: only ${proxies.length} proxies for ${keys.length} keys — some proxies will repeat`);
  }
  const before = {};
  for (const k of keys) before[k.before] = (before[k.before] || 0) + 1;
  console.log(`recheck-unique-proxies: ${keys.length} keys, ${proxies.length} unique proxies, concurrency=${CONCURRENCY}`);
  console.log(`BEFORE: ${JSON.stringify(before)}`);

  let completed = 0;
  const results = await mapLimit(keys, CONCURRENCY, async (k, idx) => {
    const px = proxies[idx % proxies.length];
    const r = await probe(k, px.proxy);
    completed += 1;
    const tag = r.ok ? 'OK' : r.kind;
    process.stdout.write(`[${completed}/${keys.length}] ${k.preview} via ${px.ip} (${px.label}) → ${tag} ${r.durationMs}ms${r.ok ? '' : '  ' + trimText(String(r.error || '').replace(/\s+/g, ' '), 120)}\n`);
    return { ...k, proxyIp: px.ip, proxyLabel: px.label, kind: r.ok ? 'ok' : r.kind, ok: r.ok, durationMs: r.durationMs, error: r.ok ? '' : trimText(String(r.error || '').replace(/\s+/g, ' '), 300) };
  });

  // Re-probe INCONCLUSIVE verdicts (5xx / proxy) through a FRESH unique proxy: a 503 is
  // the provider being briefly down, not a verdict on the key, so we must not leave a
  // possibly-alive key undetermined. Retry until definitive or attempts exhausted.
  const INCONCLUSIVE = new Set(['server_error', 'proxy_error']);
  const RETRIES = Number(process.env.RECHECK_RETRIES || 2);
  let cursor = keys.length;
  const inconclusive = results.filter((r) => INCONCLUSIVE.has(r.kind));
  if (inconclusive.length && RETRIES > 0) {
    console.log(`\nre-probing ${inconclusive.length} inconclusive (5xx/proxy) via fresh proxies...`);
    await mapLimit(inconclusive, CONCURRENCY, async (r) => {
      for (let a = 0; a < RETRIES && INCONCLUSIVE.has(r.kind); a += 1) {
        const px = proxies[(cursor++) % proxies.length];
        const pr = await probe({ apiKey: r.apiKey, base: r.base, model: r.model }, px.proxy);
        r.kind = pr.ok ? 'ok' : pr.kind; r.ok = pr.ok; r.durationMs = pr.durationMs;
        r.proxyIp = px.ip; r.proxyLabel = px.label; r.error = pr.ok ? '' : trimText(String(pr.error || '').replace(/\s+/g, ' '), 300);
        process.stdout.write(`  retry ${r.preview} via ${px.ip} (${px.label}) → ${r.ok ? 'OK' : r.kind} ${r.durationMs}ms\n`);
      }
      return r;
    });
  }

  // Hard holds are often caused by provider-side false 401/403/access errors. A real
  // Claude CLI OK is stronger evidence, but require one extra fresh-proxy OK by default
  // before clearing ЧС/dead/invalid holds automatically.
  const hardOkCandidates = results.filter((r) => r.ok && r.before !== 'free' && r.hardHold);
  if (hardOkCandidates.length) {
    if (HARD_OK_CONFIRMATIONS <= 1) {
      for (const r of hardOkCandidates) {
        r.hardOkConfirmed = true;
        r.confirmations = 1;
      }
    } else {
      console.log(`\nconfirming ${hardOkCandidates.length} hard-hold OK candidate(s) with ${HARD_OK_CONFIRMATIONS - 1} extra probe(s)...`);
      await mapLimit(hardOkCandidates, CONCURRENCY, async (r) => {
        let confirmations = 1;
        for (let a = 1; a < HARD_OK_CONFIRMATIONS; a += 1) {
          const px = proxies[(cursor++) % proxies.length];
          const pr = await probe({ apiKey: r.apiKey, base: r.base, model: r.model }, px.proxy);
          if (!pr.ok) {
            r.kind = pr.kind;
            r.ok = false;
            r.durationMs = pr.durationMs;
            r.proxyIp = px.ip;
            r.proxyLabel = px.label;
            r.error = trimText(String(pr.error || '').replace(/\s+/g, ' '), 300);
            process.stdout.write(`  hard-confirm ${r.preview} via ${px.ip} (${px.label}) → ${r.kind} ${pr.durationMs}ms\n`);
            break;
          }
          confirmations += 1;
          r.durationMs = pr.durationMs;
          r.proxyIp = px.ip;
          r.proxyLabel = px.label;
          r.error = '';
          process.stdout.write(`  hard-confirm ${r.preview} via ${px.ip} (${px.label}) → OK ${pr.durationMs}ms (${confirmations}/${HARD_OK_CONFIRMATIONS})\n`);
        }
        if (r.ok && confirmations >= HARD_OK_CONFIRMATIONS) {
          r.hardOkConfirmed = true;
          r.confirmations = confirmations;
        } else {
          r.confirmations = confirmations;
        }
        return r;
      });
    }
  }

  const after = {};
  for (const r of results) { const s = r.ok ? 'free' : r.kind; after[s] = (after[s] || 0) + 1; }
  // revive list = keys that answered OK but were previously NOT free (held or blacklisted)
  const hardProbeOk = results.filter((r) => r.ok && r.before !== 'free' && r.hardHold);
  const hardConfirmedOk = hardProbeOk.filter((r) => r.hardOkConfirmed);
  const revive = results
    .filter((r) => r.ok && r.before !== 'free' && (!r.hardHold || r.hardOkConfirmed))
    .map((r) => ({
      id: r.id,
      family: 'claude',
      preview: r.preview,
      before: r.before,
      hardHold: Boolean(r.hardHold),
      hardOkConfirmed: Boolean(r.hardOkConfirmed),
      confirmations: r.confirmations || (r.ok ? 1 : 0)
    }));
  const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  const reportDir = path.join(PROJECT, 'data');
  const reportFile = path.join(reportDir, `recheck-report-${stamp}.json`);
  const reviveFile = path.join(reportDir, `recheck-revive-${stamp}.json`);
  const report = {
    startedAtIso: new Date().toISOString(),
    keys: keys.length, proxies: proxies.length, concurrency: CONCURRENCY,
    before, after,
    revivable: revive.length,
    hardProbeOk: hardProbeOk.length,
    hardConfirmedOk: hardConfirmedOk.length,
    hardOkConfirmationsRequired: HARD_OK_CONFIRMATIONS,
    transitions: results.map((r) => ({ preview: r.preview, label: r.label, before: r.before, hardHold: Boolean(r.hardHold), hardOkConfirmed: Boolean(r.hardOkConfirmed), confirmations: r.confirmations || (r.ok ? 1 : 0), after: r.ok ? 'free' : r.kind, proxyIp: r.proxyIp, proxyLabel: r.proxyLabel, durationMs: r.durationMs, error: r.error }))
  };
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  fs.writeFileSync(reviveFile, JSON.stringify({ revive }, null, 2));
  console.log(`\nAFTER (probe verdicts): ${JSON.stringify(after)}`);
  console.log(`REVIVABLE (held/ЧС → OK): ${revive.length}`);
  if (hardConfirmedOk.length) console.log(`HARD-HOLD CONFIRMED OK (will revive): ${hardConfirmedOk.length}`);
  if (hardProbeOk.length > hardConfirmedOk.length) console.log(`HARD-HOLD OK BUT NOT CONFIRMED/REVIVED: ${hardProbeOk.length - hardConfirmedOk.length}`);
  console.log(`report:  ${reportFile}`);
  console.log(`revive:  ${reviveFile}`);

  if (heal) {
    if (revive.length) {
      // Atomic handoff to the RUNNING bot: write a temp file then rename (so the bot can
      // never read a half-written file), then SIGHUP. Hard auth/provider blocks are
      // included only after confirmed fresh-proxy OKs. We only write the handoff when
      // there is something to revive, so no stale empty file is left.
      const pendingFile = path.join(reportDir, 'revive-pending.json');
      const tmp = `${pendingFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ revive, writtenAtIso: new Date().toISOString() }, null, 0));
      fs.renameSync(tmp, pendingFile);
      console.log(`heal: wrote ${revive.length} revivals → ${pendingFile}`);
      sighupBot();
    } else {
      console.log('heal: nothing to revive this cycle (no held/ЧС key answered OK)');
    }
  }
}

// Resolve the running bot's PID via systemd and send SIGHUP so it applies revive-pending.json.
function sighupBot() {
  let pid = 0;
  try {
    pid = Number(String(execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', 'codex-topics-telegram-bot.service']).toString()).trim());
  } catch (_) { pid = 0; }
  if (!pid) { console.error('heal: could not resolve bot MainPID — SIGHUP not sent (file will be applied on next start/HUP)'); return false; }
  try { process.kill(pid, 'SIGHUP'); console.log(`heal: sent SIGHUP to bot pid ${pid}`); return true; }
  catch (e) { console.error(`heal: SIGHUP to pid ${pid} failed: ${e && e.message}`); return false; }
}

main().catch((e) => { console.error(`fatal: ${e && e.stack || e}`); process.exit(1); });
