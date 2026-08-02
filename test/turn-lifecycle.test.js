'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  applyOwnerReplacementQueueBoundary,
  clearAutoContinueCampaignCompleted,
  commitAutoContinueCampaignCompleted,
  commitAutoContinueOwnerReplacement,
  commitAutoContinuePauseClear,
  commitAutoContinueToggle,
  commitOwnedJobCompletion,
  commitStartingJobCancellation,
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
  shouldScheduleAutoContinue
} = require('../lib/turn-lifecycle');

test('owner replacement keeps only the selected turn and messages received after its boundary', () => {
  const old = { turnId: 'old', ownerReplacementGeneration: 4 };
  const replacement = { turnId: 'replacement', ownerReplacementTurn: true, ownerReplacementGeneration: 5 };
  const staleLateFlush = { turnId: 'stale-late-flush', ownerReplacementGeneration: 4 };
  const afterClick = { turnId: 'after-click', ownerReplacementGeneration: 5 };
  const duplicateMarker = { turnId: 'duplicate', ownerReplacementTurn: true, ownerReplacementGeneration: 5 };
  const later = { turnId: 'later', ownerReplacementGeneration: 6 };

  const result = applyOwnerReplacementQueueBoundary(
    [old, replacement, staleLateFlush, afterClick, duplicateMarker, later],
    replacement,
    5
  );

  assert.deepEqual(result.queue, [replacement, afterClick, later]);
  assert.equal(result.changed, true);
  assert.equal(result.stale, false);
  assert.equal(result.removed, 3);

  const stale = applyOwnerReplacementQueueBoundary([replacement, afterClick], replacement, 6);
  assert.deepEqual(stale.queue, [afterClick]);
  assert.equal(stale.stale, true);
});

test('owner replacement resets the old campaign but preserves the owner Auto setting', () => {
  const key = 'chat:topic';
  const autoContinue = {
    [key]: {
      enabled: true,
      count: 9,
      revision: 7,
      lastChangeSource: 'telegram:autocont-on',
      pauseReason: 'blocked',
      campaignState: 'completed',
      blockedLongTurnCampaign: { campaignId: 'old-blocked' },
      completedLongTurnCampaign: { campaignId: 'old-complete' }
    }
  };
  let durableSnapshot = null;

  const result = commitAutoContinueOwnerReplacement({
    key,
    generation: 12,
    autoContinue,
    persistAutoContinue: (snapshot) => { durableSnapshot = snapshot; }
  });

  assert.equal(result.changed, true);
  assert.equal(autoContinue[key].enabled, true);
  assert.equal(autoContinue[key].revision, 7);
  assert.equal(autoContinue[key].lastChangeSource, 'telegram:autocont-on');
  assert.equal(autoContinue[key].count, 0);
  assert.equal(autoContinue[key].ownerReplacementGeneration, 12);
  assert.equal(autoContinue[key].pauseReason, undefined);
  assert.equal(autoContinue[key].campaignState, undefined);
  assert.equal(autoContinue[key].blockedLongTurnCampaign, undefined);
  assert.equal(autoContinue[key].completedLongTurnCampaign, undefined);
  assert.deepEqual(durableSnapshot[key], autoContinue[key]);

  const stale = commitAutoContinueOwnerReplacement({
    key,
    generation: 11,
    autoContinue,
    persistAutoContinue: () => { throw new Error('stale generation must not persist'); }
  });
  assert.equal(stale.changed, false);
  assert.equal(stale.stale, true);
  assert.equal(autoContinue[key].ownerReplacementGeneration, 12);
});

test('launch ownership uses a unique token even when the Telegram turn is identical', () => {
  const item = { turnId: 'same-turn', chatId: 1, threadId: 2, messageId: 3 };
  const record = { status: 'starting', item, launchToken: 'new-launch' };

  assert.equal(launchLeaseMatches(record, item, 'new-launch'), true);
  assert.equal(launchLeaseMatches(record, item, 'cancelled-old-launch'), false);
  assert.equal(launchLeaseMatches({ ...record, status: 'running' }, item, 'new-launch'), false);
});

test('restart recovery requeues dead starts and attaches a live systemd scope exactly once', () => {
  const authoritative = { turnId: 'dead-start', revision: 2 };
  const jobs = {
    dead: { status: 'starting', item: authoritative, scopeUnit: 'dead.scope' },
    shifted: { status: 'starting', item: { turnId: 'shifted-start' }, scopeUnit: 'shifted.scope' },
    live: { status: 'starting', item: { turnId: 'live-start' }, scopeUnit: 'live.scope' }
  };
  const queues = {
    dead: [{ turnId: 'dead-start', revision: 1 }, { turnId: 'later' }],
    shifted: [{ turnId: 'shifted-later' }],
    live: [{ turnId: 'live-start' }, { turnId: 'live-later' }]
  };
  const result = reconcileStartingJobs(jobs, queues, (unit) => unit === 'live.scope' ? 4242 : null);

  assert.deepEqual(result.requeuedKeys, ['dead', 'shifted']);
  assert.deepEqual(result.promotedKeys, ['live']);
  assert.equal(jobs.dead, undefined);
  assert.equal(jobs.live.status, 'running');
  assert.equal(jobs.live.pid, 4242);
  assert.deepEqual(queues.dead.map((item) => item.turnId), ['dead-start', 'later']);
  assert.equal(queues.dead[0].revision, 2);
  assert.deepEqual(queues.shifted.map((item) => item.turnId), ['shifted-start', 'shifted-later']);
  assert.deepEqual(queues.live.map((item) => item.turnId), ['live-later']);
});

test('restart drops only dead legacy post-DONE starts but reattaches an already live scope', () => {
  const jobs = {
    dead: { status: 'starting', item: { turnId: 'dead', autoContinueAfterDone: true }, scopeUnit: 'dead.scope' },
    live: { status: 'starting', item: { turnId: 'live', autoContinueAfterDone: true }, scopeUnit: 'live.scope' }
  };
  const queues = {};
  const result = reconcileStartingJobs(
    jobs,
    queues,
    (unit) => unit === 'live.scope' ? 4242 : null,
    { dropItem: (item) => Boolean(item && item.autoContinueAfterDone) }
  );

  assert.equal(jobs.dead, undefined);
  assert.equal(queues.dead, undefined);
  assert.equal(jobs.live.status, 'running');
  assert.equal(jobs.live.pid, 4242);
  assert.deepEqual(result.requeuedKeys, []);
  assert.deepEqual(result.droppedKeys, ['dead']);
  assert.deepEqual(result.droppedItems, [{ key: 'dead', item: { turnId: 'dead', autoContinueAfterDone: true } }]);
  assert.deepEqual(result.promotedKeys, ['live']);
});

test('managed continuation is moved ahead of ordinary queued work and can retain pause state', () => {
  const queue = [
    { turnId: 'ordinary-1' },
    { turnId: 'ordinary-2' },
    {
      turnId: 'continuation',
      managedLongTurnContinuation: true,
      managedContinuationPaused: true,
      longTurnCampaignId: 'campaign-1'
    }
  ];
  const moved = moveManagedContinuationToFront(queue, 'campaign-1');

  assert.equal(moved.turnId, 'continuation');
  assert.equal(queue[0].turnId, 'continuation');
  assert.equal(queue[0].managedContinuationPaused, true);
  assert.deepEqual(queue.slice(1).map((item) => item.turnId), ['ordinary-1', 'ordinary-2']);
});

test('auto-enabling on a later enqueue cannot bypass a cap-paused managed continuation', () => {
  const paused = {
    managedLongTurnContinuation: true,
    managedContinuationPaused: true
  };

  assert.equal(shouldHoldManagedQueueHead(paused, {
    autoContinueEnabled: true,
    pauseReason: ''
  }), true);
  assert.equal(shouldHoldManagedQueueHead({
    managedLongTurnContinuation: true,
    managedContinuationPaused: false
  }, {
    autoContinueEnabled: false,
    pauseReason: ''
  }), true);
  assert.equal(shouldHoldManagedQueueHead({ turnId: 'ordinary' }, {
    autoContinueEnabled: false,
    pauseReason: ''
  }), false);
  assert.equal(shouldHoldManagedQueueHead({ turnId: 'ordinary' }, {
    autoContinueEnabled: true,
    pauseReason: 'owner_done'
  }), true);
});

test('completed and legacy owner_done states suppress idle kicks without changing owner Auto', () => {
  const ready = {
    enabled: true,
    pauseReason: '',
    busy: false,
    queueLength: 0,
    hasSeed: true
  };
  assert.equal(shouldScheduleAutoContinue(ready), true);
  assert.equal(shouldScheduleAutoContinue({ ...ready, pauseReason: 'blocked' }), false);
  assert.equal(shouldScheduleAutoContinue({ ...ready, pauseReason: 'completed' }), false);
  assert.equal(shouldScheduleAutoContinue({ ...ready, pauseReason: 'owner_done' }), false);
  assert.equal(shouldScheduleAutoContinue({ ...ready, queueLength: 1 }), false);
});

test('legacy owner_done pauses migrate to explicit completed state', () => {
  const state = {
    activeDone: { enabled: true, count: 4, pauseReason: 'owner_done' },
    offDone: { enabled: false, count: 0, pauseReason: 'owner_done' },
    blocked: { enabled: true, count: 2, pauseReason: 'blocked' },
    active: { enabled: true, count: 1 }
  };

  assert.deepEqual(migrateLegacyOwnerDonePauses(state), ['activeDone', 'offDone']);
  assert.deepEqual(state.activeDone, { enabled: true, count: 4, pauseReason: 'completed', campaignState: 'completed' });
  assert.deepEqual(state.offDone, { enabled: false, count: 0, pauseReason: 'completed', campaignState: 'completed' });
  assert.equal(state.blocked.pauseReason, 'blocked');
  assert.equal(state.active.enabled, true);
});

test('only the exact managed safe-alternative continuation may pass a durable BLOCKED gate', () => {
  const bypass = {
    turnId: 'safe-alternative',
    managedLongTurnContinuation: true,
    managedBlockedContinuation: true,
    managedContinuationPaused: false,
    longTurnCampaignId: 'campaign-a'
  };
  const options = {
    autoContinueEnabled: true,
    pauseReason: 'blocked',
    blockedCampaignId: 'campaign-a',
    blockedContinuationMode: 'safe_alternatives'
  };

  assert.equal(prepareQueueHeadForRun([bypass], options).hold, false);
  assert.equal(prepareQueueHeadForRun([{ ...bypass, longTurnCampaignId: 'campaign-b' }], options).hold, true);
  assert.equal(prepareQueueHeadForRun([{ ...bypass, managedBlockedContinuation: false }], options).hold, true);
  assert.equal(prepareQueueHeadForRun([{ ...bypass, managedContinuationPaused: true }], options).hold, true);
  assert.equal(prepareQueueHeadForRun([bypass], { ...options, autoContinueEnabled: false }).hold, true);
  assert.equal(prepareQueueHeadForRun([bypass], { ...options, pauseReason: 'completed' }).hold, true);
  assert.equal(prepareQueueHeadForRun([bypass], { ...options, blockedContinuationMode: '' }).hold, true);
});

