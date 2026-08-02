'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJsonDurable(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function writeDurableAndConfirm(file, text, writer) {
  try {
    writer(file, text);
  } catch (error) {
    // A durable writer can fail after rename(), for example while fsyncing the
    // parent directory. At that point the intended value may already be the
    // visible commit. Converge memory and disk by accepting only an exact,
    // byte-for-byte match; otherwise preserve the original failure.
    try {
      if (fs.readFileSync(file, 'utf8') === text) return;
    } catch {}
    throw error;
  }
}

function saveJsonDurable(file, value, options = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const writer = typeof options.writeDurable === 'function' ? options.writeDurable : writeJsonDurable;
  // The primary file is the commit point because loadJsonWithBackup() always
  // prefers a valid primary. Write the mirror first: if the primary write then
  // fails, callers may safely treat the transition as uncommitted and a restart
  // will still read the previous primary value.
  if (options.backup) writeDurableAndConfirm(`${file}.bak`, text, writer);
  writeDurableAndConfirm(file, text, writer);
}

function loadJsonWithBackup(file, fallback, options = {}) {
  const log = typeof options.log === 'function' ? options.log : console.error;
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (primaryError) {
    try {
      const recovered = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
      log(`Recovered JSON from backup: ${file} (${primaryError.message})`);
      saveJsonDurable(file, recovered);
      return recovered;
    } catch (backupError) {
      const broken = `${file}.broken-${Date.now()}`;
      try { fs.renameSync(file, broken); } catch {}
      log(`Broken JSON moved to ${broken}; backup unavailable: ${backupError.message}`);
      return fallback;
    }
  }
  try {
    if (!fs.existsSync(`${file}.bak`)) return fallback;
    const recovered = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
    saveJsonDurable(file, recovered);
    return recovered;
  } catch {
    return fallback;
  }
}

module.exports = {
  loadJsonWithBackup,
  saveJsonDurable
};
