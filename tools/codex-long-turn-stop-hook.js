#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  clarificationFingerprint,
  contentFingerprint,
  evaluateLongTurnStop
} = require('../lib/long-turn-stop');

function argumentValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : '';
}

function readJson(file, fallback, failOpen = false) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { ok: !failOpen, value: fallback };
  }
}

function readJsonWithBackup(file, fallback) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')), source: 'primary' };
  } catch (primaryError) {
    try {
      return {
        ok: true,
        value: JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')),
        source: 'backup'
      };
    } catch (backupError) {
      return { ok: false, value: fallback, primaryError, backupError };
    }
  }
}

function readOptionalJson(file, fallback) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, value: fallback, missing: true };
    return { ok: false, value: fallback, error };
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function autoContinueEnabled(data, topicKey) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const entry = data[topicKey];
  return Boolean(entry && typeof entry === 'object' && entry.enabled === true);
}

function diagnostic(error) {
  const code = error && (error.code || error.name);
  process.stderr.write(`[long-turn-stop] ${String(code || 'internal_error')}\n`);
}

function blockForControlFailure(reason) {
  process.stdout.write(`${JSON.stringify({
    decision: 'block',
    reason: `Контроль непрерывности не смог безопасно подтвердить завершение (${String(reason || 'control_error')}). Текущий физический ход сохранён; исправь состояние и повтори Stop.`
  })}\n`);
}

function main() {
  const argv = process.argv.slice(2);
  const planFile = argumentValue(argv, '--plan');
  const stateFile = argumentValue(argv, '--state');
  const autoContinueFile = argumentValue(argv, '--auto-continue');
  const clarificationFile = argumentValue(argv, '--clarifications');
  const topicKey = argumentValue(argv, '--topic-key');
  const botTurnId = argumentValue(argv, '--bot-turn-id');
  const requireStateEnvelope = argv.includes('--require-state-envelope');
  const maxNoProgress = Math.max(0, Number(argumentValue(argv, '--max-no-progress') || 8));
  if (!planFile || !stateFile || !autoContinueFile || !clarificationFile || !topicKey) return;

  let hookInput;
  try {
    hookInput = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch (error) {
    diagnostic(error);
    blockForControlFailure('hook_input_unreadable');
    return;
  }
  if (!hookInput || typeof hookInput !== 'object' || Array.isArray(hookInput)) {
    diagnostic(new Error('hook_input_invalid'));
    blockForControlFailure('hook_input_invalid');
    return;
  }

  // A valid primary is always authoritative, so an explicit OFF takes effect
  // immediately. If the primary was torn/corrupted, however, the fsync-backed
  // backup preserves the last committed ON state instead of silently losing an
  // unfinished campaign. When BOTH copies are unreadable there is no explicit,
  // trustworthy OFF, so preserve the physical turn and fail closed.
  const toggle = readJsonWithBackup(autoContinueFile, {});
  if (!toggle.ok) {
    diagnostic(new Error('auto_continue_unreadable'));
    blockForControlFailure('auto_continue_unreadable');
    return;
  }
  if (toggle.source === 'backup') diagnostic(new Error('auto_continue_recovered_from_backup'));
  const enabled = autoContinueEnabled(toggle.value, topicKey);
  if (!enabled) return;

  try {
    const previousStateRead = readOptionalJson(stateFile, {});
    if (!previousStateRead.ok || (requireStateEnvelope && previousStateRead.missing)) {
      diagnostic(previousStateRead.error || new Error('long_turn_state_unreadable'));
      blockForControlFailure('long_turn_state_unreadable');
      return;
    }
    const previousState = previousStateRead.value;
    const planText = readText(planFile);
    const clarificationData = readOptionalJson(clarificationFile, { version: 1, items: [] });
    if (!clarificationData.ok || (requireStateEnvelope && clarificationData.missing)) {
      diagnostic(clarificationData.error || new Error('clarifications_unreadable'));
      blockForControlFailure('clarifications_unreadable');
      return;
    }
    const result = evaluateLongTurnStop({
      autoContinueEnabled: true,
      clarificationPath: clarificationFile,
      clarifications: clarificationData.value,
      lastAssistantMessage: hookInput.last_assistant_message,
      maxNoProgress,
      planPath: planFile,
      planText,
      previousState,
      requireLedgerBootstrapBlock: true,
      strictRequirementState: requireStateEnvelope,
      turnId: `${botTurnId || 'bot-turn'}:${String(hookInput.turn_id || '')}`
    });

    try {
      writeJsonAtomic(stateFile, {
        ...(result.nextState || {}),
        assistantFingerprint: contentFingerprint(hookInput.last_assistant_message),
        botTurnId: String(botTurnId || ''),
        clarificationFingerprint: clarificationFingerprint(clarificationData.value),
        hookBlocked: Boolean(result.block),
        hookOutcome: String(result.outcome || ''),
        validatedPlanFingerprint: contentFingerprint(planText)
      });
    } catch (error) {
      diagnostic(error);
      blockForControlFailure('long_turn_state_write_failed');
      return;
    }
    if (result.block) {
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: result.reason })}\n`);
    }
  } catch (error) {
    diagnostic(error);
    blockForControlFailure('long_turn_control_error');
  }
}

main();