test('verified completion is durable state, not a new synthetic campaign', () => {
  const entry = { enabled: true, count: 4, blockedLongTurnCampaign: { campaignId: 'old' } };
  const item = {
    turnId: 'finished-turn',
    longTurnCampaignId: 'finished-campaign',
    longTurnPlanFile: '/runs/finished.long-turn-plan.md'
  };
  markAutoContinueCampaignCompleted(entry, item, '2026-07-14T15:00:00.000Z');

  assert.equal(entry.enabled, true);
  assert.equal(entry.pauseReason, 'completed');
  assert.equal(entry.campaignState, 'completed');
  assert.equal(entry.blockedLongTurnCampaign, undefined);
  assert.deepEqual(entry.completedLongTurnCampaign, {
    campaignId: 'finished-campaign',
    planFile: '/runs/finished.long-turn-plan.md',
    turnId: 'finished-turn',
    completedAt: '2026-07-14T15:00:00.000Z'
  });
  assert.equal(isAutoContinueCampaignCompleted(entry), true);
  assert.equal(clearAutoContinueCampaignCompleted(entry), true);
  assert.equal(isAutoContinueCampaignCompleted(entry), false);
});

test('completion gate persists before it replaces the live campaign entry', () => {
  const key = 'chat:topic';
  const previous = { enabled: true, count: 2, blockedLongTurnCampaign: { campaignId: 'old' } };
  const autoContinue = { [key]: previous };
  const item = { turnId: 'done-turn', longTurnCampaignId: 'done-campaign' };

  assert.throws(() => commitAutoContinueCampaignCompleted({
    key,
    autoContinue,
    item,
    completedAt: '2026-07-14T15:30:00.000Z',
    persistAutoContinue: () => { throw new Error('disk-full-complete'); }
  }), /disk-full-complete/);
  assert.equal(autoContinue[key], previous);
  assert.equal(autoContinue[key].pauseReason, undefined);

  let durable;
  const result = commitAutoContinueCampaignCompleted({
    key,
    autoContinue,
    item,
    completedAt: '2026-07-14T15:30:00.000Z',
    persistAutoContinue: (snapshot) => { durable = structuredClone(snapshot); }
  });
  assert.notEqual(autoContinue[key], previous);
  assert.equal(autoContinue[key].pauseReason, 'completed');
  assert.equal(durable[key].campaignState, 'completed');
  assert.equal(result.completed.campaignId, 'done-campaign');
});

test('legacy post-DONE migration removes every synthetic sentinel and preserves real FIFO', () => {
  const queue = [
    { turnId: 'owner-1' },
    { turnId: 'old-auto', autoContinueAfterDone: true },
    { turnId: 'owner-2' },
    { turnId: 'new-auto', autoContinueAfterDone: true }
  ];
  const result = purgeAutoContinueAfterDoneItems(queue);

  assert.equal(result.removed, 2);
  assert.deepEqual(result.queue.map((item) => item.turnId), ['owner-1', 'owner-2']);
  assert.deepEqual(queue.map((item) => item.turnId), ['owner-1', 'old-auto', 'owner-2', 'new-auto']);
});

test('oldest prequeued message resumes the exact blocked campaign before lease', () => {
  const queue = [{ turnId: 'owner-answer' }, { turnId: 'later' }];
  let attached = '';
  const prepared = prepareQueueHeadForRun(queue, {
    autoContinueEnabled: true,
    pauseReason: 'blocked',
    isOwnerItem: (item) => item.turnId === 'owner-answer',
    inheritBlockedCampaign: (item) => {
      item.longTurnCampaignId = 'campaign-1';
      attached = item.turnId;
      return true;
    }
  });

  assert.equal(attached, 'owner-answer');
  assert.equal(prepared.inheritedBlockedCampaign, true);
  assert.equal(prepared.pauseReason, '');
  assert.equal(prepared.hold, false);
  assert.equal(queue[0].longTurnCampaignId, 'campaign-1');
});

test('a real owner message may lease after completion while synthetic work stays blocked', () => {
  const real = prepareQueueHeadForRun([{ turnId: 'owner-next' }], {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: (item) => item.turnId === 'owner-next'
  });
  const synthetic = prepareQueueHeadForRun([{ turnId: 'auto', autoContinue: true }], {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: () => false
  });

  assert.equal(real.hold, false);
  assert.equal(real.resumesCompletedCampaign, true);
  assert.equal(synthetic.hold, true);
  assert.equal(synthetic.resumesCompletedCampaign, false);
});

test('only a durable perpetual-cycle baton may pass completion while owner input still wins', () => {
  const cycle = {
    turnId: 'perpetual-cycle',
    autoContinue: true,
    perpetualNewCycle: true
  };
  const direct = prepareQueueHeadForRun([cycle], {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: () => false
  });
  assert.equal(direct.hold, false);
  assert.equal(direct.resumesCompletedCampaign, true);

  const queue = [cycle, { turnId: 'owner-next', fromId: 1 }];
  const ownerFirst = prepareQueueHeadForRun(queue, {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: (item) => item.fromId === 1
  });
  assert.equal(ownerFirst.ownerReordered, true);
  assert.equal(ownerFirst.item.turnId, 'owner-next');
  assert.equal(ownerFirst.resumesCompletedCampaign, true);

  const forged = prepareQueueHeadForRun([{ ...cycle, perpetualNewCycle: false }], {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: () => false
  });
  assert.equal(forged.hold, true);
  assert.equal(forged.resumesCompletedCampaign, false);
});

test('Auto OFF ignores a retained campaign pause for ordinary real work only', () => {
  const ordinary = prepareQueueHeadForRun([{ turnId: 'real-user' }], {
    autoContinueEnabled: false,
    pauseReason: 'completed',
    isOwnerItem: () => false
  });
  const blockedOrdinary = prepareQueueHeadForRun([{ turnId: 'real-user' }], {
    autoContinueEnabled: false,
    pauseReason: 'blocked',
    isOwnerItem: () => false
  });
  const managed = prepareQueueHeadForRun([{
    turnId: 'managed',
    managedLongTurnContinuation: true
  }], {
    autoContinueEnabled: false,
    pauseReason: 'completed'
  });
  const synthetic = prepareQueueHeadForRun([{ turnId: 'synthetic', autoContinue: true }], {
    autoContinueEnabled: false,
    pauseReason: 'completed'
  });

  assert.equal(ordinary.pauseReason, '');
  assert.equal(ordinary.hold, false);
  assert.equal(blockedOrdinary.pauseReason, '');
  assert.equal(blockedOrdinary.hold, false);
  assert.equal(managed.hold, true);
  assert.equal(synthetic.hold, true);
});

test('failed BLOCKED inheritance re-reads a pause cleared by the callback', () => {
  let currentPauseReason = 'blocked';
  const prepared = prepareQueueHeadForRun([{ turnId: 'owner-answer', fromId: 1 }], {
    autoContinueEnabled: true,
    pauseReason: currentPauseReason,
    isOwnerItem: (item) => item.fromId === 1,
    inheritBlockedCampaign: () => {
      currentPauseReason = '';
      return false;
    },
    currentPauseReason: () => currentPauseReason
  });

  assert.equal(prepared.inheritedBlockedCampaign, false);
  assert.equal(prepared.pauseReason, '');
  assert.equal(prepared.hold, false);
});

test('completed gate moves the first real owner message ahead of stale non-owner work', () => {
  const queue = [
    { turnId: 'synthetic', autoContinue: true },
    { turnId: 'other-user', fromId: 2 },
    { turnId: 'owner-next', fromId: 1 }
  ];
  const prepared = prepareQueueHeadForRun(queue, {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: (item) => item.fromId === 1
  });

  assert.equal(prepared.ownerReordered, true);
  assert.equal(prepared.resumesCompletedCampaign, true);
  assert.equal(prepared.hold, false);
  assert.deepEqual(queue.map((item) => item.turnId), ['owner-next', 'synthetic', 'other-user']);
});

test('completed gate holds a real non-owner message', () => {
  const prepared = prepareQueueHeadForRun([{ turnId: 'other-user', fromId: 2 }], {
    autoContinueEnabled: true,
    pauseReason: 'completed',
    isOwnerItem: (item) => item.fromId === 1
  });

  assert.equal(prepared.resumesCompletedCampaign, false);
  assert.equal(prepared.hold, true);
});

test('a synthetic post-DONE item can never impersonate an owner answer to BLOCKED', () => {
  const queue = [{ turnId: 'auto-audit', autoContinue: true, autoContinueAfterDone: true }];
  let inheritCalls = 0;
  const prepared = prepareQueueHeadForRun(queue, {
    autoContinueEnabled: true,
    pauseReason: 'blocked',
    inheritBlockedCampaign: () => {
      inheritCalls += 1;
      return true;
    }
  });

  assert.equal(inheritCalls, 0);
  assert.equal(prepared.inheritedBlockedCampaign, false);
  assert.equal(prepared.hold, true);
});

test('clarification buttons are authorized only for their exact original Telegram user', () => {
  const pending = { authorizedUserId: '1000000001' };

  assert.equal(pendingClarificationAuthorized(pending, '1000000001'), true);
  assert.equal(pendingClarificationAuthorized(pending, '999'), false);
  assert.equal(pendingClarificationAuthorized({}, '1000000001'), false);
});

test('completed cleanup removes every synthetic Auto item and preserves real FIFO', () => {
  const queue = [
    { turnId: 'real-1' },
    { turnId: 'generic-auto', autoContinue: true },
    { turnId: 'legacy-auto', autoContinueAfterDone: true },
    { turnId: 'real-2' }
  ];
  const result = purgeSyntheticAutoContinueItems(queue);

  assert.equal(result.removed, 2);
  assert.deepEqual(result.queue.map((item) => item.turnId), ['real-1', 'real-2']);
  assert.equal(queue.length, 4);
});

test('completed cleanup can retain only the crash-recovery baton for the perpetual cycle', () => {
  const queue = [
    { turnId: 'generic-auto', autoContinue: true },
    { turnId: 'perpetual', autoContinue: true, perpetualNewCycle: true },
    { turnId: 'legacy-auto', autoContinueAfterDone: true },
    { turnId: 'real' }
  ];
  const result = purgeSyntheticAutoContinueItems(queue, { keepPerpetualNewCycle: true });

  assert.equal(result.removed, 2);
  assert.deepEqual(result.queue.map((item) => item.turnId), ['perpetual', 'real']);
});

