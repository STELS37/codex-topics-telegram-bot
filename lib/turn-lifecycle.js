'use strict';

function isSameTurnItem(a, b) {
  if (!a || !b) return false;
  if (a.turnId && b.turnId) return a.turnId === b.turnId;
  return String(a.chatId) === String(b.chatId)
    && String(a.threadId || 0) === String(b.threadId || 0)
    && String(a.messageId || '') === String(b.messageId || '');
}

function launchLeaseMatches(record, item, launchToken) {
  return Boolean(
    record
    && record.status === 'starting'
    && launchToken
    && record.launchToken === launchToken
    && isSameTurnItem(record.item, item)
  );
}

function buildRetryStartingLease(key, item, launchToken, startedAt = Date.now()) {
  return {
    status: 'starting',
    key,
    jobId: `turn-retry-${Number(startedAt).toString(36)}`,
    launchToken,
    pid: null,
    scopeUnit: '',
    recoveryRetry: true,
    item,
    chatId: item && item.chatId,
    threadId: item && item.threadId || 0,
    startedAt
  };
}

function isDurableRetryWaiting(state) {
  if (!state || state.pid) return false;
  const event = String(state.lastEvent || '');
  if (![
    'task.recovery_wait',
    'model.rate_limit_wait',
    'model.retry_wait',
    'agent.process_lost_wait',
    'model.route_check',
    'model.route_check_wait',
    'model.provider_outage_wait'
  ].includes(event)) return false;
  return Number(state.autoContinueModelRetries || state.modelRetryAttempts || 0) > 0;
}

// A context overflow belongs to the concrete session that exceeded its window,
// not to the whole logical Telegram turn. Claim one fresh-session handoff for
// each distinct retired session. Repeating the same finalization/error for the
// same session is rejected, while a later overflow in a newly created session
// is allowed even when the user-facing Auto mode is disabled.
function claimContextOverflowRetry(item, retiredSessionId) {
  if (!item || !retiredSessionId) return false;
  const sessionId = String(retiredSessionId);
  if (String(item.contextOverflowLastRetriedSessionId || '') === sessionId) return false;

  const previousCount = Number(item.contextOverflowRetryCount || 0);
  item.contextOverflowLastRetriedSessionId = sessionId;
  item.contextOverflowRetryCount = Number.isFinite(previousCount) && previousCount > 0
    ? Math.floor(previousCount) + 1
    : 1;
  // Migrate items created by the old one-shot implementation. The legacy flag
  // must no longer suppress recovery for every subsequent fresh session.
  delete item.contextOverflowRetryDone;
  return true;
}

function shouldKeepUnresolvedCampaign(options = {}) {
  return Boolean(
    options.enabled
    && !options.stopping
    && options.hasPrompt
    && Number(options.retryWaitMs || 0) > 0
  );
}

function pendingClarificationAuthorized(pending, userId) {
  return Boolean(
    pending
    && pending.authorizedUserId
    && String(pending.authorizedUserId) === String(userId || '')
  );
}

function isBlockingAutoContinuePause(reason) {
  const value = String(reason || '');
  return Boolean(value);
}

function shouldHoldManagedQueueHead(item, options = {}) {
  const blockedSafeAlternative = Boolean(
    item
    && options.autoContinueEnabled
    && String(options.pauseReason || '') === 'blocked'
    && String(options.blockedContinuationMode || '') === 'safe_alternatives'
    && item.managedLongTurnContinuation
    && item.managedBlockedContinuation
    && !item.managedContinuationPaused
    && String(item.longTurnCampaignId || '')
    && String(item.longTurnCampaignId || '') === String(options.blockedCampaignId || '')
  );
  // A real external blocker remains an owner-only gate for every ordinary queue
  // item. The sole exception is an explicitly marked continuation of that exact
  // campaign whose job is to perform other safe work while the blocked step waits.
  if (isBlockingAutoContinuePause(options.pauseReason) && !blockedSafeAlternative) return true;
  return Boolean(
    item
    && item.managedLongTurnContinuation
    && (item.managedContinuationPaused || !options.autoContinueEnabled)
  );
}

