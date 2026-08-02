#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.CODEX_BOT_DATA_DIR || path.join(PROJECT_ROOT, 'data');
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const INCOMING_DIR = path.join(DATA_DIR, 'incoming');
const CODEX_SESSIONS_DIR = process.env.CODEX_SESSIONS_DIR || '/root/.codex/sessions';
const CLAUDE_PROJECTS_DIR = process.env.CLAUDE_PROJECTS_DIR || '/root/.claude/projects';
const APPLY = process.argv.includes('--apply');
const NOW = Date.now();

const RUN_RETENTION_DAYS = numberEnv('CONTEXT_RUN_RETENTION_DAYS', 14, 3, 180);
const RUN_KEEP_GROUPS = numberEnv('CONTEXT_RUN_KEEP_GROUPS', 50, 10, 500);
const GENERATED_RETENTION_DAYS = numberEnv('CONTEXT_GENERATED_RETENTION_DAYS', 90, 30, 730);
const INCOMING_RETENTION_DAYS = numberEnv('CONTEXT_INCOMING_RETENTION_DAYS', 45, 14, 730);
const CODEX_SESSION_RETENTION_DAYS = numberEnv('CONTEXT_CODEX_SESSION_RETENTION_DAYS', 7, 3, 180);
const CLAUDE_SESSION_RETENTION_DAYS = numberEnv('CONTEXT_CLAUDE_SESSION_RETENTION_DAYS', 14, 3, 180);
const BACKUP_RETENTION_DAYS = numberEnv('CONTEXT_BACKUP_RETENTION_DAYS', 14, 3, 365);
const BACKUP_KEEP_COUNT = numberEnv('CONTEXT_BACKUP_KEEP_COUNT', 12, 3, 100);
const LOG_TAIL_BYTES = numberEnv('CONTEXT_LOG_TAIL_BYTES', 4 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024);
const LOG_ROTATE_BYTES = numberEnv('CONTEXT_LOG_ROTATE_BYTES', 8 * 1024 * 1024, LOG_TAIL_BYTES, 256 * 1024 * 1024);

function numberEnv(name, fallback, min, max) {
  const n = Number(process.env[name] || fallback);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : fallback));
}

function cutoff(days) {
  return NOW - days * 24 * 60 * 60 * 1000;
}

function readJson(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function walkStrings(value, visit, depth = 0) {
  if (depth > 20 || value === null || value === undefined) return;
  if (typeof value === 'string') { visit(value); return; }
  if (Array.isArray(value)) { for (const item of value) walkStrings(item, visit, depth + 1); return; }
  if (typeof value === 'object') for (const item of Object.values(value)) walkStrings(item, visit, depth + 1);
}

function collectProtection() {
  const protectedPaths = new Set();
  const protectedSessionIds = new Set();
  const protectedJobIds = new Set();
  const protectedCampaignIds = new Set();
  const stateFiles = [
    'jobs.json', 'queues.json', 'sessions.json', 'prev-sessions.json', 'session-forks.json',
    'pending-switches.json', 'pending-clarifications.json', 'pending-policy-retries.json',
    'auto-continue.json', 'tasks.json', 'pending-tasks.json'
  ];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const jobId = /^-?\d+_\d+-\d{8}-\d{9}-[0-9a-f]{8}$/i;
  for (const name of stateFiles) {
    const value = readJson(path.join(DATA_DIR, name), {});
    walkStrings(value, (raw) => {
      const text = String(raw || '').trim();
      if (uuid.test(text)) protectedSessionIds.add(text);
      if (jobId.test(text)) protectedJobIds.add(text);
      if (/^[0-9a-f]{20}$/i.test(text)) protectedCampaignIds.add(text);
      if (path.isAbsolute(text)) protectedPaths.add(path.normalize(text));
    });
  }
  return { protectedPaths, protectedSessionIds, protectedJobIds, protectedCampaignIds };
}

function walkFiles(root, visit) {
  if (!fs.existsSync(root)) return;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) visit(full, entry);
    }
  }
}

function technicalRunStem(name) {
  const match = String(name || '').match(/^(.+?-\d{8}-\d{9}-[0-9a-f]{8})\.(?:jsonl|answer\.txt|stderr\.log|prompt\.txt|status\.json|runner\.sh|claude-mcp\.json|claude-settings\.json)$/i);
  return match ? match[1] : '';
}