test('turn identity prefers the immutable turn id over matching chat coordinates', () => {
  assert.equal(isSameTurnItem({ turnId: 'a', chatId: 1 }, { turnId: 'a', chatId: 2 }), true);
  assert.equal(isSameTurnItem({ turnId: 'a', chatId: 1 }, { turnId: 'b', chatId: 1 }), false);
  assert.equal(isSameTurnItem(
    { chatId: 1, threadId: 2, messageId: 3 },
    { chatId: '1', threadId: '2', messageId: '3' }
  ), true);
});

test('Auto OFF commits durable OFF before removing legacy synthetic queue work', () => {
  const key = 'chat:topic';
  const autoContinue = { [key]: { enabled: true, count: 7, revision: 2 } };
  const queues = { [key]: [{ turnId: 'real' }, { turnId: 'legacy', autoContinueAfterDone: true }] };
  const calls = [];
  let durableAuto;
  let durableQueues;
  const result = commitAutoContinueToggle({
    key,
    enabled: false,
    autoContinue,
    queues,
    source: 'test-owner-off',
    userId: 'owner',
    changedAt: '2026-07-14T15:01:00.000Z',
    persistAutoContinue: (snapshot) => { calls.push('auto'); durableAuto = structuredClone(snapshot); },
    persistQueues: (snapshot) => { calls.push('queues'); durableQueues = structuredClone(snapshot); }
  });

  assert.deepEqual(calls, ['auto', 'queues']);
  assert.equal(result.changed, true);
  assert.equal(result.revision, 3);
  assert.equal(durableAuto[key].enabled, false);
  assert.equal(durableAuto[key].lastChangeSource, 'test-owner-off');
  assert.deepEqual(durableQueues[key].map((item) => item.turnId), ['real']);
  assert.equal(autoContinue[key].enabled, false);
  assert.deepEqual(queues[key].map((item) => item.turnId), ['real']);
});

test('Auto OFF failure before its commit never touches queue or live state', () => {
  const key = 'chat:topic';
  const autoContinue = { [key]: { enabled: true, count: 1 } };
  const queues = { [key]: [{ turnId: 'legacy', autoContinueAfterDone: true }] };
  let queueWrites = 0;

  assert.throws(() => commitAutoContinueToggle({
    key,
    enabled: false,
    autoContinue,
    queues,
    persistAutoContinue: () => { throw new Error('disk-full-auto'); },
    persistQueues: () => { queueWrites += 1; }
  }), /disk-full-auto/);
  assert.equal(autoContinue[key].enabled, true);
  assert.equal(queues[key].length, 1);
  assert.equal(queueWrites, 0);
});

test('Auto OFF queue cleanup failure leaves durable and live OFF authoritative', () => {
  const key = 'chat:topic';
  const autoContinue = { [key]: { enabled: true, count: 1 } };
  const queues = { [key]: [{ turnId: 'real' }, { turnId: 'legacy', autoContinueAfterDone: true }] };
  let durableAuto;

  const result = commitAutoContinueToggle({
    key,
    enabled: false,
    autoContinue,
    queues,
    persistAutoContinue: (snapshot) => { durableAuto = structuredClone(snapshot); },
    persistQueues: () => { throw new Error('disk-full-queue'); }
  });
  assert.equal(durableAuto[key].enabled, false);
  assert.equal(autoContinue[key].enabled, false);
  assert.deepEqual(queues[key].map((item) => item.turnId), ['real', 'legacy']);
  assert.match(result.queueCleanupError.message, /disk-full-queue/);
  assert.equal(result.removedQueueItems, 1);
});

test('completed campaign survives OFF then ON and still suppresses hidden scheduling', () => {
  const key = 'chat:topic';
  const completedLongTurnCampaign = {
    campaignId: 'campaign-done',
    planFile: '/runs/done.long-turn-plan.md',
    turnId: 'turn-done',
    completedAt: '2026-07-14T15:00:00.000Z'
  };
  const autoContinue = {
    [key]: {
      enabled: true,
      count: 4,
      revision: 7,
      pauseReason: 'completed',
      campaignState: 'completed',
      completedLongTurnCampaign
    }
  };
  const queues = { [key]: [] };
  let durableAuto;
  const persistAutoContinue = (snapshot) => { durableAuto = structuredClone(snapshot); };

  commitAutoContinueToggle({
    key,
    enabled: false,
    autoContinue,
    queues,
    persistAutoContinue,
    persistQueues: () => {}
  });
  assert.equal(autoContinue[key].enabled, false);
  assert.equal(autoContinue[key].pauseReason, 'completed');
  assert.deepEqual(autoContinue[key].completedLongTurnCampaign, completedLongTurnCampaign);

  commitAutoContinueToggle({
    key,
    enabled: true,
    autoContinue,
    queues,
    persistAutoContinue,
    persistQueues: () => {}
  });
  assert.equal(autoContinue[key].enabled, true);
  assert.equal(durableAuto[key].pauseReason, 'completed');
  assert.equal(shouldScheduleAutoContinue({
    enabled: autoContinue[key].enabled,
    pauseReason: autoContinue[key].pauseReason,
    busy: false,
    queueLength: 0,
    hasSeed: true
  }), false);
});

test('enabling Auto for an already leased new owner task atomically adopts that task', () => {
  const key = 'chat:topic';
  const autoContinue = {
    [key]: {
      enabled: false,
      count: 0,
      revision: 4,
      pauseReason: 'completed',
      campaignState: 'completed',
      completedLongTurnCampaign: { campaignId: 'previous-task' }
    }
  };
  let durable;
  const result = commitAutoContinueToggle({
    key,
    enabled: true,
    clearCompletedForOwnedTask: true,
    autoContinue,
    queues: { [key]: [] },
    persistAutoContinue: (snapshot) => { durable = structuredClone(snapshot); },
    persistQueues: () => {}
  });

  assert.equal(result.changed, true);
  assert.equal(result.clearedCompletedForOwnedTask, true);
  assert.equal(autoContinue[key].enabled, true);
  assert.equal(autoContinue[key].pauseReason, undefined);
  assert.equal(durable[key].completedLongTurnCampaign, undefined);
  assert.equal(durable[key].revision, 5);
});

test('pause clearing persists before live completed state is released', () => {
  const key = 'chat:topic';
  const previous = {
    enabled: true,
    pauseReason: 'completed',
    campaignState: 'completed',
    completedLongTurnCampaign: { campaignId: 'done' }
  };
  const autoContinue = { [key]: previous };

  assert.throws(() => commitAutoContinuePauseClear({
    key,
    expectedReason: 'completed',
    autoContinue,
    persistAutoContinue: () => { throw new Error('disk-full-clear'); }
  }), /disk-full-clear/);
  assert.equal(autoContinue[key], previous);
  assert.equal(autoContinue[key].pauseReason, 'completed');
  assert.equal(autoContinue[key].campaignState, 'completed');

  let durable;
  const result = commitAutoContinuePauseClear({
    key,
    expectedReason: 'completed',
    autoContinue,
    persistAutoContinue: (snapshot) => { durable = structuredClone(snapshot); }
  });
  assert.equal(result.changed, true);
  assert.equal(durable[key].pauseReason, undefined);
  assert.equal(durable[key].campaignState, undefined);
  assert.equal(durable[key].completedLongTurnCampaign, undefined);
  assert.equal(autoContinue[key].pauseReason, undefined);
});

test('blocked pause clear is expected-reason guarded and retains campaign pointer', () => {
  const key = 'chat:topic';
  const blockedLongTurnCampaign = { campaignId: 'blocked-campaign' };
  const previous = {
    enabled: true,
    pauseReason: 'blocked',
    blockedLongTurnCampaign
  };
  const autoContinue = { [key]: previous };
  let writes = 0;

  assert.deepEqual(commitAutoContinuePauseClear({
    key,
    expectedReason: 'completed',
    autoContinue,
    persistAutoContinue: () => { writes += 1; }
  }), { changed: false, reason: 'blocked' });
  assert.equal(writes, 0);
  assert.equal(autoContinue[key], previous);

  assert.throws(() => commitAutoContinuePauseClear({
    key,
    expectedReason: 'blocked',
    autoContinue,
    persistAutoContinue: () => { throw new Error('disk-full-blocked-clear'); }
  }), /disk-full-blocked-clear/);
  assert.equal(autoContinue[key], previous);
  assert.equal(autoContinue[key].pauseReason, 'blocked');

  const result = commitAutoContinuePauseClear({
    key,
    expectedReason: 'blocked',
    autoContinue,
    persistAutoContinue: () => { writes += 1; }
  });
  assert.equal(result.changed, true);
  assert.equal(autoContinue[key].pauseReason, undefined);
  assert.deepEqual(autoContinue[key].blockedLongTurnCampaign, blockedLongTurnCampaign);
  assert.equal(writes, 1);
});

test('job completion keeps ownership when durable lease deletion fails, then retries safely', () => {
  const key = 'chat:topic';
  const state = { jobId: 'job-1', scopeUnit: 'job.scope' };
  const active = new Map([[key, state]]);
  const jobs = { [key]: { jobId: 'job-1', scopeUnit: 'job.scope' }, other: { jobId: 'other' } };
  let attempts = 0;
  const persistJobs = (snapshot) => {
    attempts += 1;
    if (attempts === 1) throw new Error('disk-full-jobs');
    assert.equal(snapshot[key], undefined);
    assert.equal(snapshot.other.jobId, 'other');
  };

  assert.throws(() => commitOwnedJobCompletion({
    key, state, active, jobs, ownershipMatches: () => true, persistJobs
  }), /disk-full-jobs/);
  assert.equal(active.get(key), state);
  assert.equal(jobs[key].jobId, 'job-1');
  assert.equal(state.completed, undefined);

  const committed = commitOwnedJobCompletion({
    key, state, active, jobs, ownershipMatches: () => true, persistJobs
  });
  assert.equal(committed.scopeUnit, 'job.scope');
  assert.equal(active.has(key), false);
  assert.equal(jobs[key], undefined);
  assert.equal(state.completed, true);
  assert.equal(state.finalizing, true);
});

test('starting cancellation persists lease deletion before releasing live ownership', () => {
  const key = 'chat:topic';
  const item = { turnId: 'starting-turn' };
  const record = { status: 'starting', launchToken: 'token', item };
  const placeholder = { launchToken: 'token', item };
  const jobs = { [key]: record, other: { status: 'running' } };
  const active = new Map([[key, placeholder]]);
  const calls = [];
  const result = commitStartingJobCancellation({
    key, jobs, active, record, placeholder,
    persistJobs: (snapshot) => {
      calls.push('persist');
      assert.equal(snapshot[key], undefined);
      assert.equal(active.get(key), placeholder);
      assert.equal(jobs[key], record);
    }
  });

  assert.deepEqual(calls, ['persist']);
  assert.equal(result.record, record);
  assert.equal(jobs[key], undefined);
  assert.equal(active.has(key), false);
  assert.equal(placeholder.stopping, true);
});