function shouldScheduleAutoContinue(options = {}) {
  return Boolean(
    options.enabled
    && !isBlockingAutoContinuePause(options.pauseReason)
    && !options.busy
    && Number(options.queueLength || 0) === 0
    && options.hasSeed
  );
}

function prepareQueueHeadForRun(queue, options = {}) {
  const source = Array.isArray(queue) ? queue : [];
  let pauseReason = String(options.pauseReason || '');
  let inheritedBlockedCampaign = false;
  let resumesCompletedCampaign = false;
  let ownerReordered = false;
  const initialItem = source[0] || null;
  const initialItemIsOrdinaryReal = Boolean(
    initialItem
    && !initialItem.managedLongTurnContinuation
    && !initialItem.autoContinue
    && !initialItem.autoContinueAfterDone
  );
  // A disabled Auto toggle is authoritative. A persisted campaign pause is
  // retained for a possible future ON, but it must not freeze ordinary user
  // work while Auto is OFF. Managed/synthetic work remains held below.
  if (
    options.autoContinueEnabled === false
    && initialItemIsOrdinaryReal
    && ['completed', 'owner_done', 'blocked'].includes(pauseReason)
  ) {
    pauseReason = '';
  }
  if (
    ['completed', 'owner_done', 'blocked'].includes(pauseReason)
    && typeof options.isOwnerItem === 'function'
  ) {
    const ownerIndex = source.findIndex((candidate) => (
      candidate
      && !candidate.autoContinue
      && !candidate.autoContinueAfterDone
      && options.isOwnerItem(candidate)
    ));
    if (ownerIndex > 0) {
      const [ownerItem] = source.splice(ownerIndex, 1);
      source.unshift(ownerItem);
      ownerReordered = true;
    }
  }
  const item = source[0] || null;
  const ownerAuthorized = Boolean(
    item
    && typeof options.isOwnerItem === 'function'
    && options.isOwnerItem(item)
  );
  if (
    item
    && ['completed', 'owner_done'].includes(pauseReason)
    && !item.autoContinue
    && !item.autoContinueAfterDone
    && ownerAuthorized
  ) {
    pauseReason = '';
    resumesCompletedCampaign = true;
  }
  if (
    item
    && options.autoContinueEnabled
    && ['completed', 'owner_done'].includes(pauseReason)
    && item.autoContinue
    && item.perpetualNewCycle
  ) {
    // This marker is written only after a fresh-cycle item owns a durable
    // starting lease. It is the crash-recovery successor of COMPLETE, not a
    // generic synthetic message. Owner reordering above still wins first.
    pauseReason = '';
    resumesCompletedCampaign = true;
  }
  if (
    item
    && pauseReason === 'blocked'
    && !item.managedLongTurnContinuation
    && !item.autoContinue
    && ownerAuthorized
    && typeof options.inheritBlockedCampaign === 'function'
  ) {
    inheritedBlockedCampaign = Boolean(options.inheritBlockedCampaign(item));
    if (inheritedBlockedCampaign) pauseReason = '';
    else if (typeof options.currentPauseReason === 'function') {
      pauseReason = String(options.currentPauseReason() || '');
    }
  }
  return {
    item,
    inheritedBlockedCampaign,
    resumesCompletedCampaign,
    ownerReordered,
    pauseReason,
    hold: shouldHoldManagedQueueHead(item, {
      autoContinueEnabled: options.autoContinueEnabled,
      pauseReason,
      blockedCampaignId: options.blockedCampaignId,
      blockedContinuationMode: options.blockedContinuationMode
    })
  };
}

function migrateLegacyOwnerDonePauses(state) {
  const migrated = [];
  for (const [key, entry] of Object.entries(state || {})) {
    if (!entry || typeof entry !== 'object' || entry.pauseReason !== 'owner_done') continue;
    entry.pauseReason = 'completed';
    entry.campaignState = 'completed';
    migrated.push(key);
  }
  return migrated;
}

