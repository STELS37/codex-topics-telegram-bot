#!/usr/bin/env node
'use strict';

// Non-destructive targeted audit for the model-specific FreeModel endpoints.
// It prints only key tails and status classes; key material never enters the report.
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ENV_FILE = process.env.BOT_ENV_FILE || '/etc/codex-topics-telegram-bot.env';
const OUT_FILE = process.env.AUDIT_OUT || `/opt/codex-topics-telegram-bot/data/targeted-audit-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}.json`;
const CONCURRENCY = Math.max(1, Number(process.env.AUDIT_CONCURRENCY || 8));
const TIMEOUT_MS = Math.max(5000, Number(process.env.AUDIT_TIMEOUT_MS || 30000));
const split = (s) => String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const loadEnv = (file) => {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
};
const env = loadEnv(ENV_FILE);
const keys = [...new Set([
  env.FREEMODEL_CLAUDE_CODE_API_KEY,
  ...split(env.FREEMODEL_CLAUDE_FALLBACK_API_KEYS),
  ...split(env.FREEMODEL_CLAUDE_PRIORITY_API_KEYS)
].filter(Boolean))];
const priority = [...new Set(split(env.FREEMODEL_CLAUDE_PRIORITY_API_KEYS))];
const keyTail = (key) => `…${String(key || '').slice(-4)}`;
const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');
const json = (value) => { try { return JSON.parse(value); } catch (_) { return null; } };
const classify = (status, body, error) => {
  const text = `${error || ''} ${body || ''}`.toLowerCase();
  if (error) return 'network_error';
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'invalid';
  if (status === 402 || status === 429 || text.includes('usage limit') || text.includes('rate limit')) return 'rate_limit';
  if (status === 403 && text.includes('disabled')) return 'dead';
  if (status === 403) return 'access';
  if (status >= 500) return 'server_error';
  return `http_${status || 0}`;
};
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) { const i = cursor++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.text();
  return { status: res.status, body: body.slice(0, 2000) };
}
function curlJson(url, key, proxy = '') {
  return new Promise((resolve) => {
    const args = ['--silent', '--show-error', '--max-time', String(Math.ceil(TIMEOUT_MS / 1000)), '--noproxy', ''];
    if (proxy) args.push('--proxy', proxy);
    args.push('-H', 'content-type: application/json', '-H', `Authorization: Bearer ${key}`, '-d', JSON.stringify({
      model: env.FREEMODEL_GPT_MODEL || 'gpt-5.6-sol', input: 'Reply exactly OK', max_output_tokens: 16, stream: false
    }), '-w', '\n%{http_code}', url);
    execFile('curl', args, { timeout: TIMEOUT_MS + 5000, maxBuffer: 100000 }, (error, stdout, stderr) => {
      const lines = String(stdout || '').trimEnd().split(/\n/);
      const status = Number(lines.pop() || 0) || 0;
      resolve({ status, body: lines.join('\n').slice(0, 2000), error: error ? String(stderr || error.message || 'curl') : '' });
    });
  });
}
async function probeModels(key) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const r = await fetchJson('https://api.freemodel.dev/v1/models', { headers: { authorization: `Bearer ${key}` } });
      const kind = classify(r.status, r.body, '');
      if (kind !== 'server_error') return { tail: keyTail(key), kind, status: r.status };
    } catch (error) { if (attempt) return { tail: keyTail(key), kind: 'network_error', error: String(error.message || error) }; }
  }
  return { tail: keyTail(key), kind: 'server_error', status: 500 };
}
async function probeAnthropic(key, model) {
  try {
    const r = await fetchJson('https://api-cc.freemodel.dev/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply exactly OK' }] })
    });
    return { tail: keyTail(key), model, kind: classify(r.status, r.body, ''), status: r.status };
  } catch (error) { return { tail: keyTail(key), model, kind: 'network_error', error: String(error.message || error) }; }
}
async function main() {
  const modelChecks = await mapLimit(keys, CONCURRENCY, probeModels);
  const t1 = [];
  for (const key of priority) {
    t1.push(await probeAnthropic(key, env.FREEMODEL_CLAUDE_CODE_MODEL || 'claude-opus-5'));
    t1.push(await probeAnthropic(key, env.FREEMODEL_FABLE_MODEL || 'claude-fable-5'));
  }
  const pool = json(fs.readFileSync('/etc/codex-topics-telegram-bot.gpt-pool.json', 'utf8')) || {};
  const poolRows = Array.isArray(pool.routes) ? pool.routes : [];
  const byHash = new Map(keys.map((key) => [hash(key), key]));
  const gpt = [];
  const used = new Set();
  for (const key of priority) {
    if (!used.has(key)) { used.add(key); gpt.push({ key, proxy: '' }); }
  }
  for (const row of poolRows) {
    const key = byHash.get(String(row.keyHash || '').toLowerCase());
    if (key && !used.has(key)) { used.add(key); gpt.push({ key, proxy: row.endpoint || '', label: row.label || '' }); }
  }
  const gptChecks = await mapLimit(gpt, Math.min(CONCURRENCY, 4), async (row) => {
    const url = row.proxy ? 'https://api.freemodel.dev/v1/responses' : 'http://127.0.0.1:19787/v1/responses';
    const r = await curlJson(url, row.key, row.proxy);
    return { tail: keyTail(row.key), label: row.label || 'priority-direct', proxy: row.proxy || 'sanitizer-direct', kind: classify(r.status, r.body, r.error), status: r.status, error: r.error ? r.error.slice(0, 160) : '' };
  });
  const counts = (rows) => rows.reduce((out, row) => { out[row.kind] = (out[row.kind] || 0) + 1; return out; }, {});
  const report = { createdAt: new Date().toISOString(), keyCount: keys.length, priorityCount: priority.length, modelChecks: { counts: counts(modelChecks), rows: modelChecks }, t1: { counts: counts(t1), rows: t1 }, gpt: { counts: counts(gptChecks), rows: gptChecks } };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ out: OUT_FILE, keyCount: keys.length, modelChecks: report.modelChecks.counts, t1: report.t1.counts, gpt: report.gpt.counts }, null, 2));
}
main().catch((error) => { console.error(error.stack || error); process.exit(1); });