test('starting cancellation write failure preserves durable and live retry ownership', () => {
  const key = 'chat:topic';
  const item = { turnId: 'starting-turn' };
  const record = { status: 'starting', launchToken: 'token', item };
  const placeholder = { launchToken: 'token', item };
  const jobs = { [key]: record };
  const active = new Map([[key, placeholder]]);

  assert.throws(() => commitStartingJobCancellation({
    key, jobs, active, record, placeholder,
    persistJobs: () => { throw new Error('disk-full-cancel'); }
  }), /disk-full-cancel/);
  assert.equal(jobs[key], record);
  assert.equal(active.get(key), placeholder);
  assert.equal(placeholder.stopping, undefined);
});

test('stale job owner cannot persist or delete another job lease', () => {
  const key = 'chat:topic';
  const state = { jobId: 'stale' };
  const active = new Map([[key, { jobId: 'current' }]]);
  const jobs = { [key]: { jobId: 'current' } };
  let writes = 0;
  const result = commitOwnedJobCompletion({
    key,
    state,
    active,
    jobs,
    ownershipMatches: () => false,
    persistJobs: () => { writes += 1; }
  });

  assert.equal(result, null);
  assert.equal(writes, 0);
  assert.equal(jobs[key].jobId, 'current');
  assert.equal(active.get(key).jobId, 'current');
});

test('bot wiring recovers durable work before polling and keeps a paused campaign paused', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const constructor = source.indexOf('const botOptions = { polling: false }');
  const recovery = source.lastIndexOf('recoverActiveJobs();');
  const schedule = source.lastIndexOf('scheduleQueuedOnStartup();');
  const polling = source.lastIndexOf('bot.startPolling()');

  assert.ok(constructor >= 0);
  assert.ok(recovery > constructor);
  assert.ok(schedule > recovery);
  assert.ok(polling > schedule);
  assert.match(source, /prepareQueueHeadForRun\(q/);
  assert.match(source, /pauseReason: autoContinuePauseReason\(key\)/);
  assert.match(
    source,
    /handleClarificationCallback\(\s*data,\s*key,\s*chatId,\s*threadId,\s*userId,\s*msg\.message_id,\s*answer\s*\)/
  );
  assert.match(source, /startingLeaseMatches\(key, item, launchToken\)/);
  assert.match(source, /if \(!topicIsBusy\(key\) && \(queues\[key\] \|\| \[\]\)\.length\)/);
  assert.match(source, /if \(topicIsBusy\(key\)\)/);
  assert.match(source, /ensureManagedCampaignForRunningTurn\(key, running\)/);
  assert.match(source, /if \(ensureManagedCampaignForRunningTurn\(key, state\)\)/);
  assert.match(source, /if \(agentJobsSliceControlGroup && agentJobsSliceControlGroup\.startsWith\('\/'\)\)/);
  assert.doesNotMatch(source, /agentJobsSliceControlGroup = '';/);
});

test('idle backlog is dispatched before a clarification offer can become stale', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const intakeStart = source.indexOf('async function flushIntake(key)');
  const intakeEnd = source.indexOf('\nfunction buildTurnItem(', intakeStart);
  const intake = source.slice(intakeStart, intakeEnd);
  const idleStart = intake.indexOf('if (!topicIsBusy(key) && (queues[key] || []).length)');
  const busyStart = intake.indexOf('if (topicIsBusy(key))', idleStart);
  const idle = intake.slice(idleStart, busyStart);

  assert.ok(idleStart >= 0 && busyStart > idleStart);
  const enqueue = idle.indexOf("await enqueueTurnItem(key, item, 'back')");
  const dispatch = idle.indexOf('await runNextQueued(key)', enqueue);
  const recheck = idle.indexOf('findQueuedTurnPosition(key, item)', dispatch);
  const offer = idle.indexOf('createPendingClarification(key, item)', recheck);
  assert.ok(enqueue >= 0 && dispatch > enqueue && recheck > dispatch && offer > recheck);
  assert.match(idle.slice(recheck, offer), /if \(!position\) return/);

  const busy = intake.slice(busyStart);
  assert.match(busy, /createPendingClarification\(key, item\)/);
  assert.doesNotMatch(busy, /runNextQueued\(key\)/);
});

test('topic owner and Telegram administrators can authorize an explicit stop', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const helperStart = source.indexOf('async function isTopicStopAuthorized(');
  const helperEnd = source.indexOf('\nfunction parseIdSet(', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const helperSource = source.slice(helperStart, helperEnd);
  const buildHelper = (ownerCheck, getChatMember, errors = []) => new Function(
    'isAutoContinueControlOwner',
    'bot',
    'safeErrorMessage',
    'console',
    `${helperSource}\nreturn isTopicStopAuthorized;`
  )(
    ownerCheck,
    { getChatMember },
    () => '[REDACTED]',
    { error: (message) => errors.push(message) }
  );

  let lookups = 0;
  const owner = buildHelper(
    (userId) => userId === '10',
    async () => { lookups += 1; return { status: 'member' }; }
  );
  assert.equal(await owner('10', -1001), true);
  assert.equal(lookups, 0);

  for (const status of ['creator', 'administrator']) {
    const administrator = buildHelper(
      () => false,
      async (chatId, userId) => {
        assert.equal(chatId, -1001);
        assert.equal(userId, 20);
        return { status };
      }
    );
    assert.equal(await administrator('20', -1001), true);
  }

  const member = buildHelper(() => false, async () => ({ status: 'member' }));
  assert.equal(await member('30', -1001), false);

  const errors = [];
  const unavailable = buildHelper(
    () => false,
    async () => { throw new Error('Telegram unavailable 123456789:AAabcdefghijklmnop'); },
    errors
  );
  assert.equal(await unavailable('40', -1001), false);
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], /123456789:AAabcdefghijklmnop/);

  assert.match(source, /data === 'cmd:stop_confirm'[\s\S]{0,180}isTopicStopAuthorized\(userId, chatId\)/);
  assert.match(source, /case '\/stop-confirm':[\s\S]{0,220}isTopicStopAuthorized\(msg\.from && msg\.from\.id, msg\.chat\.id\)/);
  assert.match(source, /action === 'now'[\s\S]{0,120}isTopicStopAuthorized\(userId, chatId\)/);
});