function isAutoContinueCampaignCompleted(entry) {
  return Boolean(
    entry
    && (entry.campaignState === 'completed'
      || ['completed', 'owner_done'].includes(String(entry.pauseReason || '')))
  );
}

function markAutoContinueCampaignCompleted(entry, item = {}, completedAt = new Date().toISOString()) {
  if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
  entry.campaignState = 'completed';
  entry.pauseReason = 'completed';
  delete entry.blockedLongTurnCampaign;
  entry.completedLongTurnCampaign = {
    campaignId: String(item.longTurnCampaignId || ''),
    planFile: String(item.longTurnPlanFile || ''),
    turnId: String(item.turnId || ''),
    completedAt: String(completedAt)
  };
  return entry.completedLongTurnCampaign;
}

function clearAutoContinueCampaignCompleted(entry) {
  if (!isAutoContinueCampaignCompleted(entry)) return false;
  delete entry.campaignState;
  delete entry.pauseReason;
  delete entry.completedLongTurnCampaign;
  return true;
}

function commitAutoContinueCampaignCompleted(options = {}) {
  const key = String(options.key || '');
  const autoContinue = options.autoContinue && typeof options.autoContinue === 'object'
    ? options.autoContinue
    : {};
  const previousEntry = autoContinue[key] && typeof autoContinue[key] === 'object'
    ? autoContinue[key]
    : { enabled: false, count: 0 };
  const nextEntry = { ...previousEntry };
  const completed = markAutoContinueCampaignCompleted(
    nextEntry,
    options.item || {},
    options.completedAt || new Date().toISOString()
  );
  if (typeof options.persistAutoContinue !== 'function') {
    throw new TypeError('persistAutoContinue must be a function');
  }
  // Completion is the terminal gate. Publish it in memory only after the full
  // snapshot is durable, so a failed write leaves the running lease authoritative.
  options.persistAutoContinue({ ...autoContinue, [key]: nextEntry });
  autoContinue[key] = nextEntry;
  return { entry: nextEntry, completed };
}

// A user-owned "run this message now" action starts a new logical task while the
// Auto toggle remains a user preference. Retire every baton belonging to the old
// task, but never silently flip the toggle or rewrite its audit revision.
//
// The monotonically increasing generation makes the commit idempotent across a
// crash between the durable queue replacement and this metadata write. A stale
// callback can never roll the topic back to an older logical owner.
function commitAutoContinueOwnerReplacement(options = {}) {
  const key = String(options.key || '');
  const autoContinue = options.autoContinue && typeof options.autoContinue === 'object'
    ? options.autoContinue
    : {};
  const previousEntry = autoContinue[key] && typeof autoContinue[key] === 'object'
    ? autoContinue[key]
    : { enabled: false, count: 0 };
  const previousGeneration = Math.max(0, Number(previousEntry.ownerReplacementGeneration || 0));
  const generation = Math.max(0, Number(options.generation || 0));
  if (!generation) throw new TypeError('generation must be a positive number');
  if (generation < previousGeneration) {
    return { changed: false, stale: true, entry: previousEntry, generation: previousGeneration };
  }

  const nextEntry = {
    ...previousEntry,
    count: 0,
    ownerReplacementGeneration: generation
  };
  delete nextEntry.pauseReason;
  delete nextEntry.campaignState;
  delete nextEntry.blockedLongTurnCampaign;
  delete nextEntry.completedLongTurnCampaign;

  const changed = generation !== previousGeneration
    || Number(previousEntry.count || 0) !== 0
    || previousEntry.pauseReason !== undefined
    || previousEntry.campaignState !== undefined
    || previousEntry.blockedLongTurnCampaign !== undefined
    || previousEntry.completedLongTurnCampaign !== undefined;
  if (!changed) {
    return { changed: false, stale: false, entry: previousEntry, generation };
  }
  if (typeof options.persistAutoContinue !== 'function') {
    throw new TypeError('persistAutoContinue must be a function');
  }
  options.persistAutoContinue({ ...autoContinue, [key]: nextEntry });
  autoContinue[key] = nextEntry;
  return { changed: true, stale: false, entry: nextEntry, generation };
}