function isLongTurnArtifact(name) {
  return /\.(?:long-turn-plan\.md|long-turn-stop-state\.json|long-turn-clarifications\.json)$/i.test(name);
}

function safeStat(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function createReporter() {
  const report = {
    at: new Date(NOW).toISOString(),
    mode: APPLY ? 'apply' : 'dry-run',
    policy: {
      runRetentionDays: RUN_RETENTION_DAYS,
      runKeepGroups: RUN_KEEP_GROUPS,
      generatedRetentionDays: GENERATED_RETENTION_DAYS,
      incomingRetentionDays: INCOMING_RETENTION_DAYS,
      codexSessionRetentionDays: CODEX_SESSION_RETENTION_DAYS,
      claudeSessionRetentionDays: CLAUDE_SESSION_RETENTION_DAYS,
      backupRetentionDays: BACKUP_RETENTION_DAYS,
      backupKeepCount: BACKUP_KEEP_COUNT
    },
    deletedFiles: 0,
    deletedBytes: 0,
    categories: {},
    errors: [],
    examples: []
  };
  const remove = (file, category) => {
    const st = safeStat(file);
    if (!st || !st.isFile()) return false;
    if (APPLY) {
      try { fs.unlinkSync(file); }
      catch (error) { report.errors.push({ file, error: error.message }); return false; }
    }
    report.deletedFiles += 1;
    report.deletedBytes += st.size;
    const bucket = report.categories[category] || (report.categories[category] = { files: 0, bytes: 0 });
    bucket.files += 1;
    bucket.bytes += st.size;
    if (report.examples.length < 40) report.examples.push({ category, bytes: st.size, file });
    return true;
  };
  return { report, remove };
}

function cleanupRuns(protection, remove) {
  if (!fs.existsSync(RUNS_DIR)) return;
  const runCutoff = cutoff(RUN_RETENTION_DAYS);
  const generatedCutoff = cutoff(GENERATED_RETENTION_DAYS);
  const longTurnCutoff = cutoff(Math.max(RUN_RETENTION_DAYS, 30));
  for (const topicName of fs.readdirSync(RUNS_DIR)) {
    const topicDir = path.join(RUNS_DIR, topicName);
    let topicStat; try { topicStat = fs.statSync(topicDir); } catch { continue; }
    if (!topicStat.isDirectory()) continue;
    const groups = new Map();
    let files = [];
    try { files = fs.readdirSync(topicDir); } catch { continue; }
    for (const name of files) {
      const stem = technicalRunStem(name);
      if (!stem) continue;
      const file = path.join(topicDir, name);
      const st = safeStat(file);
      if (!st) continue;
      const group = groups.get(stem) || { stem, mtimeMs: 0, files: [] };
      group.mtimeMs = Math.max(group.mtimeMs, st.mtimeMs);
      group.files.push({ file, st });
      groups.set(stem, group);
    }
    const newest = Array.from(groups.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keepStems = new Set(newest.slice(0, RUN_KEEP_GROUPS).map((x) => x.stem));
    for (const group of newest) {
      if (keepStems.has(group.stem) || protection.protectedJobIds.has(group.stem) || group.mtimeMs >= runCutoff) continue;
      for (const item of group.files) {
        if (protection.protectedPaths.has(path.normalize(item.file))) continue;
        remove(item.file, 'run-technical');
      }
    }
    for (const name of files) {
      const file = path.join(topicDir, name);
      const normalized = path.normalize(file);
      if (protection.protectedPaths.has(normalized) || technicalRunStem(name)) continue;
      const st = safeStat(file);
      if (!st || !st.isFile()) continue;
      if (isLongTurnArtifact(name)) {
        const campaign = name.split('.')[0];
        if (!protection.protectedCampaignIds.has(campaign) && st.mtimeMs < longTurnCutoff) remove(file, 'run-long-turn');
      } else if (st.mtimeMs < generatedCutoff) {
        remove(file, 'run-generated');
      }
    }
  }
}

function cleanupIncoming(protection, remove) {
  const incomingCutoff = cutoff(INCOMING_RETENTION_DAYS);
  walkFiles(INCOMING_DIR, (file) => {
    if (protection.protectedPaths.has(path.normalize(file))) return;
    const st = safeStat(file);
    if (st && st.mtimeMs < incomingCutoff) remove(file, 'incoming');
  });
}

function sessionIdFromPath(file) {
  const match = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : '';
}

function cleanupNativeSessions(protection, remove) {
  const codexCutoff = cutoff(CODEX_SESSION_RETENTION_DAYS);
  walkFiles(CODEX_SESSIONS_DIR, (file) => {
    const st = safeStat(file);
    if (!st || st.mtimeMs >= codexCutoff) return;
    const id = sessionIdFromPath(file);
    if (id && protection.protectedSessionIds.has(id)) return;
    remove(file, 'codex-session');
  });
  const claudeCutoff = cutoff(CLAUDE_SESSION_RETENTION_DAYS);
  walkFiles(CLAUDE_PROJECTS_DIR, (file) => {
    const st = safeStat(file);
    if (!st || st.mtimeMs >= claudeCutoff) return;
    const id = sessionIdFromPath(file);
    if (id && protection.protectedSessionIds.has(id)) return;
    if (!/\.jsonl$/i.test(file)) return;
    remove(file, 'claude-session');
  });
}

function cleanupRootBackups(remove) {
  const cutoffMs = cutoff(BACKUP_RETENTION_DAYS);
  const entries = fs.readdirSync(PROJECT_ROOT)
    .filter((name) => /^bot\.js\.(?:bak|backup)/.test(name))
    .map((name) => ({ file: path.join(PROJECT_ROOT, name), st: safeStat(path.join(PROJECT_ROOT, name)) }))
    .filter((entry) => entry.st && entry.st.isFile())
    .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  for (const entry of entries.slice(BACKUP_KEEP_COUNT)) {
    if (entry.st.mtimeMs < cutoffMs) remove(entry.file, 'root-backup');
  }
}

function rotateLargeLog(file, report) {
  const st = safeStat(file);
  if (!st || st.size <= LOG_ROTATE_BYTES) return;
  if (!APPLY) {
    report.categories['log-rotation'] = { files: 1, bytes: Math.max(0, st.size - LOG_TAIL_BYTES) };
    report.deletedFiles += 1;
    report.deletedBytes += Math.max(0, st.size - LOG_TAIL_BYTES);
    return;
  }
  try {
    const fd = fs.openSync(file, 'r');
    const keep = Math.min(LOG_TAIL_BYTES, st.size);
    const buffer = Buffer.alloc(keep);
    fs.readSync(fd, buffer, 0, keep, st.size - keep);
    fs.closeSync(fd);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buffer, { mode: st.mode & 0o777 });
    fs.renameSync(tmp, file);
    report.deletedFiles += 1;
    report.deletedBytes += st.size - keep;
    report.categories['log-rotation'] = { files: 1, bytes: st.size - keep };
  } catch (error) {
    report.errors.push({ file, error: error.message });
  }
}

function removeEmptyDirs(root) {
  if (!APPLY || !fs.existsSync(root)) return;
  const dirs = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    dirs.push(dir);
    let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
  }
  for (const dir of dirs.sort((a, b) => b.length - a.length)) {
    if (dir === root) continue;
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
  }
}