test('managed terminal state is persisted before the running job lease is deleted', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const start = source.indexOf("await unpinQueueItem(item, 'completed');");
  const completion = source.indexOf('if (!completeCodexJob(key, state)) return;', start);
  const blocked = source.indexOf('rememberBlockedLongTurnCampaign(key, state)', start);
  const queued = source.indexOf('enqueueManagedContinuationFront(key, item)', start);
  const doneState = source.indexOf('commitAutoContinueCampaignCompleted({', start);

  assert.ok(start >= 0);
  assert.ok(completion > start);
  assert.ok(blocked > start && blocked < completion);
  assert.ok(queued > start && queued < completion);
  assert.ok(doneState > start && doneState < completion);
  assert.doesNotMatch(source, /pauseReason\s*=\s*AUTO_CONTINUE_PAUSE_OWNER_DONE/);
  assert.doesNotMatch(source, /AUTO_CONTINUE_AGENT_CAN_STOP/);
  assert.equal((source.match(/setAutoContinueEnabled\(key, false, \{/g) || []).length, 2);
  assert.match(source, /AUTO_CONTINUE_STOP_AUTHORITY=.*is ignored; only owner OFF\/stop may end Auto/);
  assert.match(source, /AUTO_CONTINUE_ARM_MODE=.*is ignored; Auto is owner-controlled manual state/);
  assert.doesNotMatch(source, /function enqueueAutoContinueAfterDone\(/);
  assert.doesNotMatch(source, /function buildPostDoneAutoContinuePrompt\(/);
  assert.match(source, /callback_data: `cmd:autocont_off:\$\{revision\}`/);
  assert.match(source, /callback_data: `cmd:autocont_on:\$\{revision\}`/);
  assert.match(source, /rejected_legacy_toggle/);
  assert.match(source, /rejected_legacy_resume/);
  assert.match(source, /if \(!isAutoContinueControlOwner\(userId\)\) \{\s*await answer\(\{ text: 'Внедрять уточнение в Auto-ход может только владелец'/s);
  assert.match(source, /data === 'cmd:new'[\s\S]{0,120}if \(!isAutoContinueControlOwner\(userId\)\)/);
  assert.match(source, /case '\/new':[\s\S]{0,120}if \(!isAutoContinueControlOwner\(msg\.from && msg\.from\.id\)\)/);
  assert.match(source, /commitOwnedJobCompletion\(\{/);
  assert.match(source, /commitStartingJobCancellation\(\{/);
});

test('BLOCKED owner clarification is durably leased before the pause is released', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const start = source.indexOf('async function runNextQueued(key)');
  const end = source.indexOf('\nasync function stopTopic(', start);
  const body = source.slice(start, end);
  const inherit = body.indexOf('inheritBlockedCampaign: (candidate) => inheritBlockedLongTurnCampaign');
  const enrichedQueueSave = body.indexOf('saveJsonDurable(queuesFile, queues, { backup: true })', inherit);
  const leaseCreate = body.indexOf("jobs[key] = {\n    status: 'starting'", enrichedQueueSave);
  const leaseSave = body.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', leaseCreate);
  const shift = body.indexOf('q.shift()', leaseSave);
  const shiftedQueueSave = body.indexOf('saveJsonDurable(queuesFile, queues, { backup: true })', shift);
  const pauseClear = body.indexOf('clearAutoContinuePause(key, AUTO_CONTINUE_PAUSE_BLOCKED)', shiftedQueueSave);
  const launch = body.indexOf('runClaimedCodexTurn(key, next, launchToken)', pauseClear);

  assert.ok(inherit >= 0);
  assert.ok(enrichedQueueSave > inherit);
  assert.ok(leaseCreate > enrichedQueueSave);
  assert.ok(leaseSave > leaseCreate);
  assert.ok(shiftedQueueSave > shift && shift > leaseSave);
  assert.ok(pauseClear > shiftedQueueSave);
  assert.ok(launch > pauseClear);
  assert.match(body, /currentPauseReason: \(\) => autoContinuePauseReason\(key\)/);
  assert.doesNotMatch(body, /if \(!preparedHead\.inheritedBlockedCampaign && !next\.autoContinue\)/);
});

test('idle BLOCKED input is queued while unrelated owner-only controls stay guarded', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const intakeStart = source.indexOf('async function flushIntake(key)');
  const intakeEnd = source.indexOf('\nfunction buildTurnItem(', intakeStart);
  const intake = source.slice(intakeStart, intakeEnd);
  const blockedBranch = intake.indexOf('pauseReason === AUTO_CONTINUE_PAUSE_BLOCKED');
  const enqueue = intake.indexOf("await enqueueTurnItem(key, item, 'back')", blockedBranch);
  const runQueued = intake.indexOf('await runNextQueued(key)', enqueue);
  assert.ok(blockedBranch >= 0 && enqueue > blockedBranch && runQueued > enqueue);
  assert.doesNotMatch(intake.slice(blockedBranch, runQueued), /await runCodexTurn\(key, item\)/);

  assert.match(source, /action === 'now' && !\(await isTopicStopAuthorized\(userId, chatId\)\)/);
  assert.match(source, /data === 'cmd:clearqueue'[\s\S]{0,160}if \(!isAutoContinueControlOwner\(userId\)\)/);
  assert.match(source, /case '\/clearqueue':[\s\S]{0,160}if \(!isAutoContinueControlOwner\(msg\.from && msg\.from\.id\)\)/);
  assert.match(source, /function autoContinuePauseReason\(key\) \{[\s\S]{0,260}if \(!entry\.enabled\) return '';/);
  const inheritStart = source.indexOf('function inheritBlockedLongTurnCampaign(key, item)');
  const inheritEnd = source.indexOf('\nfunction inheritRecoveryCampaign(', inheritStart);
  const inheritBody = source.slice(inheritStart, inheritEnd);
  assert.match(inheritBody, /if \(!campaign\) \{[\s\S]{0,360}clearAutoContinuePause\(key, AUTO_CONTINUE_PAUSE_BLOCKED\)/);
  assert.match(inheritBody, /repairBlockedCampaignArtifacts\(key, campaign\)/);
  assert.doesNotMatch(inheritBody, /clearBlockedLongTurnCampaign\(key\)/);
  assert.doesNotMatch(inheritBody, /delete entry\.pauseReason/);
  const toggleStart = source.indexOf('function setAutoContinueEnabled(');
  assert.ok(toggleStart >= 0);
  const toggleEnd = source.indexOf('\nfunction ', toggleStart + 1);
  const toggleBody = source.slice(toggleStart, toggleEnd);
  assert.match(toggleBody, /commitAutoContinueToggle\(\{[\s\S]{0,320}clearCompletedForOwnedTask,/);
});

test('clarification rechecks cancellation epoch after asynchronous queue pinning', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const fn = source.indexOf('async function runClarificationNow(');
  const enqueue = source.indexOf("await enqueueTurnItem(key, item, 'front');", fn);
  const postAwaitCheck = source.indexOf(
    'if (currentCancellationEpoch(key) !== expectedCancellationEpoch)',
    enqueue
  );
  const stateRead = source.indexOf('const state = active.get(key);', enqueue);

  assert.ok(fn >= 0);
  assert.ok(enqueue > fn);
  assert.ok(postAwaitCheck > enqueue && postAwaitCheck < stateRead);
  assert.match(source, /runOwnerTurnNow\([\s\S]{0,220}callbackCancellationEpoch\s*\n\s*\)\.then/);
});

test('the queued-clarification card offers owner and admins an explicit stop-and-run-now button', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const kbStart = source.indexOf('function queuedClarificationKeyboard(');
  const kbEnd = source.indexOf('\nfunction ', kbStart + 1);
  const kb = source.slice(kbStart, kbEnd);
  // All three stable choices must be present, in hook -> now -> queue order.
  const hook = kb.indexOf('clarify:hook:${id}');
  const now = kb.indexOf('clarify:now:${id}');
  const queue = kb.indexOf('clarify:queue:${id}');
  const cancel = kb.indexOf('clarify:cancel:${id}');
  assert.ok(hook >= 0 && now > hook && queue > now && cancel > queue);
  assert.match(kb, /Новым ходом сейчас \(остановить текущий\)/);
  // The card text must explain the new button.
  const txtStart = source.indexOf('function queuedClarificationText(');
  const txt = source.slice(txtStart, source.indexOf('\nasync function handleClarificationCallback', txtStart));
  assert.match(txt, /Новым ходом сейчас/);
  assert.match(txt, /стар(?:ый|ая|ые).*(?:план|очеред)/i);
  assert.doesNotMatch(txt, /Если ход уже доставляет результат, он не обрывается/);
});

test('the queued-clarification card hides Stop-hook when live injection was not offered', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const kbStart = source.indexOf('function queuedClarificationKeyboard(');
  const kbEnd = source.indexOf('\nfunction ', kbStart + 1);
  const kbSource = source.slice(kbStart, kbEnd);
  const buildKeyboard = new Function(
    'autoContinueButton',
    `${kbSource}\nreturn queuedClarificationKeyboard;`
  )(() => ({ text: 'Auto', callback_data: 'cmd:autocont_on:0' }));
  const callbacks = (keyboard) => keyboard.inline_keyboard.flat().map((button) => button.callback_data);

  assert.doesNotMatch(callbacks(buildKeyboard('offer', 'topic', false)).join(' '), /clarify:hook:offer/);
  assert.match(callbacks(buildKeyboard('offer', 'topic', true)).join(' '), /clarify:hook:offer/);

  const textStart = source.indexOf('function queuedClarificationText(');
  const textEnd = source.indexOf('\nasync function clearClarificationCardKeyboard(', textStart);
  const textSource = source.slice(textStart, textEnd);
  const renderText = (liveInjectionOffered) => new Function(
    'trimText',
    'oneLine',
    'firstUserLine',
    'active',
    'canInjectLongTurnClarification',
    'isAutoContinueEnabled',
    `${textSource}\nreturn queuedClarificationText;`
  )(
    (value) => String(value),
    (value) => String(value),
    () => '',
    new Map([['topic', { jobId: 'job-1' }]]),
    () => liveInjectionOffered,
    () => false
  )('topic', { messageText: 'Уточнение' }, 1);

  assert.doesNotMatch(renderText(false), /🔁 В стоп-хук/);
  assert.match(renderText(true), /🔁 В стоп-хук/);
});

test('a terminal clarification callback removes its card keyboard without stale chat noise', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(
    source,
    /handleClarificationCallback\(\s*data,\s*key,\s*chatId,\s*threadId,\s*userId,\s*msg\.message_id,\s*answer\s*\)/
  );

  const helperStart = source.indexOf('async function clearClarificationCardKeyboard(');
  const helperEnd = source.indexOf('\nasync function handleClarificationCallback(', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  const edits = [];
  const clearKeyboard = new Function(
    'bot',
    'telegramRequest',
    'safeErrorMessage',
    'console',
    `${helperSource}\nreturn clearClarificationCardKeyboard;`
  )(
    { editMessageReplyMarkup: async (...args) => { edits.push(args); } },
    async (task) => task(),
    (error) => String(error && error.message || error),
    { error: () => {} }
  );

  assert.equal(await clearKeyboard(-1001, 42), true);
  assert.deepEqual(edits, [[
    { inline_keyboard: [] },
    { chat_id: -1001, message_id: 42 }
  ]]);

  const handlerStart = source.indexOf('async function handleClarificationCallback(');
  const handlerEnd = source.indexOf('\n// === Content-policy circuit breaker', handlerStart);
  const handler = source.slice(handlerStart, handlerEnd);
  assert.match(handler, /userId, cardMessageId, answer\)/);
  assert.match(handler, /clearPendingClarification\(id\);[\s\S]{0,180}clearClarificationCardKeyboard\(chatId, cardMessageId\)/);

  const staleStart = handler.indexOf('if (!pending)');
  const staleEnd = handler.indexOf('if (pending.key !== key)', staleStart);
  const stale = handler.slice(staleStart, staleEnd);
  assert.match(stale, /Уже обработано/);
  assert.match(stale, /clearClarificationCardKeyboard\(chatId, cardMessageId\)/);
  assert.doesNotMatch(stale, /safeSend\(/);

  const takeover = handler.indexOf('const takeover = runOwnerTurnNow(');
  const dismiss = handler.indexOf('await clearClarificationCardKeyboard(chatId, cardMessageId)', takeover);
  assert.ok(takeover >= 0 && dismiss > takeover);
});

test('clarify:now honestly stops the turn instead of downgrading to a same-turn injection', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const fnStart = source.indexOf('async function handleClarificationCallback(');
  const fnEnd = source.indexOf('\n// === Content-policy circuit breaker', fnStart);
  const body = source.slice(fnStart, fnEnd);
  // The shared tail after the hook branch serves ONLY action === 'now'. It must not
  // silently convert the stop into a Stop-hook injection or bail on liveInjectionOffered.
  const hookReturn = body.lastIndexOf("await finishClarificationCallback({ text: `Врезка недоступна; в очереди: ${position}`");
  assert.ok(hookReturn >= 0);
  const tail = body.slice(hookReturn);
  assert.doesNotMatch(tail, /canInjectLongTurnClarification\(/);
  assert.doesNotMatch(tail, /liveInjectionOffered/);
  assert.match(tail, /runOwnerTurnNow\(/);
  // The takeover must become durable before Telegram acknowledges/consumes the
  // callback. Otherwise a crash in that gap loses the owner's stop intent.
  const takeover = tail.indexOf('const takeover = runOwnerTurnNow(');
  const acknowledgement = tail.indexOf("await answer({ text: 'Останавливаю старое");
  assert.ok(takeover >= 0 && acknowledgement > takeover);
  const epochCheck = tail.lastIndexOf('if (currentCancellationEpoch(key) !== callbackCancellationEpoch)', takeover);
  assert.ok(epochCheck >= 0);
  assert.doesNotMatch(tail.slice(epochCheck, takeover), /clearPendingClarification\(id\)/);
  assert.match(tail.slice(takeover, acknowledgement), /\.then\([\s\S]*error/);
  // This is an owner takeover, not a stale-card hint: whichever old job is now
  // active must be superseded instead of protected as an "unrelated" job.
  assert.doesNotMatch(tail, /pendingClarificationTargetMatches\(pending, running\)/);
  assert.doesNotMatch(tail, /pendingClarificationCampaignMatches\(pending, running\)/);
  // The hook branch itself keeps its non-stopping injection path.
  const hookBranch = body.slice(body.indexOf("if (action === 'hook')"), hookReturn);
  assert.match(hookBranch, /canInjectLongTurnClarification\(pending\.key, armedRunning\)/);
});

test('clarify:now supersedes finalizing delivery and all old logical ownership', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const fn = source.indexOf('async function runOwnerTurnNow(');
  const end = source.indexOf('\nasync function runClarificationNow', fn);
  const body = source.slice(fn, end);
  const replacementMark = body.indexOf('state.ownerReplacementRequested = true;');
  const stopFlag = body.indexOf('state.stopping = true;');
  assert.ok(replacementMark >= 0 && stopFlag > replacementMark);
  const firstTerminate = body.indexOf("killJobProcessGroup(state, 'SIGTERM')");
  const hardStopDeadline = body.indexOf('armKillFallback();', firstTerminate);
  const firstAwaitAfterTerminate = body.indexOf('await ', firstTerminate);
  const pinCleanup = body.indexOf('for (const discarded of replaced.discarded)');
  assert.ok(firstTerminate > stopFlag && pinCleanup > firstTerminate);
  assert.ok(hardStopDeadline > firstTerminate && hardStopDeadline < firstAwaitAfterTerminate);
  assert.match(body, /state\.finalizing \|\| isModelRetryWaiting\(state\) \|\| !state\.pid \|\| !isPidAlive\(state\.pid\)/);
  assert.match(body, /finishOwnerReplacedJob\(key, state, 'owner-takeover-no-live-process'\)/);
  assert.doesNotMatch(body, /state\.finalizing[\s\S]{0,900}не прерываю/);
  assert.match(body, /cancelStartingTurn\(key, 'owner-replacement'/);
  assert.match(body, /oldStartingLaunchToken/);
  const cancelStart = source.indexOf('async function cancelStartingTurn(');
  const cancelBody = source.slice(cancelStart, source.indexOf('\nasync function runNextQueued', cancelStart));
  assert.match(cancelBody, /expectedLaunchToken/);
  assert.match(cancelBody, /record\.launchToken/);
  assert.match(body, /replaceQueueWithOwnerTurn\(key, item/);
  assert.doesNotMatch(body, /inheritRecoveryCampaign\(/);

  const finalizeStart = source.indexOf('async function finalizeCodexJob(');
  const finalizeEnd = source.indexOf('\nasync function scheduleModelRateLimitRetry', finalizeStart);
  const finalize = source.slice(finalizeStart, finalizeEnd);
  assert.match(finalize, /finishOwnerReplacedJob\(key, state/);
  assert.match(finalize, /shouldAbort: \(\) => isOwnerReplacementSuperseded\(key, state\)/);

  const voiceStart = source.indexOf('async function sendVoiceIfEnabled(');
  const voiceEnd = source.indexOf('\nfunction prepareSpeechText', voiceStart);
  const voice = source.slice(voiceStart, voiceEnd);
  const synth = voice.indexOf('await synthesizeVoice(');
  const abortAfterSynthesis = voice.indexOf('control.shouldAbort()', synth);
  const sendVoice = voice.indexOf('bot.sendVoice(', synth);
  assert.ok(synth >= 0 && abortAfterSynthesis > synth && sendVoice > abortAfterSynthesis);
  assert.match(voice, /finally[\s\S]*cleanupTtsFile\(voiceFile\)/);
});

test('owner replacement is a durable fresh boundary while policy retry remains non-destructive', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const ownerStart = source.indexOf('async function runOwnerTurnNow(');
  const ownerEnd = source.indexOf('\nasync function runClarificationNow', ownerStart);
  const owner = source.slice(ownerStart, ownerEnd);
  assert.match(owner, /replaceQueueWithOwnerTurn\(key, item/);
  assert.match(owner, /commitAutoContinueOwnerReplacement\(/);
  assert.match(owner, /clearPendingClarificationsForKey\(key\)/);
  assert.match(owner, /clearPendingRetryOffersForKey\(key\)/);
  assert.match(owner, /cancelAutoContinueTimer\(key\)/);

  const runNextStart = source.indexOf('async function runNextQueued(');
  const runNextEnd = source.indexOf('\nasync function stopTopic', runNextStart);
  const runNext = source.slice(runNextStart, runNextEnd);
  const boundary = runNext.indexOf('applyQueuedOwnerReplacementBoundary(key)');
  const prepare = runNext.indexOf('prepareQueueHeadForRun(', boundary);
  assert.ok(boundary >= 0 && prepare > boundary);

  const recoveryStart = source.indexOf('function recoverActiveJobs()');
  const recoveryEnd = source.indexOf('\nfunction createStateFromJobRecord', recoveryStart);
  const recovery = source.slice(recoveryStart, recoveryEnd);
  const recoveredReplacement = recovery.indexOf('owner replacement recovered topic=');
  const recoveredTerm = recovery.indexOf("killJobProcessGroup(state, 'SIGTERM')", recoveredReplacement);
  const recoveredHardStop = recovery.indexOf("killJobProcessGroup(state, 'SIGKILL')", recoveredTerm);
  const recoveredMonitor = recovery.indexOf('startJobMonitors(key, state)', recoveredTerm);
  assert.ok(recoveredReplacement >= 0 && recoveredTerm > recoveredReplacement);
  assert.ok(recoveredHardStop > recoveredTerm && recoveredMonitor > recoveredHardStop);
  assert.match(recovery.slice(recoveredTerm, recoveredMonitor), /setTimeout\([\s\S]*4000\)\.unref\(\)/);

  const policyStart = source.indexOf('async function handlePolicyRetryCallback(');
  const policyEnd = source.indexOf('\nasync function enqueueTurnItem', policyStart);
  const policy = source.slice(policyStart, policyEnd);
  assert.match(policy, /runClarificationNow\(/);
  assert.doesNotMatch(policy, /runOwnerTurnNow\(/);
});

test('owner replacement generation prevents already-running old offer callbacks from resurrecting work', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const modelStart = source.indexOf('async function handleModelSwitchCallback(');
  const modelEnd = source.indexOf('\nfunction clarificationChoiceKeyboard', modelStart);
  const model = source.slice(modelStart, modelEnd);
  assert.match(model, /const callbackCancellationEpoch = currentCancellationEpoch\(key\)/);
  const modelFinalCheck = model.lastIndexOf('currentCancellationEpoch(key) !== callbackCancellationEpoch');
  const modelLaunch = Math.min(
    ...[model.indexOf("await enqueueTurnItem(key, item, 'front')"), model.indexOf('await runCodexTurn(key, item)')]
      .filter((index) => index >= 0)
  );
  assert.ok(modelFinalCheck >= 0 && modelLaunch > modelFinalCheck);

  const policyStart = source.indexOf('async function handlePolicyRetryCallback(');
  const policyEnd = source.indexOf('\nasync function enqueueTurnItem', policyStart);
  const policy = source.slice(policyStart, policyEnd);
  assert.match(policy, /const callbackCancellationEpoch = currentCancellationEpoch\(key\)/);
  const policyFinalCheck = policy.lastIndexOf('currentCancellationEpoch(key) !== callbackCancellationEpoch');
  const policyLaunch = policy.indexOf('await runClarificationNow(');
  assert.ok(policyFinalCheck >= 0 && policyLaunch > policyFinalCheck);
  assert.match(policy.slice(policyLaunch), /callbackCancellationEpoch\s*\)/);

  const clarificationStart = source.indexOf('async function handleClarificationCallback(');
  const clarificationEnd = source.indexOf('\n// === Content-policy circuit breaker', clarificationStart);
  const clarification = source.slice(clarificationStart, clarificationEnd);
  assert.match(
    clarification,
    /await enqueueTurnItem\(pending\.key, pending\.item, 'back'\);\s*\n\s*if \(currentCancellationEpoch\(key\) !== callbackCancellationEpoch\) \{[\s\S]{0,220}finishClarificationCallback\([\s\S]{0,160}return true;/
  );

  // Generation is persisted in every interactive payload. This remains effective
  // across a service crash, where the in-memory cancellation epoch starts over.
  const clarificationCreate = source.slice(
    source.indexOf('function createPendingClarification('),
    source.indexOf('\nfunction pendingClarificationTargetMatches')
  );
  assert.match(clarificationCreate, /ownerReplacementGeneration: ownerReplacementGeneration\(key\)/);
  assert.match(clarification, /pending\.ownerReplacementGeneration[\s\S]{0,100}ownerReplacementGeneration\(key\)/);
  assert.match(model, /pending\.ownerReplacementGeneration[\s\S]{0,100}ownerReplacementGeneration\(key\)/);
  assert.match(policy, /pending\.ownerReplacementGeneration[\s\S]{0,100}ownerReplacementGeneration\(key\)/);

  const modelCreate = source.slice(
    source.indexOf('function createPendingModelSwitch('),
    source.indexOf('\nfunction modelSwitchOfferKeyboard')
  );
  const policyCreate = source.slice(
    source.indexOf('function createPendingPolicyRetry('),
    source.indexOf('\nfunction policyBlockedText')
  );
  assert.match(modelCreate, /generation = ownerReplacementGeneration\(key\)/);
  assert.match(modelCreate, /ownerReplacementGeneration: Math\.max\(0, Number\(generation \|\| 0\)\)/);
  assert.match(policyCreate, /generation = ownerReplacementGeneration\(key\)/);
  assert.match(policyCreate, /ownerReplacementGeneration: Math\.max\(0, Number\(generation \|\| 0\)\)/);
});

test('owner replacement cancels pre-click intake while preserving post-click queue generations', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const intake = source.slice(
    source.indexOf('async function handleUserMessage('),
    source.indexOf('\nfunction readCodexSessionLogDelta')
  );
  const captured = intake.indexOf('ownerReplacementGeneration: ownerReplacementGeneration(key)');
  const build = intake.indexOf('prompt = await buildPrompt(msgs)');
  const staleCheck = intake.indexOf('intakeGeneration < ownerReplacementGeneration(key)', build);
  const tag = intake.indexOf('item.ownerReplacementGeneration = intakeGeneration', staleCheck);
  assert.ok(captured >= 0 && build > captured && staleCheck > build && tag > staleCheck);

  const owner = source.slice(
    source.indexOf('async function runOwnerTurnNow('),
    source.indexOf('\nasync function runClarificationNow')
  );
  const durableReplace = owner.indexOf('replaceQueueWithOwnerTurn(key, item, generation)');
  const cancelBuffer = owner.indexOf('cancelSupersededIntakeBuffer(key, generation)', durableReplace);
  const firstAwait = owner.indexOf('await ');
  assert.ok(durableReplace >= 0 && cancelBuffer > durableReplace && firstAwait > cancelBuffer);

  const boundary = source.slice(
    source.indexOf('function applyQueuedOwnerReplacementBoundary('),
    source.indexOf('\nfunction isSameTurnItem', source.indexOf('function applyQueuedOwnerReplacementBoundary('))
  );
  assert.match(boundary, /applyOwnerReplacementQueueBoundary\(queues\[key\] \|\| \[\], replacement, currentGeneration\)/);
  assert.doesNotMatch(boundary, /queues\[key\] = \[replacement\]/);
});

test('an in-flight Auto kick cannot overtake the durable owner replacement', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const run = source.slice(
    source.indexOf('async function runAutoContinue('),
    source.indexOf('\nfunction startingLeaseMatches')
  );
  const generation = run.indexOf('const kickOwnerGeneration = ownerReplacementGeneration(key)');
  const send = run.indexOf('await safeSend(', generation);
  const queueCheck = run.indexOf('queued = queues[key] || []', send);
  const ownerCheck = run.indexOf('queuedOwnerItem = queued.find(', queueCheck);
  const recheck = run.indexOf('ownerReplacementGeneration(key) !== kickOwnerGeneration', ownerCheck);
  const launch = run.indexOf('await runCodexTurn(key, item)', recheck);
  assert.ok(generation >= 0 && send > generation && queueCheck > send && ownerCheck > queueCheck && recheck > ownerCheck && launch > recheck);
});

test('owner replacement releases async retry and finalizer states without waiting on Telegram cleanup', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const finish = source.slice(
    source.indexOf('async function finishOwnerReplacedJob('),
    source.indexOf('\nasync function finalizeCodexJob')
  );
  const cleanup = finish.indexOf("unpinQueueItem(state.item, 'owner-replaced').catch");
  const complete = finish.indexOf('completeCodexJob(key, state)', cleanup);
  assert.ok(cleanup >= 0 && complete > cleanup);
  assert.doesNotMatch(finish.slice(cleanup, complete), /await unpinQueueItem/);

  const retry = source.slice(
    source.indexOf('async function retryModelRateLimitedTurn('),
    source.indexOf('\n// Canonical durable handoff', source.indexOf('async function retryModelRateLimitedTurn('))
  );
  assert.match(retry, /isOwnerReplacementSuperseded\(key, state\)[\s\S]{0,180}finishOwnerReplacedJob/);

  const finalize = source.slice(
    source.indexOf('async function finalizeCodexJob('),
    source.indexOf('\n// LEAK FIX', source.indexOf('async function finalizeCodexJob('))
  );
  assert.match(finalize, /finally \{[\s\S]{0,400}finishOwnerReplacedJob\(key, state, 'finalize-finally'\)/);

  const schedulerStart = source.indexOf('async function scheduleModelRateLimitRetry(');
  const scheduler = source.slice(
    schedulerStart,
    source.indexOf('\n// OPUS PARALLEL REACH-THROUGH', schedulerStart)
  );
  assert.match(scheduler, /after-fallback-notice/);
  assert.match(scheduler, /before-model-retry-timer/);
});

test('old finalizers stamp offers with their captured generation and suppress them after takeover', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const giveUp = source.slice(
    source.indexOf('async function giveUpCodexTurn('),
    source.indexOf('\nfunction scheduleRecoveredModelRetry')
  );
  assert.match(giveUp, /const stateGeneration = Math\.max/);
  assert.match(giveUp, /createPendingModelSwitch\(key, originalItem, target, stateGeneration\)/);
  assert.match(giveUp, /shouldAbort: \(\) => isOwnerReplacementSuperseded\(key, state\)/);
  assert.match(giveUp, /giveUpDelivery\.aborted[\s\S]{0,160}discardOffer/);

  const policy = source.slice(
    source.indexOf('async function tripPolicyCircuitBreaker('),
    source.indexOf('\nasync function offerPolicyRephrasings')
  );
  const generate = policy.indexOf('await generatePolicyRephrasings');
  const superseded = policy.indexOf("finishOwnerReplacedJob(key, state, 'policy-rephrase-generation')", generate);
  const create = policy.indexOf('createPendingPolicyRetry(key, item, rephrasings, stateGeneration)', superseded);
  assert.ok(generate >= 0 && superseded > generate && create > superseded);
});

test('owner replacement launch and stale file suppression are not blocked by cosmetic delivery', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const runNext = source.slice(
    source.indexOf('async function runNextQueued('),
    source.indexOf('\nasync function stopTopic')
  );
  assert.match(runNext, /if \(next\.ownerReplacementTurn\)[\s\S]{0,260}safeSend\([\s\S]{0,160}\.catch/);

  const cancel = source.slice(
    source.indexOf('async function cancelStartingTurn('),
    source.indexOf('\nasync function runNextQueued')
  );
  assert.match(cancel, /options\.deferUnpin/);

  const files = source.slice(
    source.indexOf('async function deliverAgentFiles('),
    source.indexOf('\nasync function sendVoiceIfEnabled')
  );
  const stat = files.indexOf('await optionalFileStat(filePath)');
  const afterStat = files.indexOf('if (shouldAbort()) return;', stat);
  const catchBlock = files.indexOf('catch (err)', stat);
  const catchAbort = files.indexOf('if (shouldAbort()) return;', catchBlock);
  assert.ok(stat >= 0 && afterStat > stat && catchBlock > afterStat && catchAbort > catchBlock);
});

test('owner replacement starts a fresh native session but carries project goals as a structured clarification handoff', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const prepare = source.slice(
    source.indexOf('function prepareOwnerReplacementItem('),
    source.indexOf('\nfunction queuedOwnerReplacementItem', source.indexOf('function prepareOwnerReplacementItem('))
  );
  assert.match(prepare, /item\.forceFreshSessionOnce = true/);
  assert.match(prepare, /prepareOwnerReplacementContinuationContext\(key, item, normalizedGeneration\)/);

  const handoff = source.slice(
    source.indexOf('function appendOwnerReplacementContextNotice('),
    source.indexOf('\nfunction appendSessionResetNotice', source.indexOf('function appendOwnerReplacementContextNotice('))
  );
  assert.match(handoff, /project, goals, decisions, completed work and unresolved requirements remain active/);
  assert.match(handoff, /latest User message above as the newest clarification or correction/);
  assert.match(handoff, /Previous active owner request/);
  assert.match(handoff, /Current managed plan snapshot/);
  assert.match(handoff, /buildEngineSwitchSessionSummary\(source\.sessionId, source\.engine\)/);

  const launch = source.slice(
    source.indexOf('async function runCodexTurnClaimed('),
    source.indexOf('\nfunction buildCodexWrapperScript')
  );
  assert.match(launch, /const forceFreshSessionPending = Boolean\(item\.forceFreshSessionOnce\)/);
  assert.match(launch, /detachBlockedContinuationSession\(key\)/);
  assert.match(launch, /settings\.rememberContext && !forceFreshSessionPending/);
});

test('topic project binding is injected into prompts and controls the real agent working directory', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const prompt = source.slice(
    source.indexOf('async function buildPrompt('),
    source.indexOf('\nasync function handleTopicExcelReplacement')
  );
  const project = prompt.indexOf('topicProjectPromptSection(memoryKey, text)');
  const memory = prompt.indexOf('topicMemoryPromptSection(memoryKey, text)');
  const user = prompt.indexOf('User message:');
  assert.ok(project >= 0 && memory > project && user > memory);

  const launch = source.slice(
    source.indexOf('async function runCodexTurnClaimed('),
    source.indexOf('\nfunction buildCodexWrapperScript')
  );
  // Declared with `let`: the resume preflight may realign the spelling onto a bind-mount twin
  // (same physical directory) so a live session is not thrown away. Origin stays the binding.
  assert.match(launch, /\b(?:const|let) runWorkdir = attachTopicProjectBinding\(key, item\)/);
  assert.match(launch, /buildClaudeArgs\([\s\S]{0,220}runWorkdir\)/);
  assert.match(launch, /buildCodexArgs\([\s\S]{0,260}workdir: runWorkdir/);
  assert.match(launch, /spawn\([\s\S]{0,260}cwd: runWorkdir/);
});

test('startup repairs or removes session mappings that have no engine metadata', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const repair = source.slice(
    source.indexOf('function repairSessionMappings('),
    source.indexOf('\nfunction cleanupStaleClaudeHealthProbes')
  );
  assert.match(repair, /inferSessionEngineFromDisk\(sessionId\)/);
  assert.match(repair, /delete sessions\[key\]/);
  assert.match(repair, /saveJsonDurable\(sessionEnginesFile, sessionEngines/);
  assert.ok(source.indexOf('repairSessionMappings();') < source.indexOf('recoverActiveJobs();'));
});

test('exhausted-model offer starts auto retry and exposes only a stop control', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const keyboardSource = source.slice(
    source.indexOf('function modelSwitchOfferKeyboard('),
    source.indexOf('\n// Handle the user', source.indexOf('function modelSwitchOfferKeyboard('))
  );
  const keyboard = new Function(
    'modelAutoRetryIntervalLabel',
    `${keyboardSource}\nreturn modelSwitchOfferKeyboard;`
  )(() => '5 мин');
  const active = keyboard('abc123', { label: 'Opus 5' });
  assert.equal(active.inline_keyboard[0].length, 2);
  assert.equal(active.inline_keyboard[0][0].callback_data, 'switchmodel:retry:abc123');
  assert.equal(active.inline_keyboard[0][1].callback_data, 'switchmodel:auto:abc123');
  assert.match(active.inline_keyboard[0][1].text, /Остановить автоповтор/);
  const stopped = keyboard('abc123', { label: 'Opus 5' }, false);
  assert.equal(stopped.inline_keyboard[0].length, 1);
  assert.equal(
    stopped.inline_keyboard.flat().some((button) => button.callback_data === 'switchmodel:auto:abc123'),
    false
  );

  const create = source.slice(
    source.indexOf('function createPendingModelSwitch('),
    source.indexOf('\nfunction modelSwitchOfferKeyboard', source.indexOf('function createPendingModelSwitch('))
  );
  assert.match(create, /autoRetryEnabled: true/);
  assert.match(create, /schedulePendingModelAutoRetry\(id, 1000\)/);

  const callback = source.slice(
    source.indexOf('async function handleModelSwitchCallback('),
    source.indexOf('\nfunction clarificationChoiceKeyboard', source.indexOf('async function handleModelSwitchCallback('))
  );
  assert.match(callback, /\['go', 'cancel', 'retry', 'auto'\]/);
  assert.match(callback, /if \(!pending\.autoRetryEnabled\)/);
  assert.match(callback, /pending\.autoRetryEnabled = false/);
  assert.doesNotMatch(callback, /pending\.autoRetryEnabled = true/);
  assert.match(source, /handleModelSwitchCallback\(data, key, chatId, threadId, userId, msg\.message_id, answer\)/);

  const sync = source.slice(
    source.indexOf('async function syncPendingModelSwitchOfferKeyboards('),
    source.indexOf('\nasync function finishModelAutoRetrySuccess', source.indexOf('async function syncPendingModelSwitchOfferKeyboards('))
  );
  assert.match(sync, /pending\.offerMessageId/);
  assert.match(sync, /updateModelSwitchOfferKeyboard\(/);
  assert.match(source, /syncPendingModelSwitchOfferKeyboards\(\)\.catch/);
});

test('model auto retry survives restart, avoids duplicate jobs, and stops on success or owner replacement', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const persistence = source.slice(
    source.indexOf('const pendingSwitchesFile'),
    source.indexOf('loadPendingSwitches();') + 'loadPendingSwitches();'.length
  );
  assert.match(persistence, /MODEL_AUTO_RETRY_INTERVAL_MS/);
  assert.match(persistence, /p\.autoRetryEnabled[\s\S]*schedulePendingModelAutoRetry\(id, delay\)/);
  assert.match(persistence, /pendingAutoRetryHasDurableOwner/);
  assert.match(persistence, /p\.autoRetryInFlight && !durableOwner[\s\S]*p\.autoRetryInFlight = false/);
  assert.match(persistence, /const restored = \[\][\s\S]*for \(const \[id, p, durableOwner\] of restored\)/);
  assert.match(persistence, /!p\.autoRetryEnabled[\s\S]*PENDING_SWITCH_TTL_MS/);

  const runner = source.slice(
    source.indexOf('async function runPendingModelAutoRetry('),
    source.indexOf('\nasync function updateModelSwitchOfferKeyboard', source.indexOf('async function runPendingModelAutoRetry('))
  );
  assert.match(runner, /if \(topicIsBusy\(pending\.key\)\)/);
  assert.match(runner, /MODEL_AUTO_RETRY_BUSY_RECHECK_MS/);
  assert.match(runner, /freshModelRetryItem\(pending\.item, id, pending\.autoRetryAttempts\)/);

  const giveUp = source.slice(
    source.indexOf('async function giveUpCodexTurn('),
    source.indexOf('\nfunction scheduleRecoveredModelRetry')
  );
  const autoRetry = giveUp.indexOf('handleFailedModelAutoRetry(key, state, item, reason, details)');
  const genericAuto = giveUp.indexOf('shouldKeepUnresolvedCampaign(', autoRetry);
  assert.ok(autoRetry >= 0 && genericAuto > autoRetry);

  const success = source.slice(
    source.indexOf('async function finalizeCodexJob('),
    source.indexOf('\n// LEAK FIX', source.indexOf('async function finalizeCodexJob('))
  );
  assert.match(success, /after-final-voice[\s\S]*finishModelAutoRetrySuccess\(key, item\)/);

  const clear = source.slice(
    source.indexOf('function clearPendingRetryOffersForKey('),
    source.indexOf('\nconst panelState', source.indexOf('function clearPendingRetryOffersForKey('))
  );
  assert.match(clear, /clearPendingModelAutoRetryTimer\(id\)/);
});


test('model-switch cards follow the current topic selection and stale callbacks must refresh first', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const helpers = source.slice(
    source.indexOf('function modelSwitchSelectionForSettings('),
    source.indexOf('\nfunction createPendingModelSwitch(', source.indexOf('function modelSwitchSelectionForSettings('))
  );
  assert.match(helpers, /sourceRoutePreference/);
  assert.match(helpers, /sourceEngine/);
  assert.match(helpers, /sourceModel/);
  assert.match(helpers, /otherModelPreset\(selection\.engine, selection\.model\)/);
  assert.match(helpers, /updateModelSwitchOfferKeyboard\(/);

  const create = source.slice(
    source.indexOf('function createPendingModelSwitch('),
    source.indexOf('\nfunction modelSwitchOfferKeyboard', source.indexOf('function createPendingModelSwitch('))
  );
  assert.match(create, /sourceSelection = modelSwitchSelectionForSettings/);
  assert.match(create, /sourceRoutePreference: sourceSelection\.routePreference/);
  assert.match(create, /target: otherModelPreset\(sourceSelection\.engine, sourceSelection\.model\)/);

  const callback = source.slice(
    source.indexOf('async function handleModelSwitchCallback('),
    source.indexOf('\nfunction clarificationChoiceKeyboard', source.indexOf('async function handleModelSwitchCallback('))
  );
  assert.match(callback, /pendingModelSwitchMatchesCurrentSettings/);
  assert.match(callback, /Карточка обновлена/);
  assert.ok(
    callback.indexOf('pendingModelSwitchMatchesCurrentSettings') < callback.indexOf("if (action === 'auto')"),
    'stale selection must be checked before any callback action'
  );

  const setter = source.slice(
    source.indexOf('function setTopicScopedSettings('),
    source.indexOf('\nfunction cycleSetting', source.indexOf('function setTopicScopedSettings('))
  );
  assert.match(setter, /refreshPendingModelSwitchesForTopic\(topicKey, effective\)/);
});

test('provider-wait readiness does not leave model auto-retry in flight', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const failure = source.slice(
    source.indexOf('async function handleFailedModelAutoRetry('),
    source.indexOf('\n// --- Cross-model switch offer', source.indexOf('async function handleFailedModelAutoRetry('))
  );
  const clearAt = failure.indexOf('pending.autoRetryInFlight = false');
  const completeAt = failure.indexOf('completeCodexJob(key, state)');
  const scheduleAt = failure.indexOf('schedulePendingModelAutoRetry(id, retryDelayMs)');
  assert.ok(clearAt >= 0 && completeAt > clearAt && scheduleAt > completeAt);
  assert.match(failure, /const retryable = details\.kind !== 'process_lost'/);
  assert.doesNotMatch(failure, /details\.kind === 'provider_wait'[\s\S]*?autoRetryEnabled = false/);
});

test('a busy FreeModel key requeues the exact turn before releasing starting ownership', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const helper = source.slice(
    source.indexOf('async function finishUnavailableStartingRoute('),
    source.indexOf('  const target = otherModelPreset(', source.indexOf('async function finishUnavailableStartingRoute('))
  );
  const busyGate = helper.indexOf('if (route.freeModelKeyBusy)');
  const queueWrite = helper.indexOf('saveJsonDurable(queuesFile, queues, { backup: true })', busyGate);
  const deleteLease = helper.indexOf('delete jobs[key]', queueWrite);
  const jobsWrite = helper.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', deleteLease);
  const retry = helper.indexOf('runNextQueued(key)', jobsWrite);
  assert.ok(busyGate >= 0 && queueWrite > busyGate && deleteLease > queueWrite && jobsWrite > deleteLease && retry > jobsWrite);
  assert.match(helper, /retryAfterMs \|\| 1000/);
  assert.match(helper, /freemodel key busy route released/);
  assert.doesNotMatch(helper, /createPendingModelSwitch|safeSend|updateModelSwitchOfferKeyboard/);

  const launch = source.slice(
    source.indexOf('async function runCodexTurnClaimed('),
    source.indexOf('function buildCodexWrapperScript', source.indexOf('async function runCodexTurnClaimed('))
  );
  assert.match(launch, /reserveFreeModelSelectedOrAlternative\(key, item, settings, route, jobId\)/);
  assert.match(launch, /route\.freeModelKeyBusy \|\| item\.modelAutoRetryOfferId/);
});

test('unavailable pre-spawn routing releases the starting lease before Telegram delivery', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const helper = source.slice(
    source.indexOf('async function finishUnavailableStartingRoute('),
    source.indexOf('\nasync function runCodexTurn(', source.indexOf('async function finishUnavailableStartingRoute('))
  );
  const create = helper.indexOf('createPendingModelSwitch(');
  const deleteLease = helper.indexOf('delete jobs[key]', create);
  const persistLease = helper.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', deleteLease);
  const sendCard = helper.indexOf('safeSend(', persistLease);
  assert.ok(create >= 0 && deleteLease > create && persistLease > deleteLease && sendCard > persistLease);
  assert.match(helper, /schedulePendingModelAutoRetry\(offerId, retryAfterMs\)/);
  assert.match(helper, /unavailable starting route released/);
  assert.doesNotMatch(helper.slice(0, sendCard), /await safeSend|await sendLong/);

  const launch = source.slice(
    source.indexOf('async function runCodexTurnClaimed('),
    source.indexOf('\nfunction buildCodexWrapperScript', source.indexOf('async function runCodexTurnClaimed('))
  );
  const readiness = launch.indexOf('const readinessError = agentRouteReadinessError(route)');
  const earlyRelease = launch.indexOf('finishUnavailableStartingRoute(', readiness);
  const sessionPrep = launch.indexOf('prepareSessionForResume(', readiness);
  const agentStart = launch.indexOf('console.log(`agent start engine=', readiness);
  const spawn = launch.indexOf('const child = spawn(', readiness);
  assert.ok(readiness >= 0 && earlyRelease > readiness && sessionPrep > earlyRelease);
  assert.ok(agentStart > earlyRelease && spawn > agentStart);

  const fresh = source.slice(
    source.indexOf('function freshModelRetryItem('),
    source.indexOf('\nfunction schedulePendingModelAutoRetry', source.indexOf('function freshModelRetryItem('))
  );
  assert.match(fresh, /delete item\.autoContinueRecoveryRetry/);
  assert.match(fresh, /delete item\.autoContinueRecoveryFromRouteStart/);
  assert.match(fresh, /delete item\.autoContinueRecoveryFromFreeModel/);
});

test('an unavailable existing model auto-retry releases starting before any Telegram work', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  const helper = source.slice(
    source.indexOf('async function finishUnavailableStartingRoute('),
    source.indexOf('\nasync function runCodexTurn(', source.indexOf('async function finishUnavailableStartingRoute('))
  );
  assert.match(helper, /const existingOfferId = String\(item && item\.modelAutoRetryOfferId \|\| ''\)/);
  assert.match(helper, /pending = offerId \? pendingModelSwitches\.get\(offerId\) : null/);
  assert.match(helper, /clearPendingModelAutoRetryTimer\(offerId\)/);
  assert.match(helper, /pending\.autoRetryInFlight = false/);
  assert.match(helper, /reused=\$\{createdOffer \? 0 : 1\}/);

  const createBranch = helper.indexOf('if (!pending || pending.key !== key)');
  const createOffer = helper.indexOf('createPendingModelSwitch(', createBranch);
  const reuseBranch = helper.indexOf('} else {', createOffer);
  const deleteLease = helper.indexOf('delete jobs[key]', reuseBranch);
  const persistLease = helper.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', deleteLease);
  const updateKeyboard = helper.indexOf('updateModelSwitchOfferKeyboard(', persistLease);
  const sendCard = helper.indexOf('safeSend(', persistLease);
  assert.ok(createBranch >= 0 && createOffer > createBranch && reuseBranch > createOffer);
  assert.ok(deleteLease > reuseBranch && persistLease > deleteLease);
  assert.ok(updateKeyboard > persistLease && sendCard > persistLease);
  assert.doesNotMatch(helper.slice(reuseBranch, deleteLease), /createPendingModelSwitch\(/);

  const launch = source.slice(
    source.indexOf('async function runCodexTurnClaimed('),
    source.indexOf('\nfunction buildCodexWrapperScript', source.indexOf('async function runCodexTurnClaimed('))
  );
  assert.match(
    launch,
    /readinessError && route\.unavailable[\s\S]*?\(route\.freeModelKeyBusy \|\| item\.modelAutoRetryOfferId \|\| !isAutoContinueEnabled\(key\)\)/
  );
});