// Keep the selected owner replacement and only work that was created after its
// generation boundary. Recovery may requeue the superseded running item before
// the replacement marker, while a real message received after the click may be
// appended behind it. The former must be discarded; the latter must survive.
function applyOwnerReplacementQueueBoundary(queue, replacement, currentGeneration = 0) {
  const source = Array.isArray(queue) ? queue : [];
  if (!replacement) return { queue: source, changed: false, stale: false, removed: 0 };
  const generation = Math.max(1, Number(replacement.ownerReplacementGeneration || 0));
  const current = Math.max(0, Number(currentGeneration || 0));
  if (generation < current) {
    const kept = source.filter((candidate) => candidate !== replacement);
    return {
      queue: kept,
      changed: kept.length !== source.length,
      stale: true,
      removed: source.length - kept.length
    };
  }

  const replacementIndex = source.indexOf(replacement);
  if (replacementIndex < 0) return { queue: source, changed: false, stale: false, removed: 0 };
  const suffix = source.slice(replacementIndex + 1).filter((candidate) => (
    candidate
    && !candidate.ownerReplacementTurn
    && Number(candidate.ownerReplacementGeneration || 0) >= generation
  ));
  const next = [replacement, ...suffix];
  const changed = next.length !== source.length || next.some((candidate, index) => candidate !== source[index]);
  return {
    queue: next,
    changed,
    stale: false,
    removed: source.length - next.length
  };
}

function commitAutoContinuePauseClear(options = {}) {
  const key = String(options.key || '');
  const autoContinue = options.autoContinue && typeof options.autoContinue === 'object'
    ? options.autoContinue
    : {};
  const previousEntry = autoContinue[key];
  if (!previousEntry || typeof previousEntry !== 'object') {
    return { changed: false, reason: '' };
  }
  const expectedReason = String(options.expectedReason || '');
  const actualReason = String(previousEntry.pauseReason || '');
  if (!expectedReason || actualReason !== expectedReason) {
    return { changed: false, reason: actualReason };
  }

  const nextEntry = { ...previousEntry };
  if (['completed', 'owner_done'].includes(expectedReason)) {
    clearAutoContinueCampaignCompleted(nextEntry);
  } else {
    delete nextEntry.pauseReason;
  }
  if (typeof options.persistAutoContinue !== 'function') {
    throw new TypeError('persistAutoContinue must be a function');
  }
  // Persist the complete replacement snapshot before publishing it to the
  // live object. A failed write therefore leaves the in-memory gate intact.
  options.persistAutoContinue({ ...autoContinue, [key]: nextEntry });
  autoContinue[key] = nextEntry;
  return { changed: true, reason: expectedReason, entry: nextEntry };
}

function purgeAutoContinueAfterDoneItems(queue) {
  const source = Array.isArray(queue) ? queue : [];
  const kept = source.filter((item) => !item || !item.autoContinueAfterDone);
  return { queue: kept, removed: source.length - kept.length };
}

function purgeSyntheticAutoContinueItems(queue, options = {}) {
  const source = Array.isArray(queue) ? queue : [];
  const keepPerpetualNewCycle = Boolean(options.keepPerpetualNewCycle);
  const kept = source.filter((item) => (
    !item
    || (!item.autoContinue && !item.autoContinueAfterDone)
    || (keepPerpetualNewCycle && item.autoContinue && item.perpetualNewCycle)
  ));
  return { queue: kept, removed: source.length - kept.length };
}