function persistReport(report) {
  const dir = path.join(DATA_DIR, 'retention');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const last = path.join(dir, APPLY ? 'last-apply.json' : 'last-dry-run.json');
  fs.writeFileSync(last, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (APPLY) fs.appendFileSync(path.join(dir, 'audit.jsonl'), `${JSON.stringify(report)}\n`, { mode: 0o600 });
}

function main() {
  const protection = collectProtection();
  const { report, remove } = createReporter();
  report.protected = {
    paths: protection.protectedPaths.size,
    sessions: protection.protectedSessionIds.size,
    jobs: protection.protectedJobIds.size,
    campaigns: protection.protectedCampaignIds.size
  };
  cleanupRuns(protection, remove);
  cleanupIncoming(protection, remove);
  cleanupNativeSessions(protection, remove);
  cleanupRootBackups(remove);
  rotateLargeLog(path.join(DATA_DIR, 'selfheal.log'), report);
  removeEmptyDirs(RUNS_DIR);
  removeEmptyDirs(INCOMING_DIR);
  removeEmptyDirs(CODEX_SESSIONS_DIR);
  removeEmptyDirs(CLAUDE_PROJECTS_DIR);
  persistReport(report);
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 2;
}

if (require.main === module) main();

module.exports = {
  collectProtection,
  sessionIdFromPath,
  technicalRunStem
};