function commitAutoContinueToggle(options = {}) {
  const key = String(options.key || '');
  const currentAuto = options.autoContinue && typeof options.autoContinue === 'object'
    ? options.autoContinue
    : {};
  const currentQueues = options.queues && typeof options.queues === 'object'
    ? options.queues
    : {};
  const previousEntry = currentAuto[key] && typeof currentAuto[key] === 'object'
    ? currentAuto[key]
    : { enabled: false, count: 0 };
  const nextEnabled = Boolean(options.enabled);
  const changed = Boolean(previousEntry.enabled) !== nextEnabled;
  const nextEntry = { ...previousEntry, enabled: nextEnabled };
  if (changed) {
    nextEntry.revision = Math.max(0, Number(previousEntry.revision || 0)) + 1;
    nextEntry.lastChangedAt = String(options.changedAt || new Date().toISOString());
    nextEntry.lastChangeSource = String(options.source || 'unknown');
    if (options.userId !== undefined && options.userId !== null && String(options.userId)) {
      nextEntry.lastChangedBy = String(options.userId);
    } else {
      delete nextEntry.lastChangedBy;
    }
  }
  if (!nextEnabled) {
    nextEntry.count = 0;
    delete nextEntry.blockedLongTurnCampaign;
    // Completion describes the task, not the toggle. OFF -> ON must not forget
    // that the last task was already verified and manufacture a hidden kick.
    if (!isAutoContinueCampaignCompleted(previousEntry)) {
      delete nextEntry.pauseReason;
      delete nextEntry.campaignState;
      delete nextEntry.completedLongTurnCampaign;
    }
  }

  let clearedCompletedForOwnedTask = false;
  if (
    nextEnabled
    && options.clearCompletedForOwnedTask
    && isAutoContinueCampaignCompleted(nextEntry)
  ) {
    clearedCompletedForOwnedTask = clearAutoContinueCampaignCompleted(nextEntry);
  }

  if (changed || clearedCompletedForOwnedTask) {
    if (typeof options.persistAutoContinue !== 'function') {
      throw new TypeError('persistAutoContinue must be a function');
    }
    options.persistAutoContinue({ ...currentAuto, [key]: nextEntry });
    currentAuto[key] = nextEntry;
  }

  let removedQueueItems = 0;
  let queueCleanupError = null;
  if (!nextEnabled) {
    const purged = purgeSyntheticAutoContinueItems(currentQueues[key]);
    removedQueueItems = purged.removed;
    if (removedQueueItems > 0) {
      if (typeof options.persistQueues !== 'function') {
        throw new TypeError('persistQueues must be a function');
      }
      try {
        options.persistQueues({ ...currentQueues, [key]: purged.queue });
        currentQueues[key] = purged.queue;
      } catch (error) {
        // Durable OFF is already the authority. Report the deferred cleanup but
        // do not turn a successful OFF into an ambiguous failure; startup/runNext
        // self-heal stale synthetic work while Auto remains disabled.
        queueCleanupError = error;
      }
    }
  }
  return {
    changed,
    enabled: nextEnabled,
    previousEnabled: Boolean(previousEntry.enabled),
    revision: Number((changed ? nextEntry : previousEntry).revision || 0),
    clearedCompletedForOwnedTask,
    removedQueueItems,
    queueCleanupError
  };
}

function commitOwnedJobCompletion(options = {}) {
  if (typeof options.ownershipMatches !== 'function' || !options.ownershipMatches()) return null;
  const key = String(options.key || '');
  const jobs = options.jobs && typeof options.jobs === 'object' ? options.jobs : {};
  const active = options.active;
  const state = options.state;
  const record = jobs[key];
  const nextJobs = { ...jobs };
  delete nextJobs[key];
  if (typeof options.persistJobs !== 'function') throw new TypeError('persistJobs must be a function');
  options.persistJobs(nextJobs);
  delete jobs[key];
  if (state && active && typeof active.get === 'function' && active.get(key) === state) {
    active.delete(key);
  }
  if (state) {
    state.completed = true;
    state.finalizing = true;
  }
  return {
    record,
    scopeUnit: String(state && state.scopeUnit || record && record.scopeUnit || '')
  };
}

function commitStartingJobCancellation(options = {}) {
  const key = String(options.key || '');
  const jobs = options.jobs && typeof options.jobs === 'object' ? options.jobs : {};
  const active = options.active;
  const record = options.record;
  const placeholder = options.placeholder;
  if (
    !record
    || jobs[key] !== record
    || record.status !== 'starting'
    || (placeholder && active && typeof active.get === 'function' && active.get(key) !== placeholder)
  ) return null;
  const nextJobs = { ...jobs };
  delete nextJobs[key];
  if (typeof options.persistJobs !== 'function') throw new TypeError('persistJobs must be a function');
  options.persistJobs(nextJobs);
  delete jobs[key];
  if (placeholder && active && typeof active.get === 'function' && active.get(key) === placeholder) {
    active.delete(key);
    placeholder.stopping = true;
  }
  return { record, placeholder };
}

function moveManagedContinuationToFront(queue, campaignId, options = {}) {
  const q = Array.isArray(queue) ? queue : [];
  const index = q.findIndex((item) => (
    item
    && item.managedLongTurnContinuation
    && String(item.longTurnCampaignId || '') === String(campaignId || '')
    && (!options.pausedOnly || item.managedContinuationPaused)
  ));
  if (index < 0) return null;
  const [item] = q.splice(index, 1);
  q.unshift(item);
  return item;
}

function reconcileStartingJobs(jobs, queues, recoverScopePid, options = {}) {
  const promotedKeys = [];
  const requeuedKeys = [];
  const droppedKeys = [];
  const droppedItems = [];
  for (const [key, record] of Object.entries(jobs || {})) {
    if (!record || record.status !== 'starting') continue;
    const recoveredPid = typeof recoverScopePid === 'function'
      ? recoverScopePid(record.scopeUnit)
      : null;
    if (recoveredPid) {
      record.status = 'running';
      record.pid = recoveredPid;
      jobs[key] = record;
      if (Array.isArray(queues[key])) {
        queues[key] = queues[key].filter((candidate) => !isSameTurnItem(candidate, record.item));
      }
      promotedKeys.push(key);
      continue;
    }
    if (typeof options.dropItem === 'function' && options.dropItem(record.item)) {
      delete jobs[key];
      droppedKeys.push(key);
      droppedItems.push({ key, item: record.item });
      continue;
    }
    if (record.item) {
      const q = queues[key] || [];
      const index = q.findIndex((candidate) => isSameTurnItem(candidate, record.item));
      if (index >= 0) q[index] = record.item;
      else q.unshift(record.item);
      queues[key] = q;
    }
    delete jobs[key];
    requeuedKeys.push(key);
  }
  return { promotedKeys, requeuedKeys, droppedKeys, droppedItems };
}

module.exports = {
  applyOwnerReplacementQueueBoundary,
  buildRetryStartingLease,
  claimContextOverflowRetry,
  clearAutoContinueCampaignCompleted,
  commitAutoContinueCampaignCompleted,
  commitAutoContinueOwnerReplacement,
  commitAutoContinuePauseClear,
  commitAutoContinueToggle,
  commitOwnedJobCompletion,
  commitStartingJobCancellation,
  isDurableRetryWaiting,
  isAutoContinueCampaignCompleted,
  isSameTurnItem,
  launchLeaseMatches,
  migrateLegacyOwnerDonePauses,
  markAutoContinueCampaignCompleted,
  moveManagedContinuationToFront,
  pendingClarificationAuthorized,
  prepareQueueHeadForRun,
  purgeAutoContinueAfterDoneItems,
  purgeSyntheticAutoContinueItems,
  reconcileStartingJobs,
  shouldHoldManagedQueueHead,
  shouldKeepUnresolvedCampaign,
  shouldScheduleAutoContinue
};
