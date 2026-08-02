'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadJsonWithBackup, saveJsonDurable } = require('../lib/durable-json');
const { claudeStallTimeoutMs } = require('../lib/claude-stall-window');
const {
  BLOCKED_MARKER,
  buildInitialLongTurnState,
  evaluateLongTurnDirect,
  PLAN_SENTINEL
} = require('../lib/long-turn-stop');

const {
  buildRetryStartingLease,
  claimContextOverflowRetry,
  isDurableRetryWaiting,
  reconcileStartingJobs,
  shouldKeepUnresolvedCampaign
} = require('../lib/turn-lifecycle');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const durableSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'durable-json.js'), 'utf8');
const sanitizerSource = fs.readFileSync(path.join(__dirname, '..', 'tools', 'freemodel-sanitizer.js'), 'utf8');

function functionSource(name, nextMarker) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const end = nextMarker ? source.indexOf(nextMarker, start) : -1;
  return source.slice(start, end > start ? end : undefined);
}

test('Claude thinking heartbeat refreshes its timestamp without growing the progress list', () => {
  const appendProgress = new Function(
    `${functionSource('appendProgress', '\nfunction renderProgressLine')}\nreturn appendProgress;`
  )();
  const heartbeat = 'Модель размышляет — поток идёт';
  const state = { progressLines: [`99:99:99 ${heartbeat}`] };

  appendProgress(state, heartbeat, { refreshDuplicate: true });

  assert.equal(state.progressLines.length, 1);
  assert.match(state.progressLines[0], /^\d{2}:\d{2}:\d{2} Модель размышляет — поток идёт$/);
  assert.notEqual(state.progressLines[0], `99:99:99 ${heartbeat}`);

  const ordinary = { progressLines: ['99:99:99 обычный дубль'] };
  appendProgress(ordinary, 'обычный дубль');
  assert.deepEqual(ordinary.progressLines, ['99:99:99 обычный дубль']);

  const claudeHandler = functionSource('handleClaudeJsonLine', '\nfunction handleClaudeAssistantMessage');
  assert.match(
    claudeHandler,
    /subtype === 'thinking_tokens'[\s\S]*?appendProgress\(state, 'Модель размышляет — поток идёт', \{ refreshDuplicate: true \}\)/
  );
});

test('direct Claude no-init watchdog restarts locally without penalising a route key', () => {
  const poll = functionSource('pollCodexJob', '\nfunction observeCodexStderr');
  assert.match(poll, /const directClaudeNoInit =/);
  assert.match(poll, /!leasedProxy[\s\S]*?!firstAt[\s\S]*?CLAUDE_NO_INIT_TIMEOUT_MS/);
  assert.match(poll, /Claude no-init timeout:[\s\S]*?persistJobState[\s\S]*?killJobProcessGroup/);
  assert.doesNotMatch(
    poll.slice(poll.indexOf('const directClaudeNoInit ='), poll.indexOf('// Hung-process watchdog')),
    /markRouteFailure/
  );

  const isLocalProcessLostError = new Function(
    `${functionSource('isLocalProcessLostError', '\nfunction isClaudeRelayLikeRouteLabel')}\nreturn isLocalProcessLostError;`
  )();
  assert.equal(isLocalProcessLostError('Claude no-init timeout: no local events for 2 мин'), true);
  assert.equal(isLocalProcessLostError('Маршрут завис: нет событий 2 мин'), false);

  const retry = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(retry, /kind !== 'process_lost'/);
  assert.match(retry, /kind === 'process_lost'[\s\S]*?LOCAL_PROCESS_LOST_MAX_RETRIES/);
});

test('Codex silent-stream watchdog expires local-only starts and preserves active turns', () => {
  const decide = new Function(
    'CODEX_FIRST_PROGRESS_TIMEOUT_MS',
    'CODEX_STALL_TIMEOUT_MS',
    'CODEX_CURRENT_TURN_EVENT_SKEW_MS',
    `${functionSource('codexStallDecision', '\nasync function pollCodexJob')}\nreturn codexStallDecision;`
  )(4 * 60 * 1000, 12 * 60 * 1000, 5 * 1000);

  const startedAt = 1_000_000;
  assert.deepEqual(decide({ startedAt }, startedAt + 4 * 60 * 1000), {
    expired: false,
    phase: 'first_progress',
    staleForMs: 4 * 60 * 1000,
    timeoutMs: 4 * 60 * 1000
  });
  assert.equal(decide({ startedAt }, startedAt + 4 * 60 * 1000 + 1).expired, true);

  const replayedHistoricalEvent = decide({
    startedAt,
    lastCodexSubstantiveEventAt: startedAt - 60 * 60 * 1000
  }, startedAt + 3 * 60 * 1000);
  assert.equal(replayedHistoricalEvent.phase, 'first_progress');
  assert.equal(replayedHistoricalEvent.expired, false);

  const substantiveAt = startedAt + 30_000;
  assert.equal(decide({ startedAt, lastCodexSubstantiveEventAt: substantiveAt }, substantiveAt + 11 * 60 * 1000).expired, false);
  assert.equal(decide({ startedAt, lastCodexSubstantiveEventAt: substantiveAt }, substantiveAt + 12 * 60 * 1000 + 1).expired, true);
  assert.equal(decide({ startedAt, lastCodexSubstantiveEventAt: substantiveAt }, substantiveAt + 12 * 60 * 1000 + 1).phase, 'mid_turn');

  const poll = functionSource('pollCodexJob', '\nfunction observeCodexStderr');
  assert.match(poll, /state\.engine === ENGINE_CODEX[\s\S]*?codexStallDecision\(state\)/);
  assert.match(poll, /Маршрут Codex завис:[\s\S]*?persistJobState[\s\S]*?killJobProcessGroup/);

  const handler = functionSource('handleCodexJsonLine', '\nfunction isClaudeModelProgressEvent');
  assert.match(handler, /itemType && itemType !== 'error'[\s\S]*?lastCodexSubstantiveEventAt = now/);
  assert.doesNotMatch(handler, /type === 'turn\.started'[\s\S]*?lastCodexSubstantiveEventAt = now/);

  const sessionHandler = functionSource('handleCodexSessionLogLine', '\nfunction sessionLogFunctionCallProgress');
  assert.match(sessionHandler, /currentTurnCutoff[\s\S]*?substantiveAt >= currentTurnCutoff/);

  const recovery = functionSource('createStateFromJobRecord', '\nfunction persistChatIntake');
  assert.match(recovery, /lastCodexSubstantiveEventAt: Number\(record\.lastCodexSubstantiveEventAt \|\| 0\)/);
  const persistence = functionSource('persistJobState', '\nfunction writeJobStatus');
  assert.match(persistence, /lastCodexSubstantiveEventAt: state\.lastCodexSubstantiveEventAt \|\| 0/);
});

test('a Fable stall rotates the same model immediately and never auto-switches to Opus', () => {
  const isFableSilentRouteStall = new Function(
    'isFableModel',
    'isRouteStallError',
    `${functionSource('isFableSilentRouteStall', '\nfunction shouldSwitchCodexRoute')}\nreturn isFableSilentRouteStall;`
  )(
    (model) => String(model).includes('fable'),
    (reason) => String(reason).includes('завис')
  );

  assert.equal(isFableSilentRouteStall(
    { codexRouteModel: 'claude-fable-5' },
    {},
    'error',
    'Маршрут завис: нет событий'
  ), true);
  assert.equal(isFableSilentRouteStall(
    { codexRouteModel: 'claude-opus-5' },
    {},
    'error',
    'Маршрут завис: нет событий'
  ), false);
  assert.equal(isFableSilentRouteStall(
    { codexRouteModel: 'claude-fable-5' },
    {},
    'server_error',
    'Маршрут завис: нет событий'
  ), false);

  const retry = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  const stallDetection = retry.indexOf('const fableSilentStall = isFableSilentRouteStall(');
  const switchDecision = retry.indexOf('const willSwitch =', stallDetection);
  const nextRoute = retry.indexOf('let nextRoute = willSwitch ?', switchDecision);
  assert.ok(stallDetection >= 0);
  assert.ok(switchDecision > stallDetection);
  assert.ok(nextRoute > switchDecision);
  assert.match(retry.slice(switchDecision, nextRoute), /fableSilentStall\s*\|\|/);
  assert.doesNotMatch(retry, /fable stall safety fallback|fableSilentStallSafetyUsed/);
  assert.doesNotMatch(source, /FABLE_STALL_SAFETY_ENABLED|FABLE_STALL_SAFETY_MAX_STALLS/);
});

test('AgentRouter 405 creates an exact compatibility hold without penalising the key', () => {
  const routeHealth = {};
  const helpers = new Function(
    'crypto',
    'AI_PROVIDER_AGENTROUTER',
    'inferRouteAiProvider',
    'AGENTROUTER_BASE_URL',
    'AGENTROUTER_405_HOLD_BASE_MS',
    'AGENTROUTER_405_HOLD_MAX_MS',
    'routeHealth',
    'saveJson',
    'routeHealthFile',
    'oneLine',
    `${source.slice(
      source.indexOf('function isAgentRouterMethodNotAllowedError('),
      source.indexOf('function markRouteFailure(')
    )}\nreturn { isAgentRouterMethodNotAllowedError, agentRouterCompatibilityHealthKey, markAgentRouterRouteIncompatible, clearAgentRouterCompatibilityHold, isRouteCompatibilityCoolingDown };`
  )(
    require('node:crypto'),
    'agentrouter',
    (provider, label) => `${provider} ${label}`.toLowerCase().includes('agentrouter') ? 'agentrouter' : '',
    'https://agentrouter.org',
    2 * 60 * 60 * 1000,
    24 * 60 * 60 * 1000,
    routeHealth,
    () => {},
    '/tmp/not-written.json',
    (value, max) => String(value).slice(0, max)
  );
  const opusKey1 = {
    apiKey: 'agent-key-1',
    aiProvider: 'agentrouter',
    provider: 'agentrouter',
    baseUrl: 'https://agentrouter.org',
    model: 'claude-opus-5',
    authMode: 'auth_token',
    label: 'AgentRouter #1/claude-opus-5'
  };
  const opusKey2 = { ...opusKey1, apiKey: 'agent-key-2', label: 'AgentRouter #2/claude-opus-5' };
  const fableSameKey = { ...opusKey1, model: 'claude-fable-5', label: 'AgentRouter #1/claude-fable-5' };
  const freeModelSameKey = { ...opusKey1, aiProvider: 'freemodel-claude', provider: 'freemodel-claude', label: 'FreeModel/claude-opus-5' };

  assert.equal(helpers.isAgentRouterMethodNotAllowedError('API Error: 405', opusKey1), true);
  assert.equal(helpers.isAgentRouterMethodNotAllowedError('405 Method Not Allowed', opusKey1), true);
  assert.equal(helpers.isAgentRouterMethodNotAllowedError('API Error: 405', freeModelSameKey), false);
  assert.equal(helpers.isAgentRouterMethodNotAllowedError('API Error: 500', opusKey1), false);

  helpers.markAgentRouterRouteIncompatible(opusKey1, 'API Error: 405');
  const compatibilityId = helpers.agentRouterCompatibilityHealthKey(opusKey1);
  assert.equal(helpers.isRouteCompatibilityCoolingDown(opusKey1), true);
  assert.equal(helpers.isRouteCompatibilityCoolingDown(opusKey2), false);
  assert.equal(helpers.isRouteCompatibilityCoolingDown(fableSameKey), false);
  assert.equal(helpers.isRouteCompatibilityCoolingDown(freeModelSameKey), false);
  assert.equal(routeHealth[compatibilityId].kind, 'route_incompatible');
  assert.equal(routeHealth[compatibilityId].incompatibilityStrikes, 1);
  assert.equal(routeHealth[compatibilityId].holdMs, 2 * 60 * 60 * 1000);
  assert.equal(routeHealth[compatibilityId].errCount, undefined);

  const firstCoolUntil = routeHealth[compatibilityId].coolUntil;
  helpers.markAgentRouterRouteIncompatible(opusKey1, 'API Error: 405');
  assert.equal(routeHealth[compatibilityId].incompatibilityStrikes, 1, 'parallel duplicate must not escalate');
  assert.equal(routeHealth[compatibilityId].coolUntil, firstCoolUntil, 'parallel duplicate must not extend the hold');

  routeHealth[compatibilityId].coolUntil = 0;
  helpers.markAgentRouterRouteIncompatible(opusKey1, 'API Error: 405');
  assert.equal(routeHealth[compatibilityId].incompatibilityStrikes, 2);
  assert.equal(routeHealth[compatibilityId].holdMs, 8 * 60 * 60 * 1000);
  routeHealth[compatibilityId].coolUntil = 0;
  helpers.markAgentRouterRouteIncompatible(opusKey1, 'API Error: 405');
  assert.equal(routeHealth[compatibilityId].incompatibilityStrikes, 3);
  assert.equal(routeHealth[compatibilityId].holdMs, 24 * 60 * 60 * 1000);

  helpers.clearAgentRouterCompatibilityHold(opusKey1);
  assert.equal(helpers.isRouteCompatibilityCoolingDown(opusKey1), false);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(scheduler, /kind === 'route_incompatible'[\s\S]*?markAgentRouterRouteIncompatible/);
  assert.match(scheduler, /markAgentRouterRouteIncompatible[\s\S]*?buildCodexRoutesForPreference[\s\S]*?isSameRoute/);
  assert.doesNotMatch(scheduler, /triggerClaudeFailureSweep\(`route_incompatible/);
  const switcher = functionSource('shouldSwitchCodexRoute', '\nfunction buildCodexArgs');
  assert.match(switcher, /kind === 'route_incompatible'/);
  const cooling = functionSource('isRouteCoolingDown', '\n\/\/ --- Long-term blacklist');
  assert.match(cooling, /isRouteCompatibilityCoolingDown\(route\)/);
});

test('durable recovery wait accepts the new generic event and the legacy model event', () => {
  assert.equal(isDurableRetryWaiting({
    lastEvent: 'task.recovery_wait',
    autoContinueModelRetries: 2,
    pid: null
  }), true);
  assert.equal(isDurableRetryWaiting({
    lastEvent: 'model.rate_limit_wait',
    modelRetryAttempts: 1,
    pid: null
  }), true);
  for (const lastEvent of [
    'model.retry_wait',
    'agent.process_lost_wait',
    'model.route_check',
    'model.route_check_wait',
    'model.provider_outage_wait'
  ]) {
    assert.equal(isDurableRetryWaiting({
      lastEvent,
      modelRetryAttempts: 1,
      pid: null
    }), true, `${lastEvent} must survive a bot restart`);
  }
  assert.equal(isDurableRetryWaiting({
    lastEvent: 'task.recovery_wait',
    autoContinueModelRetries: 2,
    pid: 123
  }), false);
  assert.equal(isDurableRetryWaiting({
    lastEvent: 'model.exhausted',
    modelRetryAttempts: 3,
    pid: null
  }), false);
});

test('provider origin outage remains durable with Auto off and wakes on peer payload recovery', () => {
  const reach = functionSource('runFreeModelReachThrough', '\nasync function retryModelRateLimitedTurn');
  assert.doesNotMatch(
    reach,
    /outageRound\s*>=\s*OPUS_REACH_ORIGIN_OUTAGE_MAX_ROUNDS[\s\S]*?giveUp\('provider_outage'\)/
  );
  assert.match(reach, /opus provider outage retained/);
  assert.match(
    reach,
    /persistJobState\(key, state, \{ force: true, durable: true, status: 'running' \}\)/
  );

  const wake = functionSource(
    'wakeClaudeProviderOutageWaits',
    '\nfunction noteClaudeRouteProductiveProgress'
  );
  assert.match(wake, /state\.lastEvent !== 'model\.provider_outage_wait'/);
  assert.match(wake, /resetOpusReachExhaustion\(state\.item\)/);
  assert.match(wake, /state\.modelRetryAttempts = Math\.max\(1, Number\(state\.modelRetryAttempts \|\| 0\)\)/);
  assert.match(wake, /state\.item\.modelRetryAttempts = state\.modelRetryAttempts/);
  assert.match(wake, /scheduleRecoveredModelRetry\(key, state\)/);
  assert.match(wake, /persistJobState\(key, state, \{ force: true, durable: true, status: 'running' \}\)/);

  const productive = functionSource(
    'noteClaudeRouteProductiveProgress',
    '\nfunction sortClaudeRoutesByReadiness'
  );
  assert.match(productive, /wakeClaudeProviderOutageWaits\(route, state\.persistKey \|\| ''\)/);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(scheduler, /const durableClaudeProviderFailure = state\.engine === ENGINE_CLAUDE/);
  assert.match(scheduler, /NO_PROGRESS_BREAKER_ENABLED[\s\S]*?&& !durableClaudeProviderFailure/);
  assert.match(scheduler, /claude provider exhaustion retained/);
  assert.match(scheduler, /item\.autoContinueRecoveryFromFreeModel = true/);
  assert.match(scheduler, /state\.lastEvent = 'model\.provider_outage_wait'/);
  assert.match(scheduler, /state\.lastEvent === 'model\.provider_outage_wait'[\s\S]*?durable: true/);
});

test('Opus/Fable auto prefers FreeModel until a common-origin outage while explicit FreeModel stays strict', () => {
  const chain = functionSource('buildFreeModelClaudeChain', '\n// Short host:port tag');
  assert.match(chain, /const includeExternalReserves = orderOpts\.includeExternalReserves !== false/);
  assert.match(chain, /includeExternalReserves && AGENTROUTER_AUTO_RESERVE_ENABLED/);
  assert.match(chain, /includeExternalReserves && WELLFLOW_AUTO_RESERVE_ENABLED/);
  assert.match(chain, /includeExternalReserves \? buildClaudeSameModelOmniFallbackRoutes/);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.doesNotMatch(scheduler, /&& !claudeProviderBreaker\.paused/);
  assert.match(scheduler, /exhaustive reach owns provider-family[\s\S]*?after FreeModel is exhausted/);

  const reach = functionSource('buildClaudeReachProbeRoutes', '\nasync function buildGptReachProbeRoutes');
  assert.match(reach, /buildFreeModelClaudeChain\(automaticModel, orderOpts\)/);
  assert.match(reach, /const originOutageEscalated = OPUS_REACH_EXHAUSTIVE/);
  assert.match(reach, /const reserves = \(OPUS_REACH_EXHAUSTIVE && freeModelPending > 0 && !originOutageEscalated\)[\s\S]*?\? \[\][\s\S]*?:/);

  const builder = functionSource('buildCodexRoutesForPreference', '\nfunction getCodexRoute');
  assert.match(builder, /buildFreeModelClaudeChain\(directClaude, orderOpts\)/);
  const explicitStart = builder.indexOf('const freeModelDirect =');
  const explicitEnd = builder.indexOf('const directOmni =', explicitStart);
  assert.ok(explicitStart >= 0 && explicitEnd > explicitStart);
  const explicitFreeModel = builder.slice(explicitStart, explicitEnd);
  assert.match(explicitFreeModel, /buildFreeModelDirectClaudeRoutes\(freeModelDirect/);
  assert.doesNotMatch(explicitFreeModel, /buildWellflowRoutes|buildAgentRouterRoutes|buildFmclaudeGatewayRoutes|buildClaudeRelayRoutes/);

  const menu = functionSource('buildCodexRouteOptions', '\nfunction omnirouteFallbackModelsFor');
  assert.match(menu, /label: presetModel === FREEMODEL_CLAUDE_CODE_MODEL[\s\S]*?opusPresetLabel\(\)/);
  assert.match(menu, /Авто по провайдерам: сначала все доступные ключи\/IP FreeModel/);

  const fate = functionSource('keyFateLabel', '\nfunction describeRouteFailure');
  assert.match(fate, /продолжаю ротацию других FreeModel-ключей\/IP/);
});

test('an armed unresolved campaign is retained for every failure category', () => {
  const keep = {
    enabled: true,
    stopping: false,
    hasPrompt: true,
    retryWaitMs: 60_000
  };
  assert.equal(shouldKeepUnresolvedCampaign(keep), true);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, kind: 'context_overflow' }), true);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, kind: 'process_lost' }), true);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, kind: 'no_progress' }), true);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, kind: 'readiness' }), true);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, enabled: false }), false);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, stopping: true }), false);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, hasPrompt: false }), false);
  assert.equal(shouldKeepUnresolvedCampaign({ ...keep, retryWaitMs: 0 }), false);
});

test('context overflow recovery is claimed once per retired session, not once per task', () => {
  const item = { contextOverflowRetryDone: true };

  assert.equal(claimContextOverflowRetry(item, 'session-a'), true);
  assert.equal(item.contextOverflowLastRetriedSessionId, 'session-a');
  assert.equal(item.contextOverflowRetryCount, 1);
  assert.equal(Object.hasOwn(item, 'contextOverflowRetryDone'), false);

  assert.equal(claimContextOverflowRetry(item, 'session-a'), false);
  assert.equal(item.contextOverflowRetryCount, 1);

  assert.equal(claimContextOverflowRetry(item, 'session-b'), true);
  assert.equal(item.contextOverflowLastRetriedSessionId, 'session-b');
  assert.equal(item.contextOverflowRetryCount, 2);
  assert.equal(claimContextOverflowRetry(item, ''), false);
});

test('retry lease preserves the exact item before the old active state is released', () => {
  const item = { turnId: 'turn-1', chatId: -100, threadId: 4002, prompt: 'finish me' };
  const lease = buildRetryStartingLease('-100:4002', item, 'lease-token', 123456);
  assert.equal(lease.status, 'starting');
  assert.equal(lease.launchToken, 'lease-token');
  assert.equal(lease.startedAt, 123456);
  assert.equal(lease.item, item);
  assert.equal(lease.chatId, -100);
  assert.equal(lease.threadId, 4002);
  assert.equal(lease.pid, null);
  assert.equal(lease.scopeUnit, '');
  assert.equal(lease.recoveryRetry, true);
});

test('wait-to-start transition is durable and atomic before active ownership is released', () => {
  const body = functionSource('retryModelRateLimitedTurn', '\n// Canonical durable handoff');
  const lease = body.indexOf('buildRetryStartingLease(');
  const durableSave = body.indexOf('saveJsonDurable(jobsFile, jobs', lease);
  const activeDelete = body.indexOf('active.delete(key)', durableSave);
  const claimedRun = body.indexOf('runClaimedCodexTurn(key, item, launchToken)', activeDelete);

  assert.ok(lease >= 0);
  assert.ok(durableSave > lease);
  assert.ok(activeDelete > durableSave);
  assert.ok(claimedRun > activeDelete);
  assert.doesNotMatch(body, /delete jobs\[key\]/);
});

test('durable route-exhaustion recovery restarts from a healthy FreeModel route', () => {
  const freeRoute = {
    engine: 'claude',
    index: 0,
    apiKey: 'free-key',
    healthKey: 'free-health',
    label: 'FreeModel Claude direct #1/claude-opus-5',
    model: 'claude-opus-5',
    aiProvider: 'freemodel-claude'
  };
  const reserveRoute = {
    engine: 'claude',
    index: 2,
    apiKey: 'agent-key',
    healthKey: 'agent-health',
    label: 'AgentRouter #2/claude-opus-5',
    model: 'claude-opus-5',
    aiProvider: 'agentrouter'
  };
  const gatewayRoute = {
    engine: 'claude',
    index: 0,
    apiKey: 'gateway-key',
    healthKey: 'gateway-health',
    label: 'Gateway reserve/claude-opus-5',
    model: 'claude-opus-5',
    aiProvider: 'gateway'
  };
  let directRoutes = [freeRoute];
  const getCodexRoute = new Function(
    'buildCodexRoutesForPreference',
    'claudeOrderOpts',
    'selectFreeClaudeRouteBeforePaidRetry',
    'ENGINE_CLAUDE',
    'routeHealthKey',
    'isSameRoute',
    'isRouteCoolingDown',
    'buildFreeModelDirectClaudeRoutes',
    'freeModelRecoveryModelFromSettings',
    'isGatewayOnlyModel',
    'FREEMODEL_CLAUDE_CODE_MODEL',
    `${functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute')}\nreturn getCodexRoute;`
  )(
    () => [gatewayRoute, freeRoute, reserveRoute],
    () => ({}),
    () => null,
    'claude',
    (route) => route.healthKey,
    (route, pinned) => route.apiKey === pinned.apiKey || route.label === pinned.label,
    (route) => Boolean(route.cooling),
    () => directRoutes,
    () => 'claude-opus-5',
    () => false,
    'claude-opus-5'
  );
  const pinnedItem = {
    codexRouteEngine: 'claude',
    codexRouteIndex: 2,
    codexRouteLabel: reserveRoute.label,
    codexRouteModel: reserveRoute.model,
    routeApiKey: reserveRoute.apiKey,
    opusReachPinnedRouteKey: reserveRoute.healthKey,
    modelRetryAttempts: 1
  };

  const ordinaryRetry = getCodexRoute(pinnedItem, {});
  assert.equal(ordinaryRetry.apiKey, reserveRoute.apiKey, 'ordinary short retry must stay pinned');

  const recoveryRetry = getCodexRoute({
    ...pinnedItem,
    autoContinueRecoveryFromFreeModel: true
  }, {});
  assert.equal(recoveryRetry.apiKey, freeRoute.apiKey);
  assert.equal(recoveryRetry.aiProvider, 'freemodel-claude');

  const compactionRetry = getCodexRoute({
    ...pinnedItem,
    autoContinueRecoveryFromFreeModel: true,
    compactionSessionResetRetryPending: true
  }, {});
  assert.equal(compactionRetry.apiKey, reserveRoute.apiKey, 'a structural compaction retry keeps its route');

  directRoutes = [{ ...freeRoute, cooling: true }];
  const coolingRecovery = getCodexRoute({
    ...pinnedItem,
    autoContinueRecoveryFromFreeModel: true
  }, {});
  assert.equal(coolingRecovery.apiKey, reserveRoute.apiKey, 'an active FreeModel hold must not be bypassed');
});

test('durable route-exhaustion recovery restarts every selected route chain from its first healthy route', () => {
  const compileRoutePicker = (routes) => new Function(
    'buildCodexRoutesForPreference',
    'claudeOrderOpts',
    'selectFreeClaudeRouteBeforePaidRetry',
    'ENGINE_CLAUDE',
    'routeHealthKey',
    'isSameRoute',
    'isRouteCoolingDown',
    'buildFreeModelDirectClaudeRoutes',
    'freeModelRecoveryModelFromSettings',
    'isGatewayOnlyModel',
    'FREEMODEL_CLAUDE_CODE_MODEL',
    'routeEmergencyProbeAllowed',
    'normalizedRoutePreference',
    'ENGINE_CODEX',
    'buildUnavailableSelectedRoute',
    'routeCoolingRetryDelayMs',
    'formatShortDurationMs',
    `${functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute')}\nreturn getCodexRoute;`
  )(
    () => routes,
    () => ({}),
    () => null,
    'claude',
    (route) => route.healthKey,
    (route, pinned) => route.apiKey === pinned.apiKey || route.label === pinned.label,
    (route) => Boolean(route.cooling),
    () => [],
    () => '',
    () => false,
    'claude-opus-5',
    (route) => Boolean(route && route.cooling && !route.hard),
    (value) => String(value || 'auto'),
    'codex',
    (preference, engine, model, providerLabel) => [{
      unavailable: true,
      preference,
      engine,
      model,
      label: `${providerLabel}/${model} (нет доступных маршрутов)`
    }],
    () => 60_000,
    (ms) => `${ms}ms`
  );

  const gptRoutes = [
    { engine: 'codex', index: 0, apiKey: 'chatgpt-login', label: 'ChatGPT login' },
    { engine: 'codex', index: 1, apiKey: 'omni-key', label: 'OmniRoute' },
    { engine: 'codex', index: 2, apiKey: 'free-gpt-key', label: 'FreeModel GPT #1' }
  ];
  let getCodexRoute = compileRoutePicker(gptRoutes);
  const gptRecovery = getCodexRoute({
    codexRouteEngine: 'codex',
    codexRouteIndex: 2,
    modelRetryAttempts: 7,
    autoContinueRecoveryFromRouteStart: true
  }, {});
  assert.equal(gptRecovery.apiKey, 'chatgpt-login', 'GPT auto must restart its configured chain');

  const relayRoutes = [
    { engine: 'claude', index: 0, apiKey: 'relay-1', healthKey: 'relay-health-1', label: 'Relay #1' },
    { engine: 'claude', index: 1, apiKey: 'relay-2', healthKey: 'relay-health-2', label: 'Relay #2' }
  ];
  getCodexRoute = compileRoutePicker(relayRoutes);
  const relayRecovery = getCodexRoute({
    codexRouteEngine: 'claude',
    codexRouteIndex: 1,
    codexRouteLabel: 'Relay #2',
    routeApiKey: 'relay-2',
    opusReachPinnedRouteKey: 'relay-health-2',
    modelRetryAttempts: 9,
    autoContinueRecoveryFromRouteStart: true
  }, {});
  assert.equal(relayRecovery.apiKey, 'relay-1', 'an explicit provider must restart only its own pool');

  const heldFirstRecovery = compileRoutePicker([
    { ...relayRoutes[0], cooling: true },
    relayRoutes[1]
  ])({
    codexRouteEngine: 'claude',
    codexRouteIndex: 1,
    codexRouteLabel: 'Relay #2',
    routeApiKey: 'relay-2',
    modelRetryAttempts: 9,
    autoContinueRecoveryFromRouteStart: true
  }, {});
  assert.equal(heldFirstRecovery.apiKey, 'relay-2', 'active holds remain authoritative');

  const allHeldRecovery = compileRoutePicker(relayRoutes.map((route) => ({ ...route, cooling: true })))({
    codexRouteEngine: 'claude',
    codexRouteIndex: 1,
    codexRouteLabel: 'Relay #2',
    routeApiKey: 'relay-2',
    opusReachPinnedRouteKey: 'relay-health-2',
    modelRetryAttempts: 9,
    autoContinueRecoveryFromRouteStart: true
  }, {});
  assert.equal(allHeldRecovery.apiKey, 'relay-1', 'a soft 5xx cooldown may still use a controlled last-straw probe');

  const hardHeldRecovery = compileRoutePicker(relayRoutes.map((route) => ({ ...route, cooling: true, hard: true })))(
    {
      codexRouteEngine: 'claude',
      codexRouteIndex: 1,
      codexRouteLabel: 'Relay #2',
      routeApiKey: 'relay-2',
      modelRetryAttempts: 9,
      autoContinueRecoveryFromRouteStart: true
    },
    { routePreference: 'claude:claude-opus-5' }
  );
  assert.equal(hardHeldRecovery.unavailable, true, 'hard-held routes must become a durable wait sentinel');
  assert.equal(hardHeldRecovery.retryAfterMs, 60_000);

  const compactionRetry = getCodexRoute({
    codexRouteEngine: 'claude',
    codexRouteIndex: 1,
    codexRouteLabel: 'Relay #2',
    routeApiKey: 'relay-2',
    modelRetryAttempts: 9,
    autoContinueRecoveryFromRouteStart: true,
    compactionSessionResetRetryPending: true
  }, {});
  assert.equal(compactionRetry.apiKey, 'relay-2', 'structural retries must keep their selected route');
});

test('a manual provider change wins over a stale FreeModel recovery baton', () => {
  const explicitRoute = {
    engine: 'claude',
    index: 0,
    apiKey: 'vmprotect-key',
    healthKey: 'vmprotect-health',
    label: 'VMProtect/claude-opus-5',
    model: 'claude-opus-5'
  };
  const staleFreeRoute = {
    engine: 'claude',
    index: 0,
    apiKey: 'stale-free-key',
    healthKey: 'stale-free-health',
    label: 'FreeModel direct/stale',
    model: 'claude-opus-5'
  };
  const getCodexRoute = new Function(
    'buildCodexRoutesForPreference',
    'claudeOrderOpts',
    'selectFreeClaudeRouteBeforePaidRetry',
    'ENGINE_CLAUDE',
    'routeHealthKey',
    'isSameRoute',
    'isRouteCoolingDown',
    'buildFreeModelDirectClaudeRoutes',
    'freeModelRecoveryModelFromSettings',
    'isGatewayOnlyModel',
    'FREEMODEL_CLAUDE_CODE_MODEL',
    `${functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute')}\nreturn getCodexRoute;`
  )(
    () => [explicitRoute],
    () => ({}),
    () => null,
    'claude',
    (route) => route.healthKey,
    (route, pinned) => route.apiKey === pinned.apiKey || route.label === pinned.label,
    (route) => Boolean(route.cooling),
    () => [staleFreeRoute],
    () => '', // current selection is VMProtect, not Claude auto/FreeModel direct
    () => false,
    'claude-opus-5'
  );

  const selected = getCodexRoute({
    codexRouteEngine: 'claude',
    codexRouteIndex: 99,
    codexRouteLabel: staleFreeRoute.label,
    routeApiKey: staleFreeRoute.apiKey,
    modelRetryAttempts: 5,
    autoContinueRecoveryFromRouteStart: true,
    autoContinueRecoveryFromFreeModel: true
  }, { routePreference: 'vmprotect:claude-opus-5' });

  assert.equal(selected.apiKey, explicitRoute.apiKey);
  assert.notEqual(selected.apiKey, staleFreeRoute.apiKey);
});

test('Claude fallback survives health reordering without wrapping stable routes into a loop', () => {
  let routes = [];
  const nextCodexFallbackRoute = new Function(
    'buildCodexRoutesForPreference',
    'claudeOrderOpts',
    'selectFreeClaudeRouteBeforePaidRetry',
    'ENGINE_CLAUDE',
    'routeHealthKey',
    'isSameRoute',
    'isRouteCoolingDown',
    `${functionSource('nextCodexFallbackRoute', '\nfunction renderClaudeOmniFallbackModel')}\nreturn nextCodexFallbackRoute;`
  )(
    () => routes,
    () => ({}),
    () => null,
    'claude',
    (route) => route.healthKey,
    (route, current) => route.apiKey === current.apiKey || route.label === current.label,
    (route) => Boolean(route.cooling)
  );
  const currentA = {
    codexRouteEngine: 'claude',
    codexRouteLabel: 'A',
    codexRouteHealthKey: 'health-a',
    routeApiKey: 'key-a'
  };

  // A has just failed and moved behind all healthy routes. The fallback must wrap
  // exactly because A is cooling; declaring exhaustion here would skip live B.
  routes = [
    { engine: 'claude', apiKey: 'key-b', healthKey: 'health-b', label: 'B' },
    { engine: 'claude', apiKey: 'key-a', healthKey: 'health-a', label: 'A', cooling: true }
  ];
  assert.equal(nextCodexFallbackRoute(currentA, {}).apiKey, 'key-b');

  // A stable route at the tail means the preceding routes were already traversed.
  // Do not wrap in this case or a provider 5xx can loop the same chain forever.
  routes = [
    { engine: 'claude', apiKey: 'key-b', healthKey: 'health-b', label: 'B' },
    { engine: 'claude', apiKey: 'key-a', healthKey: 'health-a', label: 'A' }
  ];
  assert.equal(nextCodexFallbackRoute(currentA, {}), null);
});

test('GPT fallback keeps the next route after the failed route is removed from a rebuilt pool', () => {
  let routes = [];
  const nextCodexFallbackRoute = new Function(
    'buildCodexRoutesForPreference',
    'claudeOrderOpts',
    'selectFreeClaudeRouteBeforePaidRetry',
    'ENGINE_CLAUDE',
    'routeHealthKey',
    'isSameRoute',
    'isRouteCoolingDown',
    `${functionSource('nextCodexFallbackRoute', '\nfunction renderClaudeOmniFallbackModel')}\nreturn nextCodexFallbackRoute;`
  )(
    () => routes,
    () => ({}),
    () => null,
    'claude',
    (route) => route.healthKey,
    (route, current) => route.apiKey === current.apiKey || route.label === current.label,
    (route) => Boolean(route.cooling)
  );
  const failedB = {
    codexRouteEngine: 'codex',
    codexRouteIndex: 1,
    codexRouteLabel: 'B',
    codexRouteHealthKey: 'health-b',
    routeApiKey: 'key-b'
  };

  // The failure hold removes B and compacts [A, B, C, D] into [A, C, D].
  // The old numeric cursor still says 1, but index 1 is now C and must not be skipped.
  routes = [
    { engine: 'codex', apiKey: 'key-a', healthKey: 'health-a', label: 'A' },
    { engine: 'codex', apiKey: 'key-c', healthKey: 'health-c', label: 'C' },
    { engine: 'codex', apiKey: 'key-d', healthKey: 'health-d', label: 'D' }
  ];

  const next = nextCodexFallbackRoute(failedB, {});
  assert.equal(next.apiKey, 'key-c');
  assert.equal(next.index, 1);
});

test('an empty explicitly selected Claude pool never falls through to GPT auto', () => {
  let providerPaused = false;
  let pauseClaudeRoutes = [{ engine: 'claude', apiKey: 'relay-escape', label: 'Relay escape' }];
  let directClaudeRoutes = [];
  const helper = functionSource('buildUnavailableSelectedRoute', '\nfunction buildCodexRoutesForPreference');
  const builderSource = functionSource('buildCodexRoutesForPreference', '\nfunction normalizedRoutePreference');
  const buildRoutes = new Function(
    'ENGINE_CODEX',
    'ENGINE_CLAUDE',
    'buildCodexFallbackRoutes',
    'normalizedRoutePreference',
    'ROUTE_AUTO',
    'routePreferenceFreeModelGptModel',
    'buildGptProxyRoutes',
    'ROUTE_FREEMODEL_GPT_PREFIX',
    'AI_PROVIDER_LABELS',
    'AI_PROVIDER_FREEMODEL',
    'routePreferenceClaudeModel',
    'claudeProviderPaused',
    'isGatewayOnlyModel',
    'buildClaudeProviderPauseFallbackRoutes',
    'buildFreeModelClaudeChain',
    'isRouteCoolingDown',
    'activeClaudeProviderPauseKind',
    'console',
    'routePreferenceVmprotectModel',
    'buildFmclaudeGatewayRoutes',
    'AI_PROVIDER_VMPROTECT',
    'routePreferenceClaudeRelayModel',
    'buildClaudeRelayRoutes',
    'ROUTE_CLAUDE_RELAY_PREFIX',
    'routePreferenceWellflowModel',
    'buildWellflowRoutes',
    'ROUTE_WELLFLOW_PREFIX',
    'routePreferenceEuroModelsModel',
    'EUROMODELS_ENABLED',
    'EUROMODELS_MODEL_PRESETS',
    'buildEuroModelsRoute',
    'AI_PROVIDER_EUROMODELS',
    'displayEuroModelsModelId',
    'routePreferenceFreeModelClaudeModel',
    'buildFreeModelDirectClaudeRoutes',
    'AI_PROVIDER_FREEMODEL_DIRECT',
    'routePreferenceModel',
    'buildDirectOmniRoute',
    'omniRouteModelAvailability',
    'routePreferenceMatches',
    `${helper}\n${builderSource}\nreturn buildCodexRoutesForPreference;`
  )(
    'codex',
    'claude',
    () => [{ engine: 'codex', apiKey: 'gpt-auto', label: 'GPT auto' }],
    (value) => value,
    'auto',
    (value) => value.startsWith('freemodel-gpt:') ? value.slice('freemodel-gpt:'.length) : '',
    () => [],
    'freemodel-gpt:',
    { freemodel: 'freemodel', euromodels: 'EuroModels' },
    'freemodel',
    (value) => value.startsWith('claude:') ? value.slice('claude:'.length) : '',
    () => providerPaused,
    (model) => model === 'claude-mythos-1',
    () => pauseClaudeRoutes,
    (model) => model === 'claude-mythos-1'
      ? [{ engine: 'claude', apiKey: 'mythos-gateway', label: 'Mythos gateway' }]
      : directClaudeRoutes,
    (route) => Boolean(route && route.cooling),
    () => '5xx',
    { log() {} },
    (value) => value.startsWith('vmprotect:') ? value.slice('vmprotect:'.length) : '',
    () => [],
    'vmprotect',
    (value) => value.startsWith('relay:') ? value.slice('relay:'.length) : '',
    () => [],
    'relay:',
    (value) => value.startsWith('wellflow:') ? value.slice('wellflow:'.length) : '',
    () => [],
    'wellflow:',
    (value) => value.startsWith('euromodels:') ? value.slice('euromodels:'.length) : '',
    false,
    [],
    (model) => ({ engine: 'codex', model }),
    'euromodels',
    (model) => model.split('/').at(-1),
    (value) => value.startsWith('freemodel-claude:') ? value.slice('freemodel-claude:'.length) : '',
    () => [],
    'freemodel-direct',
    () => '',
    () => ({ engine: 'codex' }),
    () => false,
    () => false
  );

  for (const preference of [
    'claude:claude-opus-5',
    'vmprotect:claude-opus-5',
    'relay:claude-opus-5',
    'wellflow:claude-opus-5',
    'freemodel-claude:claude-opus-5'
  ]) {
    const selected = buildRoutes({ routePreference: preference }, {});
    assert.equal(selected.length, 1, preference);
    assert.equal(selected[0].engine, 'claude', preference);
    assert.equal(selected[0].preference, preference, preference);
    assert.equal(selected[0].unavailable, true, preference);
    assert.match(selected[0].unavailableReason, /нет доступных маршрутов/i, preference);
    assert.notEqual(selected[0].apiKey, 'gpt-auto', preference);
  }

  for (const preference of [
    'freemodel-gpt:gpt-5.5',
    'euromodels:accounts/euromodels/models/gpt-5.6',
    'omni:provider/model',
    'removed-explicit-route'
  ]) {
    const selected = buildRoutes({ routePreference: preference, model: 'gpt-5.6-sol' }, {});
    assert.equal(selected.length, 1, preference);
    assert.equal(selected[0].engine, 'codex', preference);
    assert.equal(selected[0].preference, preference, preference);
    assert.equal(selected[0].unavailable, true, preference);
    assert.notEqual(selected[0].apiKey, 'gpt-auto', preference);
  }

  providerPaused = true;
  const pausedMythos = buildRoutes({ routePreference: 'claude:claude-mythos-1' }, {});
  assert.deepEqual(pausedMythos.map((route) => route.apiKey), ['mythos-gateway']);

  directClaudeRoutes = [{ engine: 'claude', apiKey: 'direct-live', label: 'FreeModel live' }];
  pauseClaudeRoutes = [{ engine: 'claude', apiKey: 'relay-held', label: 'Relay held', cooling: true }];
  const bypassed = buildRoutes({ routePreference: 'claude:claude-opus-5' }, {});
  assert.deepEqual(bypassed.map((route) => route.apiKey), ['direct-live']);
  assert.equal(bypassed[0].providerPauseBypassedNoReserve, true);
  assert.equal(bypassed[0].providerPauseFallback, undefined);

  pauseClaudeRoutes = [{ engine: 'claude', apiKey: 'relay-ready', label: 'Relay ready' }];
  const applied = buildRoutes({ routePreference: 'claude:claude-opus-5' }, {});
  assert.deepEqual(applied.map((route) => route.apiKey), ['relay-ready']);
  assert.equal(applied[0].providerPauseFallback, true);
  assert.equal(applied[0].providerPauseBypassedNoReserve, undefined);
});

test('route normalization preserves an explicit provider while it is temporarily disabled', () => {
  const normalize = new Function(
    'DEFAULT_SETTINGS',
    'ROUTE_AUTO',
    'ROUTE_PRIMARY',
    'ROUTE_FREEMODEL_GPT_PREFIX',
    'ROUTE_CLAUDE_PREFIX',
    'ROUTE_VMPROTECT_PREFIX',
    'ROUTE_CLAUDE_RELAY_PREFIX',
    'ROUTE_WELLFLOW_PREFIX',
    'ROUTE_EUROMODELS_PREFIX',
    'ROUTE_FREEMODEL_CLAUDE_PREFIX',

    'upgradeLegacyClaudeOpusRouteText',
    'buildCodexFallbackRoutes',
    'routePreferenceFreeModelGptModel',
    'routePreferenceClaudeModel',
    'routePreferenceVmprotectModel',
    'routePreferenceClaudeRelayModel',
    'routePreferenceWellflowModel',
    'routePreferenceEuroModelsModel',
    'routePreferenceFreeModelClaudeModel',
    'routePreferenceModel',
    'FREEMODEL_CLAUDE_ROUTE_MODELS',
    'FMCLAUDE_GATEWAY_ENABLED',
    'claudeRelayServesModel',
    'wellflowServesModel',
    'FREEMODEL_DIRECT_MODEL_PRESETS',
    'omniRouteModelAvailability',
    'routePreferenceMatches',
    `${functionSource('normalizedRoutePreference', '\nfunction routePreferenceMatches')}\nreturn normalizedRoutePreference;`
  )(
    {},
    'auto',
    'primary',
    'freemodel-gpt:',
    'claude:',
    'vmprotect:',
    'relay:',
    'wellflow:',
    'euromodels:',
    'freemodel-claude:',

    (value) => String(value || '')
      .replace(/claude-opus-4-8/gi, 'claude-opus-5')
      .replace(/claude-opus-4\.8/gi, 'claude-opus-5')
      .replace(/Opus 4\.8/gi, 'Opus 5'),
    () => [],
    (value) => value.startsWith('freemodel-gpt:') ? value.slice('freemodel-gpt:'.length) : '',
    (value) => value.startsWith('claude:') ? value.slice('claude:'.length) : '',
    (value) => value.startsWith('vmprotect:') ? value.slice('vmprotect:'.length) : '',
    (value) => value.startsWith('relay:') ? value.slice('relay:'.length) : '',
    (value) => value.startsWith('wellflow:') ? value.slice('wellflow:'.length) : '',
    (value) => value.startsWith('euromodels:') ? value.slice('euromodels:'.length) : '',
    (value) => value.startsWith('freemodel-claude:') ? value.slice('freemodel-claude:'.length) : '',
    (value) => value.startsWith('omni:') ? value.slice('omni:'.length) : '',
    ['claude-opus-5'],
    false,
    () => false,
    () => false,
    ['claude-opus-5'],
    () => false,
    () => false
  );

  for (const preference of [
    'freemodel-gpt:gpt-5.5',
    'vmprotect:claude-opus-5',
    'relay:claude-opus-5',
    'wellflow:claude-opus-5',
    'euromodels:accounts/euromodels/models/gpt-5.6',
    'omni:provider/model'
  ]) {
    assert.equal(normalize(preference, {}), preference);
  }
});

test('shared FreeModel reach preserves provider scope and dispatches Opus, Fable and GPT by protocol', () => {
  const automaticClaudeReachModel = new Function(
    'normalizedRoutePreference',
    'routePreferenceClaudeModel',
    `${functionSource('automaticClaudeReachModel', '\nasync function buildClaudeReachProbeRoutes')}\nreturn automaticClaudeReachModel;`
  )(
    (value) => value,
    (value) => value.startsWith('claude:') ? value.slice('claude:'.length) : ''
  );

  assert.equal(
    automaticClaudeReachModel({ routePreference: 'claude:claude-opus-5' }),
    'claude-opus-5'
  );
  for (const preference of [
    'freemodel-claude:claude-opus-5',
    'vmprotect:claude-opus-5',
    'relay:claude-opus-5',
    'wellflow:claude-opus-5'
  ]) {
    assert.equal(automaticClaudeReachModel({ routePreference: preference }), '', preference);
  }

  const freeModelRecoveryModelFromSettings = new Function(
    'normalizedRoutePreference',
    'routePreferenceClaudeModel',
    'routePreferenceFreeModelClaudeModel',
    `${functionSource('freeModelRecoveryModelFromSettings', '\nfunction buildClaudeProviderPauseFallbackRoutes')}\nreturn freeModelRecoveryModelFromSettings;`
  )(
    (value) => value,
    (value) => value.startsWith('claude:') ? value.slice('claude:'.length) : '',
    (value) => value.startsWith('freemodel-claude:') ? value.slice('freemodel-claude:'.length) : ''
  );
  assert.equal(
    freeModelRecoveryModelFromSettings({ routePreference: 'freemodel-claude:claude-opus-5' }),
    'claude-opus-5'
  );
  for (const preference of [
    'vmprotect:claude-opus-5',
    'relay:claude-opus-5',
    'wellflow:claude-opus-5',
    'omni:provider/model',
    'auto'
  ]) {
    assert.equal(freeModelRecoveryModelFromSettings({ routePreference: preference }), '', preference);
  }

  const reach = functionSource('buildClaudeReachProbeRoutes', '\nfunction selectReachWinner');
  assert.match(reach, /const automaticModel = automaticClaudeReachModel\(settings\)/);
  assert.match(reach, /OPUS_REACH_EXHAUSTIVE\s*&&\s*automaticModel/);

  const prestart = functionSource('pickReadyClaudeRouteBeforeLaunch', '\nfunction probeClaudeRoute');
  assert.match(
    prestart,
    /automaticClaudeReachModel\(settings\)[\s\S]*?buildClaudeProviderPauseFallbackRoutes/
  );

  const retry = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(retry, /sharedFreeModelFailure[\s\S]*?runFreeModelReachThrough/);
  assert.match(retry, /deferFableTransportFallback/);
  const reachGate = retry.slice(retry.indexOf('const sharedFreeModelFailure'), retry.indexOf('// NO-PROGRESS CIRCUIT BREAKER'));
  assert.doesNotMatch(reachGate, /&&\s*!isFableModel\(state\.codexRouteModel/);
  assert.doesNotMatch(retry, /fableAutomaticRouting|FABLE_STALL_SAFETY/);

  const adapter = functionSource('probeFreeModelRoute', '\nfunction buildFreeModelClaudeRoute');
  assert.match(adapter, /ENGINE_CODEX[\s\S]*?probeGptRoute[\s\S]*?probeClaudeRoute/);
  const selector = functionSource('selectReachWinner', '\nlet claudeCodeAuthStatusCache');
  assert.match(selector, /probeFreeModelRoute\(route/);

  const gptReach = functionSource('buildGptReachProbeRoutes', '\nasync function buildFreeModelReachProbeRoutes');
  assert.match(gptReach, /String\(route\.model \|\| ''\)\.trim\(\) === selectedModel/);
  assert.match(gptReach, /crossEngineSameModelReserve === true/);
  assert.match(gptReach, /const freeModelPending = priority\.length \+ pool\.length/);
  assert.match(gptReach, /const effectiveReserves = freeModelPending > 0 \? \[\] : reserves/);
  assert.match(gptReach, /OPUS_REACH_ADAPTIVE/);
  assert.match(gptReach, /spreadReachRoutesAcrossFreeIps/);
  assert.match(gptReach, /maxProbes: adaptiveMax/);
  assert.match(gptReach, /pickFreeModelReachBatch/);
  const batchPicker = functionSource('pickFreeModelReachBatch', '\n// Build a bounded');
  assert.match(batchPicker, /seenFmIp\.has\(ipTag\)/);
  assert.match(batchPicker, /reachRouteEgressTag\(route\)/);
  const pickBatch = new Function(
    'OPUS_REACH_MAX_PROBES',
    'OPUS_REACH_POOL_SAMPLE',
    'reachRouteEgressTag',
    'parsePositiveInteger',
    `${batchPicker}\nreturn pickFreeModelReachBatch;`
  )(
    6,
    6,
    (route) => route.egressIp || route.proxyUrl || 'direct',
    (value, fallback) => {
      const parsed = Math.floor(Number(value));
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    }
  );
  const picked = pickBatch({
    priority: [],
    pool: [
      { apiKey: 'key-direct-a', _reachFamily: 'freemodel' },
      { apiKey: 'key-direct-b', _reachFamily: 'freemodel' },
      { apiKey: 'key-proxy-c', egressIp: '198.51.100.10', _reachFamily: 'freemodel' },
      { apiKey: 'key-proxy-d', egressIp: '198.51.100.10', _reachFamily: 'freemodel' },
      { apiKey: 'key-proxy-e', egressIp: '198.51.100.11', _reachFamily: 'freemodel' }
    ],
    reserves: [],
    cool: []
  });
  assert.deepEqual(picked.map((route) => route.apiKey), ['key-direct-a', 'key-proxy-c', 'key-proxy-e']);

  const limited = pickBatch({
    priority: [],
    pool: [
      { apiKey: 'key-direct-a', _reachFamily: 'freemodel' },
      { apiKey: 'key-proxy-c', egressIp: '198.51.100.10', _reachFamily: 'freemodel' },
      { apiKey: 'key-proxy-e', egressIp: '198.51.100.11', _reachFamily: 'freemodel' }
    ],
    reserves: [],
    cool: []
  }, { maxProbes: 2 });
  assert.equal(limited.length, 2);

  const winnerMatches = new Function(
    'ENGINE_CODEX',
    `${functionSource('reachWinnerMatchesSelection', '\n// Legacy function name retained')}\nreturn reachWinnerMatchesSelection;`
  )('codex');
  const selected = { engine: 'codex', codexRouteModel: 'gpt-5.6-sol' };
  assert.equal(winnerMatches(selected, { engine: 'codex', model: 'gpt-5.6-sol' }), true);
  assert.equal(winnerMatches(selected, { engine: 'codex', model: 'gpt-5.5' }), false);
  assert.equal(winnerMatches(selected, { engine: 'claude', model: 'gpt-5.6-sol' }), false);
  assert.equal(winnerMatches(selected, {
    engine: 'claude',
    model: 'gpt-5.6-sol',
    crossEngineSameModelReserve: true
  }), true);
  assert.equal(winnerMatches(selected, {
    engine: 'claude',
    model: 'gpt-5.5',
    crossEngineSameModelReserve: true
  }), false);
});

test('FreeModel origin control time-slices keys per IP and never labels transport failure as a quota limit', () => {
  const summarizerSource = functionSource('summarizeFreeModelProbeResults', '\nfunction noteFreeModelProbeBatch');
  const summarize = new Function(`${summarizerSource}\nreturn summarizeFreeModelProbeResults;`)();
  const softOutage = Array.from({ length: 8 }, (_, index) => ({
    route: { apiKey: `soft-key-${index}`, _reachFamily: 'freemodel' },
    res: { ok: false, kind: index % 2 ? 'proxy_error' : 'error' }
  }));
  assert.equal(summarize(softOutage).suspectedOriginOutage, true);
  softOutage[0].res = { ok: false, kind: 'rate_limit' };
  assert.equal(summarize(softOutage).suspectedOriginOutage, false);

  const busyMixed = [
    ...Array.from({ length: 3 }, (_, index) => ({
      route: { apiKey: `soft-mixed-${index}`, _reachFamily: 'freemodel' },
      res: { ok: false, kind: 'server_error' }
    })),
    ...Array.from({ length: 2 }, (_, index) => ({
      route: { apiKey: `busy-mixed-${index}`, _reachFamily: 'freemodel' },
      res: { ok: false, kind: 'busy' }
    }))
  ];
  const busySummary = summarize(busyMixed);
  assert.equal(busySummary.suspectedOriginOutage, true, 'busy routes are excluded from provider evidence');
  assert.equal(busySummary.busy, 2);
  const onlyBusy = summarize(busyMixed.slice(3));
  assert.equal(onlyBusy.suspectedOriginOutage, false);
  assert.equal(onlyBusy.transientOnly, true);

  const terminalSource = functionSource('reachProbeFailureProvesExhaustion', '\nfunction rememberOpusReachProbeBatch');
  const terminal = new Function(`${terminalSource}\nreturn reachProbeFailureProvesExhaustion;`)();
  for (const kind of ['busy', 'aborted', 'proxy_error', 'server_error', 'error']) {
    assert.equal(terminal({ ok: false, kind }), false, kind);
  }
  for (const kind of ['rate_limit', 'invalid', 'dead', 'route_incompatible', 'tier2_required']) {
    assert.equal(terminal({ ok: false, kind }), true, kind);
  }

  const episodeHelpers = source.slice(
    source.indexOf('function freeModelReachEpisodeKey('),
    source.indexOf('function mergeFreeModelReachEpisodeIntoItem(')
  );
  const episodes = new Map();
  const activeEpisodes = new Map();
  const helperApi = new Function(
    'freeModelReachEpisodes',
    'active',
    'ENGINE_CLAUDE',
    'OPUS_REACH_SAGA_TTL_MS',
    'OPUS_REACH_PROBE_TIMEOUT_MS',
    `${episodeHelpers}\nreturn { currentFreeModelReachEpisode, resetFreeModelReachEpisodeForRoute };`
  )(episodes, activeEpisodes, 'claude', 300000, 15000);
  const created = helperApi.currentFreeModelReachEpisode(
    { engine: 'claude', codexRouteModel: 'claude-opus-5' },
    {}
  ).episode;
  created.pauseUntil = Date.now() + 60000;
  created.triedRoutes = ['freemodel:route-a'];
  const beforeGeneration = created.generation;
  assert.equal(helperApi.resetFreeModelReachEpisodeForRoute({ engine: 'claude', model: 'claude-opus-5' }), true);
  assert.deepEqual(created.triedRoutes, []);
  assert.equal(created.pauseUntil, 0);
  assert.equal(created.generation, beforeGeneration + 1);

  const prestart = functionSource('runClaudePrestartFirstReady', '\nasync function pickReadyClaudeRouteBeforeLaunch');
  assert.match(prestart, /CLAUDE_PRESTART_KEYS_PER_IP > 0[\s\S]*?group\.entries\.slice\(0, CLAUDE_PRESTART_KEYS_PER_IP\)[\s\S]*?: group\.entries/);
  assert.match(prestart, /CLAUDE_PROBE_EGRESS_REUSE_DELAY_MS/);
  assert.match(prestart, /await sleep\(CLAUDE_PROBE_EGRESS_REUSE_DELAY_MS\)/);

  assert.match(prestart, /const sweepTimeoutMs = Math\.max\(100, Number\(timeoutMs\)/);
  assert.match(prestart, /const sweepTimer = setTimeout\(\(\) => \{[\s\S]*?stopLaunching = true;[\s\S]*?controller\.abort\(\)/);
  assert.match(prestart, /clearTimeout\(sweepTimer\)[\s\S]*?return results\.filter\(Boolean\)/);

  const reachWrapper = functionSource('runFreeModelReachThrough', '\nfunction reachWinnerMatchesSelection');
  assert.match(reachWrapper, /state\.freeModelReachInFlight/);
  assert.match(reachWrapper, /freemodel reach coalesced/);
  assert.match(reachWrapper, /freeModelReachLeaderStillActive/);
  assert.match(reachWrapper, /parkBehindFreeModelReachLeader/);
  assert.match(reachWrapper, /sharedPauseMs/);
  assert.match(reachWrapper, /episodeGeneration/);
  assert.match(reachWrapper, /episode\.generation[\s\S]*?=== episodeGeneration/);
  assert.match(reachWrapper, /finally[\s\S]*?state\.freeModelReachInFlight = ''/);
  assert.match(source, /const freeModelReachEpisodes = new Map\(\)/);
  assert.match(source, /resetFreeModelReachEpisodeForRoute\(route\)/);

  const reach = functionSource('runOpusReachThrough', '\nasync function retryModelRateLimitedTurn');
  assert.match(reach, /const suspectedOriginOutage = !outcome\.route && reachHealth\.suspectedOriginOutage/);
  assert.match(reach, /OPUS_REACH_EXHAUSTIVE && !suspectedOriginOutage/);
  assert.match(reach, /reachProbeFailureProvesExhaustion/);
  assert.doesNotMatch(reach, /exhaustedRoutes\.push\(\.\.\.probeRoutes\)/);
  assert.match(reach, /scheduleProbeRound\(outageWaitMs\)/);
  assert.match(reach, /runFreeModelReachThrough\(key, state, item, settings/);
  assert.match(reach, /сбой origin, а не лимит ключей/);
  // A tiny probe is only transport evidence. Even exhaustive key coverage must
  // stop relaunching after several probe-OK / real-payload-failed routes.
  assert.match(reach, /Number\(item\.opusReachPinnedFails \|\| 0\) >= OPUS_REACH_PIN_FAIL_LIMIT/);
  assert.doesNotMatch(reach, /!OPUS_REACH_EXHAUSTIVE && Number\(item\.opusReachPinnedFails/);

  const controller = functionSource('noteFreeModelProbeBatch', '\nlet claudeProbeSlotsInUse');
  assert.match(controller, /okRatio >= FREEMODEL_PROBE_INCREASE_MIN_OK_RATIO/);
  assert.match(controller, /persistFreeModelProbeController\(\)/);
  assert.match(source, /freemodel probe controller restored cap=/);


  const routeFailure = functionSource('markRouteFailure', '\nfunction routeHoldRequiresRuntimeSuccess');
  assert.match(routeFailure, /meta = \{\}/);
  assert.match(routeFailure, /meta\.runtimeFailure \|\| prev\.runtimeFailure/);
  const holdPolicy = functionSource('routeHoldRequiresRuntimeSuccess', '\nfunction blacklistHoldRequiresRuntimeSuccess');
  assert.match(holdPolicy, /entry\.runtimeFailure/);
  assert.match(source, /markRouteFailure\(routeRef, failKind, reason, \{ runtimeFailure: true \}\)/);

  const recentHealth = functionSource('markClaudeRouteRecentOk', '\nfunction shouldPrestartProbeClaudeRoute');
  assert.match(recentHealth, /lastRuntimeOkAt/);
  assert.match(recentHealth, /lastProbeOkAt/);
  assert.match(recentHealth, /claudeRouteRecentRuntimeOkAt/);
  assert.match(recentHealth, /claudeRouteRecentProbeOkAt/);
  assert.match(recentHealth, /aRuntimeOk[\s\S]*?aSticky[\s\S]*?aProbeOk/);

  assert.match(recentHealth, /runtime_progress/);
  assert.match(recentHealth, /function noteClaudeRouteProductiveProgress/);
  const claudeMessages = functionSource('handleClaudeAssistantMessage', '\nfunction claudeToolUseProgress');
  assert.match(claudeMessages, /textLooksLikeProviderFailure/);
  assert.match(claudeMessages, /noteClaudeRouteProductiveProgress\(state\)/);

  const poller = functionSource('pollCodexJob', '\nfunction readCodexJsonlDelta');
  assert.match(poller, /state\.engine === ENGINE_CLAUDE[\s\S]*?!state\.routeProgressQualified/);
  assert.match(source, /routeProgressQualified: Boolean\(record\.routeProgressQualified\)/);
  assert.match(source, /routeProgressQualified: Boolean\(state\.routeProgressQualified\)/);

  const winnerSelector = functionSource('selectReachWinner', '\nlet claudeCodeAuthStatusCache');
  assert.match(winnerSelector, /const runtimeAt = claudeRouteRecentRuntimeOkAt\(route\)/);
  assert.match(winnerSelector, /if \(runtimeAt\) return done\(route, res, 'freemodel'\)/);

  assert.match(source, /OPUS_REACH_FREEMODEL_FIRST_OK_GRACE_MS/);
  assert.match(winnerSelector, /const controller = new AbortController\(\)/);
  assert.match(winnerSelector, /signal: controller\.signal/);
  assert.match(winnerSelector, /freeModelGraceTimer = setTimeout/);
  assert.match(winnerSelector, /controller\.abort\(\)/);
  assert.match(winnerSelector, /results: results\.slice\(\)/);
  assert.match(source, /CONTEXT_OVERFLOW_RESET_RETRY_MS/);
  assert.match(source, /waitMs: contextSessionReset[\s\S]*?CONTEXT_OVERFLOW_RESET_RETRY_MS/);


  const claudeJson = functionSource('handleClaudeJsonLine', '\nfunction handleClaudeAssistantMessage');
  assert.match(claudeJson, /const terminalError = event\.error/);
  assert.match(claudeJson, /terminalError \|\| state\.errorText \|\| 'Claude Code вернул ошибку'/);
  const provider5xxBreaker = functionSource('recordClaudeProviderServerError', '\nfunction recordClaudeProviderAccessError');
  assert.match(source, /CLAUDE_PROVIDER_5XX_BREAKER_REQUIRE_EXHAUSTED/);
  assert.match(provider5xxBreaker, /!CLAUDE_PROVIDER_5XX_BREAKER_REQUIRE_EXHAUSTED \|\| freeModelExhausted/);
  const retryScheduler = functionSource('scheduleModelRateLimitRetry', '\n\/\/ OPUS PARALLEL REACH-THROUGH orchestrator\.');
  assert.match(retryScheduler, /if \(sharedFreeModelRoute\)[\s\S]*?recordClaudeProviderServerError/);


  assert.match(source, /CLAUDE_PROVIDER_SILENT_BREAKER_THRESHOLD/);
  assert.match(source, /claudeProviderSilentErrorEvents: pruneClaudeProviderBreakerEvents/);
  assert.match(source, /providerBreakerState && providerBreakerState\.claudeProviderSilentErrorEvents/);
  const silentBreaker = functionSource(
    'recordClaudeProviderSilentPayloadFailure',
    '\nfunction recordClaudeProviderAccessError'
  );
  assert.match(silentBreaker, /new Set\([\s\S]*?event\.routeKey/);
  assert.match(silentBreaker, /uniqueRoutes >= CLAUDE_PROVIDER_SILENT_BREAKER_THRESHOLD/);
  assert.match(silentBreaker, /setClaudeProviderPause\([\s\S]*?'silent_payload'/);
  assert.match(silentBreaker, /noteClaudeProviderPayloadSuccess/);
  assert.match(silentBreaker, /state\.routeProgressQualified/);
  assert.match(silentBreaker, /lastClaudeCompactingAt/);
  assert.match(retryScheduler, /const silentPayloadFailure = isClaudeDirectPayloadSilentFailure/);
  assert.match(retryScheduler, /recordClaudeProviderSilentPayloadFailure/);
  assert.doesNotMatch(retryScheduler, /&& !claudeProviderBreaker\.paused/);
  assert.match(retryScheduler, /exhaustive reach owns provider-family[\s\S]*?after FreeModel is exhausted/);
  assert.match(retryScheduler, /const directProviderPauseActive/);
  assert.match(retryScheduler, /const willSwitch = claudeProviderPausedForSwitch/);
  assert.match(retryScheduler, /молчания полноразмерных запросов/);
  assert.match(recentHealth, /noteClaudeProviderPayloadSuccess\(route\)/);

  const preflightRaceSource = functionSource('preflightRace', '\nasync function leaseLiveProxy');
  assert.match(preflightRaceSource, /const failed = \[\]/);
  assert.match(preflightRaceSource, /if \(anyOk\)[\s\S]*?banLiveProxy/);
  assert.match(preflightRaceSource, /common-failure:[\s\S]*?no bans/);
  const proxySweep = functionSource('runLiveProxyHealthSweep', '\nasync function runClaudeKeyHealthSweep');
  assert.match(proxySweep, /rechecked = await mapLimit/);
  assert.match(proxySweep, /streamCommonFailure/);
  assert.match(proxySweep, /skipping bans/);

  const giveUp = functionSource('giveUpCodexTurn', '\nfunction scheduleRecoveredModelRetry');
  assert.match(giveUp, /Лимит провайдера/);
  assert.match(giveUp, /FreeModel временно не отвечает/);
  assert.match(giveUp, /не считается подтверждённым лимитом без ответа 402\/429/);
  assert.doesNotMatch(giveUp, /isClaudeAccessGiveUp \? 'Маршруты FreeModel недоступны' : 'Модель исчерпана'/);
});

test('provider quota aliases classify Wellflow 402 insufficient_quota as a real limit', () => {
  const classify = new Function(
    `${functionSource('isModelRateLimitError', '\nfunction isModelAccessError')}\nreturn isModelRateLimitError;`
  )();
  assert.equal(classify('API Error: 402 insufficient_quota'), true);
  assert.equal(classify('API Error: 402 insufficient quota'), true);
  assert.equal(classify('API Error: 500 server_error'), false);
});

test('1C bridge has isolated health, stable diagnostics, and a /v1 Codex responses base', () => {
  const start = functionSource('startOnecAiBridge', '\nfunction inferSessionEngineFromDisk');
  assert.match(start, /isRouteCoolingDown: isOnecBridgeRouteCoolingDown/);
  assert.match(start, /markRouteSuccess: markOnecBridgeRouteSuccess/);
  assert.match(start, /markRouteFailure: markOnecBridgeRouteFailure/);

  const preflight = functionSource('onecBridgePreflightRoutes', '\nasync function buildOnecAiBridgeRoutes');
  assert.match(preflight, /markOnecBridgeRouteSuccess/);
  assert.match(preflight, /markOnecBridgeRouteFailure/);
  assert.doesNotMatch(preflight, /markRouteSuccess\(|markRouteFailure\(/);

  const routeBuilder = functionSource('buildOnecAiBridgeRoutes', '\nfunction onecBridgeClaudePrompt');
  assert.match(routeBuilder, /request && request\.diagnostic \? diagnosticRouteOffset\+\+ : null/);

  const baseUrl = new Function(
    'trimTrailingSlash',
    `${functionSource('onecBridgeCodexBaseUrl', '\nfunction invokeOnecBridgeCodexRoute')}\nreturn onecBridgeCodexBaseUrl;`
  )((value) => String(value || '').replace(/\/+$/, ''));
  assert.equal(baseUrl({ baseUrl: 'http://127.0.0.1:19787', wireApi: 'responses' }), 'http://127.0.0.1:19787/v1');
  assert.equal(baseUrl({ baseUrl: 'https://example.test/v1', wireApi: 'responses' }), 'https://example.test/v1');
  assert.equal(baseUrl({ baseUrl: 'https://example.test/custom', wireApi: 'chat' }), 'https://example.test/custom');
});

test('FreeModel reach first-ready aborts the slow probe tail instead of waiting for the full batch', async () => {
  const selectorSource = functionSource('selectReachWinner', '\nlet claudeCodeAuthStatusCache');
  const aborted = new Set();
  const probe = (route, _proxy, options = {}) => new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish({ ok: true, kind: 'ok', durationMs: route.delayMs }), route.delayMs);
    if (options.signal) options.signal.addEventListener('abort', () => {
      aborted.add(route.label);
      finish({ ok: false, kind: 'aborted', durationMs: route.delayMs });
    }, { once: true });
  });
  const select = new Function(
    'OPUS_REACH_PROBE_TIMEOUT_MS',
    'WELLFLOW_RESERVE_LAST',
    'OPUS_REACH_WINNER_GRACE_MS',
    'OPUS_REACH_FREEMODEL_FIRST_OK_GRACE_MS',
    'probeFreeModelRoute',
    'claudeRouteRecentRuntimeOkAt',
    'safeErrorMessage',
    `${selectorSource}\nreturn selectReachWinner;`
  )(22000, true, 20, 15, probe, () => 0, (error) => String(error && error.message || error));

  const started = Date.now();
  const result = await select([
    { label: 'fast', delayMs: 12, _reachFamily: 'freemodel' },
    { label: 'slow', delayMs: 300, _reachFamily: 'freemodel' }
  ], { waitForFreeModelBatch: true, timeoutMs: 1000 });
  const elapsed = Date.now() - started;
  assert.equal(result.route.label, 'fast');
  assert.ok(elapsed < 120, `first-ready took ${elapsed}ms`);
  assert.ok(aborted.has('slow'));
  assert.equal(result.results.some((row) => row.res && row.res.kind === 'aborted'), false);
});

test('GPT sanitizer forwards each pinned route through its real egress proxy', () => {
  const builder = functionSource('buildGptProxyRoutes', '\nfunction buildCodexFallbackRoutes');
  assert.match(builder, /sanitizerProxyHeader:\s*isLocalhostUrl\(FREEMODEL_GPT_BASE_URL\)/);

  const headerHelper = functionSource('freeModelSanitizerEnvHeaders', '\nfunction buildCodexArgs');
  assert.match(headerHelper, /X-FreeModel-Egress-Proxy/);
  assert.match(headerHelper, /X-FreeModel-Upstream/);
  const args = functionSource('buildCodexArgs', '\nfunction shouldUseCodexFastMode');
  assert.match(args, /freeModelSanitizerEnvHeaders\(route\)/);
  assert.match(source, /childEnv\.FREEMODEL_EGRESS_PROXY = route\.proxyUrl/);
  assert.match(source, /childEnv\.FREEMODEL_UPSTREAM_ID = route\.freeModelUpstreamId/);

  assert.match(sanitizerSource, /const EGRESS_PROXY_HEADER = 'x-freemodel-egress-proxy'/);
  assert.match(sanitizerSource, /const UPSTREAM_HEADER = 'x-freemodel-upstream'/);
  assert.match(sanitizerSource, /delete headers\[EGRESS_PROXY_HEADER\]/);
  assert.match(sanitizerSource, /CONNECT \$\{targetHost\}:\$\{targetPort\} HTTP\/1\.1/);
  assert.match(sanitizerSource, /agent:\s*selectedAgent/);
});

test('the central route-chain builder covers every automatic and explicit provider preference', () => {
  const builder = functionSource('buildCodexRoutesForPreference', '\nfunction normalizedRoutePreference');
  assert.match(builder, /preference === ROUTE_AUTO/);
  assert.match(builder, /routePreferenceClaudeModel\(preference\)/);
  assert.match(builder, /routePreferenceVmprotectModel\(preference\)/);
  assert.match(builder, /routePreferenceClaudeRelayModel\(preference\)/);
  assert.match(builder, /routePreferenceWellflowModel\(preference\)/);
  assert.match(builder, /routePreferenceFreeModelClaudeModel\(preference\)/);
  assert.match(builder, /routePreferenceModel\(preference\)/);
  assert.match(builder, /routePreferenceMatches\(route, preference\)/);

  const automaticGpt = functionSource('buildCodexFallbackRoutes', '\n// Verified sticky Opus');
  assert.match(automaticGpt, /buildWellflowGptSameModelReserveRoutes/);
  assert.match(automaticGpt, /const all = \[\.\.\.gptRoutes, \.\.\.sameModelReserves\]/);
  const gptSameModelReserve = functionSource('buildWellflowGptSameModelReserveRoutes', '\nfunction buildCodexFallbackRoutes');
  assert.match(gptSameModelReserve, /crossEngineSameModelReserve: true/);
  assert.match(gptSameModelReserve, /hiddenAutoReserve: true/);
  const routeMenu = functionSource('buildCodexRouteOptions', '\nfunction agentRouteReadinessError');
  assert.match(routeMenu, /filter\(\(route\) => !route\.hiddenAutoReserve\)/);

  const automaticClaude = functionSource('buildFreeModelClaudeChain', '\nfunction reachProxyTag');
  assert.match(automaticClaude, /buildFreeModelDirectClaudeRoutes/);
  assert.match(automaticClaude, /buildAgentRouterRoutes/);
  assert.match(automaticClaude, /buildClaudeRelayRoutes/);
  assert.match(automaticClaude, /buildWellflowRoutes/);
  assert.match(automaticClaude, /buildClaudeSameModelOmniFallbackRoutes/);
  assert.match(automaticClaude, /buildFmclaudeGatewayRoutes/);
  assert.match(automaticClaude, /isGatewayOnlyModel/);

  const pausedClaude = functionSource('buildClaudeProviderPauseFallbackRoutes', '\nfunction firstAvailableClaudeProviderPauseFallbackRoute');
  assert.match(pausedClaude, /isGatewayOnlyModel\(selected\)/);
  assert.match(pausedClaude, /buildFmclaudeGatewayRoutes\(selected\)/);
});

test('Fable auto never widens its model contract to Kimi or EuroModels', () => {
  const automaticClaude = functionSource('buildFreeModelClaudeChain', '\nfunction reachProxyTag');
  assert.doesNotMatch(automaticClaude, /Kimi|EuroModels|euromodels|crossEngineFableReserve/);

  const pausedClaude = functionSource(
    'buildClaudeProviderPauseFallbackRoutes',
    '\nfunction firstAvailableClaudeProviderPauseFallbackRoute'
  );
  assert.doesNotMatch(pausedClaude, /Kimi|EuroModels|euromodels|crossEngineFableReserve/);

  const routeDescription = functionSource(
    'claudeAutoRouteOrderDescription',
    '\nfunction vmprotectPresetRouteDescription'
  );
  assert.doesNotMatch(routeDescription, /Kimi|EuroModels|euromodels/);
});

test('full exhaustion arms, resets and consumes the durable route-chain recovery baton', () => {
  const retry = functionSource('retryModelRateLimitedTurn', '\n// Canonical durable handoff');
  const resetAttempts = retry.indexOf('item.modelRetryAttempts = 0');
  const resetReachLedger = retry.indexOf('resetOpusReachExhaustion(item)', resetAttempts);
  const lease = retry.indexOf('buildRetryStartingLease(', resetReachLedger);
  assert.ok(resetAttempts >= 0);
  assert.ok(resetReachLedger > resetAttempts);
  assert.ok(lease > resetReachLedger);
  assert.match(retry, /const restartRouteChain = Boolean\(/);
  assert.match(retry, /item\.autoContinueRecoveryFromRouteStart/);
  assert.match(retry, /\)\s*&&\s*!item\.compactionSessionResetRetryPending/);
  assert.match(retry, /delete item\.opusReachPinnedRouteKey/);
  assert.match(retry, /item\.routeApiKey = ''/);
  assert.match(retry, /item\.fableT1Active = false/);
  assert.match(retry, /item\.priorityCcFallback = false/);

  const scheduler = functionSource('scheduleAutoContinueFailureRetry', '\n// Terminal failure:');
  const arm = scheduler.indexOf('item.autoContinueRecoveryFromRouteStart = true');
  const durableWait = scheduler.indexOf("persistJobState(key, state, { force: true, durable: true, status: 'running' })");
  assert.ok(arm >= 0);
  assert.ok(durableWait > arm);

  const giveUp = functionSource('giveUpCodexTurn', '\nfunction scheduleRecoveredModelRetry');
  assert.match(giveUp, /details\.routeChainExhausted/);
  assert.match(giveUp, /routePreferenceClaudeModel\(failedPreference\)/);
  assert.match(giveUp, /restartRouteChain/);
  assert.match(giveUp, /recoverFromFreeModel/);

  const noNextStart = source.indexOf('if (willSwitch && !nextRoute)');
  const noNextSwitchNow = source.indexOf("} else if (kind === 'switch_now'", noNextStart);
  const providerPauseBranch = source.slice(noNextStart, noNextSwitchNow);
  assert.match(providerPauseBranch, /item\.autoContinueRecoveryFromRouteStart = true/);
  assert.match(providerPauseBranch, /if \(!fableEndpointRecoveryPending\)/);

  const fableGiveUpStart = source.indexOf('fable no-provider give-up');
  const fableGiveUpEnd = source.indexOf('return;', fableGiveUpStart);
  assert.ok(fableGiveUpStart >= 0);
  const fableOutage = source.slice(source.indexOf('// FABLE-5 outage handling.'), fableGiveUpEnd);
  const modelRetryScheduler = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(modelRetryScheduler, /const fableEndpointRecoveryPending = isFableJob/);
  assert.match(fableOutage, /if \(fableEndpointRecoveryPending\)/);
  assert.match(fableOutage, /outageMs >= FABLE_NO_PROVIDER_GRACE_MS\s*&&\s*nextRoute/);
  assert.match(source.slice(fableGiveUpStart, fableGiveUpEnd), /restartRouteChain:\s*true/);
  assert.doesNotMatch(source.slice(fableGiveUpStart, fableGiveUpEnd), /routeChainExhausted:\s*true/);

  const launch = functionSource('runCodexTurnClaimed', '\nfunction buildCodexWrapperScript');
  const pid = launch.indexOf('state.pid = child.pid || null');
  const consume = launch.indexOf('delete item.autoContinueRecoveryFromRouteStart', pid);
  const durableStarted = launch.indexOf('persistJobState(key, state, { durable: true })', consume);
  assert.ok(pid >= 0);
  assert.ok(consume > pid);
  assert.ok(durableStarted > consume);

  const prestart = functionSource('pickReadyClaudeRouteBeforeLaunch', '\nfunction probeClaudeRoute');
  assert.match(prestart, /item\.autoContinueRecoveryFromFreeModel/);
  assert.match(prestart, /freeModelRecoveryModelFromSettings\(settings\)/);
  assert.match(prestart, /buildFreeModelDirectClaudeRoutes\(recoveryModel/);

  const resetFieldsStart = source.indexOf('const OWNER_REPLACEMENT_RESET_FIELDS = [');
  const resetFieldsEnd = source.indexOf('];', resetFieldsStart);
  assert.match(source.slice(resetFieldsStart, resetFieldsEnd), /'autoContinueRecoveryFromRouteStart'/);
  assert.match(source.slice(resetFieldsStart, resetFieldsEnd), /'autoContinueRecoveryFromFreeModel'/);
});

test('repeat overflow and incompatible history park the task before any terminal unpin', () => {
  const start = source.indexOf('if (isContextWindowError(reason))');
  const end = source.indexOf('// Provider failure:', start);
  const body = source.slice(start, end);
  const overflowPark = body.indexOf("kind: 'context_overflow'");
  const incompatiblePark = body.indexOf("kind: 'incompatible_session'");
  const firstUnpin = body.indexOf("unpinQueueItem(item, 'failed')");

  assert.ok(overflowPark >= 0);
  assert.ok(incompatiblePark > overflowPark);
  assert.ok(firstUnpin > overflowPark);

  const structuralClaim = body.indexOf('claimContextOverflowRetry(item, retiredOverflowSessionId)');
  const structuralRetry = body.indexOf('await retryModelRateLimitedTurn(key, state)', structuralClaim);
  const genericAutoPark = body.indexOf('scheduleAutoContinueFailureRetry(key, state, reason', structuralRetry);
  assert.ok(structuralClaim >= 0, 'every newly retired session must claim its own fresh-session retry');
  assert.ok(structuralRetry > structuralClaim);
  assert.ok(genericAutoPark > structuralRetry, 'Auto parking is only a fallback after structural retry cannot be claimed');
  assert.doesNotMatch(body.slice(structuralClaim, structuralRetry), /isAutoContinueEnabled|shouldKeepUnresolvedCampaign/);
  assert.doesNotMatch(body, /contextSessionReset && !item\.contextOverflowRetryDone/);
});

test('give-up retains process loss, no-progress and access failures when auto-continue is armed', () => {
  const body = functionSource('giveUpCodexTurn', '\nfunction scheduleRecoveredModelRetry');
  assert.match(body, /shouldKeepUnresolvedCampaign\(/);
  assert.match(body, /scheduleAutoContinueFailureRetry\(/);
  assert.doesNotMatch(body, /!details\.noProgress\s*&&\s*!isProcessLostGiveUp/);
});

test('readiness failure becomes a recoverable state only after the full item is active', () => {
  const readiness = source.indexOf('const readinessError = agentRouteReadinessError(route);');
  const activeSet = source.indexOf('active.set(key, state);', readiness);
  const park = source.indexOf('scheduleAutoContinueFailureRetry(key, state, readinessError', activeSet);
  const terminalUnpin = source.indexOf("unpinQueueItem(item, 'failed')", park);

  assert.ok(readiness >= 0);
  assert.ok(activeSet > readiness);
  assert.ok(park > activeSet);
  assert.ok(terminalUnpin > park);
});

test('readiness recovery is persisted as running wait and survives startup reconciliation', () => {
  const scheduler = functionSource('scheduleAutoContinueFailureRetry', '\n// Terminal failure:');
  assert.match(scheduler, /persistJobState\(key, state, \{ force: true, durable: true, status: 'running' \}\)/);

  const key = '-100:4002';
  const item = { turnId: 'readiness-turn', chatId: -100, threadId: 4002, prompt: 'finish' };
  const jobs = {
    [key]: {
      status: 'running',
      pid: null,
      lastEvent: 'task.recovery_wait',
      autoContinueModelRetries: 1,
      modelRetryNextAt: 123456,
      item
    }
  };
  const queues = {};
  const result = reconcileStartingJobs(jobs, queues, () => null);

  assert.deepEqual(result, { promotedKeys: [], requeuedKeys: [], droppedKeys: [], droppedItems: [] });
  assert.equal(jobs[key].item, item);
  assert.equal(jobs[key].lastEvent, 'task.recovery_wait');
  assert.deepEqual(queues, {});
});

test('starting-lease recovery durably commits queue before deleting the lease', () => {
  const consumeRecoveredStartingLeaseBatons = new Function(
    `${functionSource('consumeRecoveredStartingLeaseBatons', '\nfunction recoverActiveJobs')}\nreturn consumeRecoveredStartingLeaseBatons;`
  )();
  const recoveredRecord = {
    recoveryRetry: true,
    item: {
      autoContinueRecoveryRetry: true,
      autoContinueRecoveryFromRouteStart: true,
      autoContinueRecoveryFromFreeModel: true,
      compactionSessionResetRetryPending: true
    }
  };
  assert.equal(consumeRecoveredStartingLeaseBatons(recoveredRecord), true);
  assert.equal(recoveredRecord.recoveryRetry, false);
  assert.equal(recoveredRecord.item.autoContinueRecoveryRetry, undefined);
  assert.equal(recoveredRecord.item.autoContinueRecoveryFromRouteStart, undefined);
  assert.equal(recoveredRecord.item.autoContinueRecoveryFromFreeModel, undefined);
  assert.equal(recoveredRecord.item.compactionSessionResetRetryPending, undefined);
  assert.equal(recoveredRecord.item.compactionSessionResetRetryDone, true);

  const recovery = functionSource('recoverActiveJobs', '\nfunction recoverPendingModelRetryJobs');
  const reconcile = recovery.indexOf('reconcileStartingJobs(');
  const consumeBatons = recovery.indexOf('consumeRecoveredStartingLeaseBatons(jobs[promotedKey])', reconcile);
  const queueSave = recovery.indexOf('saveJsonDurable(queuesFile, queues, { backup: true })', reconcile);
  const leaseSave = recovery.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', queueSave);

  assert.ok(reconcile >= 0);
  assert.ok(consumeBatons > reconcile);
  assert.ok(queueSave > consumeBatons);
  assert.ok(queueSave > reconcile);
  assert.ok(leaseSave > queueSave);
});

test('every normal queue mutation is durable and queue startup can recover its backup', () => {
  assert.match(source, /const queues = loadJsonWithBackup\(queuesFile, \{\}\)/);
  assert.doesNotMatch(source, /saveJson\(queuesFile, queues\)/);
  const durableQueueWrites = source.match(/saveJsonDurable\(queuesFile, queues, \{ backup: true \}\)/g) || [];
  assert.ok(durableQueueWrites.length >= 10, `durable queue writes=${durableQueueWrites.length}`);
});

test('generic retry metadata survives restart and wait detection is delegated to lifecycle code', () => {
  assert.match(source, /autoContinueRetryKind: state\.autoContinueRetryKind \|\| ''/);
  assert.match(source, /autoContinueRetryKind: record\.autoContinueRetryKind \|\| ''/);
  assert.match(source, /function isModelRetryWaiting\(state\) \{\s*return isDurableRetryWaiting\(state\);\s*\}/s);
  assert.match(source, /state\.lastEvent = 'task\.recovery_wait'/);
});

test('overflow summaries use a bounded cumulative ledger instead of losing earlier rotations', () => {
  const body = functionSource('retireOverflowedSession', '\nfunction retireClaudeSessionAfterProxyStalls');
  assert.match(body, /contextRecoveryBasePrompt/);
  assert.match(body, /mergeContextRecoveryLedger\(item, summary/);
  assert.match(body, /appendSessionResetNotice\(item\.contextRecoveryBasePrompt[\s\S]*cumulativeSummary/);
  assert.doesNotMatch(body, /appendSessionResetNotice\(item\.prompt/);
});

test('a successful compaction-stall reset is durable before the watchdog kills Claude', () => {
  const reset = functionSource(
    'retireClaudeSessionAfterCompactionStall',
    '\nfunction detachCompactionResetSession'
  );
  assert.match(reset, /item\.compactionSessionResetRetryPending = true/);
  const retiredId = reset.indexOf('item.compactionSessionResetRetiredSessionId = sessionId');
  assert.ok(retiredId >= 0);

  const watchdog = functionSource('pollCodexJob', '\nfunction observeCodexStderr');

  assert.match(source, /CLAUDE_COMPACTION_STALL_TIMEOUT_MS/);
  assert.match(source, /lastClaudeCompactingAt: Number\(record\.lastClaudeCompactingAt/);
  assert.match(source, /lastClaudeCompactingAt: Number\(state\.lastClaudeCompactingAt/);
  assert.match(source, /state\.lastClaudeCompactingAt = now/);
  assert.match(source, /state\.lastClaudeCompactingAt = 0/);
  assert.match(watchdog, /const compactingAt = Number\(state\.lastClaudeCompactingAt/);
  assert.match(watchdog, /const effectiveLastAt = compactingActive \? compactingAt : lastAt/);
  // The compaction budget is delegated to lib/claude-stall-window.js and must be passed
  // through UNCAPPED: the old Math.min(normalEffectiveTimeout, ...) silently clamped it to
  // the reasoning window. See test/claude-stall-window.test.js for the arithmetic contract.
  assert.match(watchdog, /compactionStallTimeoutMs: CLAUDE_COMPACTION_STALL_TIMEOUT_MS/);
  assert.doesNotMatch(watchdog, /Math\.min\(normalEffectiveTimeout,\s*CLAUDE_COMPACTION_STALL_TIMEOUT_MS\)/);
  const compacting = watchdog.indexOf('if (compactingStall)');
  const retired = watchdog.indexOf('retireClaudeSessionAfterCompactionStall(', compacting);
  const durable = watchdog.indexOf(
    "persistJobState(key, state, { force: true, durable: true, status: 'running' })",
    retired
  );
  const detach = watchdog.indexOf('detachCompactionResetSession(key, state.item)', durable);
  const kill = watchdog.indexOf("killJobProcessGroup(state, 'SIGTERM')", detach);
  const compactingBranch = watchdog.slice(compacting, kill);

  assert.ok(compacting >= 0);
  assert.ok(retired > compacting);
  assert.ok(durable > retired);
  assert.ok(detach > durable);
  assert.ok(kill > detach);
  assert.match(compactingBranch, /catch \(error\)[\s\S]*state\.stallKilled = false/);
  assert.match(compactingBranch, /state\.stallKilled = false;[\s\S]*return;/);

  const detacher = functionSource('detachCompactionResetSession', '\nfunction retireClaudeSessionAfterEmptyAnswer');
  assert.match(detacher, /if \(mappedSessionId && mappedSessionId !== retiredSessionId\) return false/);
  assert.match(detacher, /if \(mappedSessionId === retiredSessionId\) rememberPrevSession\(key\)/);
  assert.match(detacher, /saveJsonDurable\(sessionsFile, sessions\)/);
  assert.match(detacher, /saveJsonDurable\(sessionEnginesFile, sessionEngines\)/);
});

test('a fresh observed-only Claude session can recover from a compaction stall', () => {
  const reset = functionSource(
    'retireClaudeSessionAfterCompactionStall',
    '\nfunction detachCompactionResetSession'
  );
  const observedSession = reset.indexOf(
    'const observedSessionId = state && state.observedSessionId'
  );
  const chooseObserved = reset.indexOf(
    "const sessionId = String(observedSessionId || (state && state.sessionId) || '')"
  );
  const mappingGuard = reset.indexOf(
    'if (!observedSessionId && sessions[key] && sessions[key] !== sessionId) return false'
  );
  const summary = reset.indexOf('buildOverflowSessionSummary(resetContext)');
  const pending = reset.indexOf('item.compactionSessionResetRetryPending = true', summary);
  const clearObserved = reset.indexOf('state.observedSessionId = null', pending);

  assert.ok(observedSession >= 0);
  assert.ok(chooseObserved > observedSession);
  assert.ok(mappingGuard > chooseObserved);
  assert.ok(summary > mappingGuard);
  assert.ok(pending > summary);
  assert.ok(clearObserved > pending);
});

test('compaction recovery is idempotent per session and opens a per-turn circuit after two fresh handoffs', () => {
  const resetSource = functionSource(
    'retireClaudeSessionAfterCompactionStall',
    '\nfunction detachCompactionResetSession'
  );
  assert.doesNotMatch(resetSource, /item\.compactionSessionResetDone\) return false/);
  assert.match(resetSource, /compactionSessionResetRetiredSessions/);
  assert.match(resetSource, /CLAUDE_COMPACTION_RESET_MAX_PER_TURN/);
  assert.match(resetSource, /compactionSessionResetCircuitOpen/);
  assert.match(resetSource, /mergeContextRecoveryLedger\(item, summary/);
  assert.match(resetSource, /appendCompactionSessionResetNotice\(\s*item\.contextRecoveryBasePrompt[\s\S]*cumulativeSummary/);

  const retire = new Function(`
    const ENGINE_CLAUDE = 'claude';
    const CLAUDE_RESUME_MAX_SESSION_BYTES = 700000;
    const CLAUDE_COMPACTION_RESET_MAX_PER_TURN = 2;
    const sessions = { topic: 'session-b' };
    const fs = { existsSync: () => false, statSync: () => ({ size: 0 }) };
    function findAgentSessionFile() { return ''; }
    function buildOverflowSessionSummary() { return { itemCount: 2, text: 'summary' }; }

    function mergeContextRecoveryLedger(_item, summary) { return summary; }
    function appendCompactionSessionResetNotice(prompt, key, ctx) {
      return String(prompt) + '|retired=' + ctx.retiredSessionId;
    }
    function appendProgress() {}
    ${resetSource}
    return retireClaudeSessionAfterCompactionStall;
  `)();

  const item = {
    compactionSessionResetDone: true,
    compactionSessionResetRetryDone: true,
    compactionSessionResetRetiredSessionId: 'session-a',
    compactionSessionResetRetiredSessions: ['session-a'],
    compactionSessionResetAttempts: 1,
    contextRecoveryBasePrompt: 'BASE',
    prompt: 'BASE|retired=session-a'
  };
  const stateB = { sessionId: 'session-b', observedSessionId: 'session-b' };
  assert.equal(retire('topic', stateB, item, 90000), true);
  assert.equal(item.compactionSessionResetRetryPending, true);
  assert.equal(item.compactionSessionResetRetryDone, undefined);
  assert.equal(item.compactionSessionResetAttempts, 2);
  assert.equal(item.compactionSessionResetCircuitOpen, undefined);
  assert.equal(item.compactionSessionResetRetiredSessionId, 'session-b');
  assert.deepEqual(item.compactionSessionResetRetiredSessions, ['session-a', 'session-b']);
  assert.equal(item.prompt, 'BASE|retired=session-b');
  assert.equal(stateB.sessionId, null);
  assert.equal(stateB.observedSessionId, null);

  const promptAfterFirstRetire = item.prompt;
  const stateBStale = { sessionId: 'session-b', observedSessionId: 'session-b' };
  assert.equal(retire('topic', stateBStale, item, 91000), true);
  assert.equal(item.prompt, promptAfterFirstRetire, 'same session must not nest another summary');
  assert.equal(item.compactionSessionResetRetiredSessions.filter((id) => id === 'session-b').length, 1);
  assert.equal(item.compactionSessionResetRetryPending, true);

  const stateC = { sessionId: 'session-c', observedSessionId: 'session-c' };
  assert.equal(retire('topic', stateC, item, 92000), true);
  assert.equal(item.compactionSessionResetRetryPending, undefined, 'circuit must not arm another structural retry');
  assert.equal(item.compactionSessionResetCircuitOpen, true);
  assert.equal(item.compactionSessionResetCircuitSessionId, 'session-c');
  assert.equal(item.compactionSessionResetCircuitCount, 3);
  assert.equal(item.compactionSessionResetRetiredSessions.at(-1), 'session-c');
  assert.equal(item.prompt, 'BASE|retired=session-c');
  assert.equal(stateC.sessionId, null);
  assert.equal(stateC.observedSessionId, null);

  const promptAfterCircuit = item.prompt;
  const stateCStale = { sessionId: 'session-c', observedSessionId: 'session-c' };
  assert.equal(retire('topic', stateCStale, item, 93000), true);
  assert.equal(item.prompt, promptAfterCircuit, 'circuit-open stale session must remain idempotent');
  assert.equal(item.compactionSessionResetRetryPending, undefined);

  const resetFields = source.slice(
    source.indexOf('const OWNER_REPLACEMENT_RESET_FIELDS = ['),
    source.indexOf('function prepareOwnerReplacementItem')
  );
  for (const field of [
    'compactionSessionResetRetiredSessionId',
    'compactionSessionResetRetiredSessions',
    'compactionSessionResetSummaryItems',
    'compactionSessionResetAttempts',
    'compactionSessionResetCircuitOpen',
    'compactionSessionResetCircuitSessionId',
    'compactionSessionResetCircuitCount',
    'contextOverflowLastRetriedSessionId',
    'contextOverflowRetryCount',
    'contextRecoveryBasePrompt',
    'contextRecoveryLedgerVersion',
    'contextRecoveryLedgerItems',
    'contextRecoveryLedgerSessions'
  ]) {
    assert.match(resetFields, new RegExp(`'${field}'`));
  }
});

test('an open compaction circuit rotates one route and never enters exhaustive FreeModel reach', () => {
  const finalize = functionSource('finalizeCodexJob', '\n// LEAK FIX:');
  assert.match(finalize, /const compactionCircuitFailure = Boolean\([\s\S]*compactionSessionResetCircuitOpen/);
  assert.match(finalize, /if \(compactionCircuitFailure\) kind = 'compaction_circuit'/);
  assert.match(finalize, /without mass|без массовой проверки ключей|compaction circuit fallback/i);

  const retry = functionSource('scheduleModelRateLimitRetry', '\n// OPUS PARALLEL REACH-THROUGH');
  assert.match(retry, /kind !== 'compaction_circuit'/);
  const reachStart = retry.indexOf('const sharedFreeModelFailure');
  const reachEnd = retry.indexOf('runFreeModelReachThrough(', reachStart);
  const reachBlock = retry.slice(reachStart, reachEnd);
  assert.doesNotMatch(reachBlock, /compaction_circuit/);
  assert.match(retry, /kind === 'compaction_circuit'[\s\S]*fresh-session повтор/);

  const switcher = functionSource('shouldSwitchCodexRoute', '\nfunction freeModelSanitizerEnvHeaders');
  assert.match(switcher, /kind === 'compaction_circuit'\) return true/);
});

test('restart migrates a legacy compaction wait to an immediate durable fresh-session retry', () => {
  const migration = functionSource('migrateRecoveredLegacyCompactionWait', '\nfunction recoverActiveJobs');
  assert.match(migration, /!\/compacting\|сжати\/i\.test\(reason\)/);
  assert.match(migration, /retireClaudeSessionAfterCompactionStall/);
  assert.match(migration, /const retryMs = CONTEXT_OVERFLOW_RESET_RETRY_MS/);
  assert.match(migration, /state\.modelRetryNextAt = Date\.now\(\) \+ retryMs/);
  assert.match(migration, /state\.autoContinueRetryKind = 'compaction_stall'/);
  const persist = migration.indexOf("persistJobState(key, state, { force: true, durable: true, status: 'running' })");
  const detach = migration.indexOf('detachCompactionResetSession(key, state.item)', persist);
  assert.ok(persist >= 0);
  assert.ok(detach > persist, 'fresh-session baton must be durable before old mapping is detached');

  const recovery = functionSource('recoverActiveJobs', '\nfunction createStateFromJobRecord');
  const migrate = recovery.indexOf('migrateRecoveredLegacyCompactionWait(key, state)');
  const schedule = recovery.indexOf('scheduleRecoveredModelRetry(key, state)', migrate);
  assert.ok(migrate >= 0);
  assert.ok(schedule > migrate);
  assert.match(recovery, /legacyCompaction=\$\{migratedLegacyCompaction \? 1 : 0\}/);
});

test('a successful compaction reset retries once before provider exhaustion even with Auto off', () => {
  const finalizeStart = source.indexOf('async function finalizeCodexJob(');
  const structuralStart = source.indexOf('if (item.compactionSessionResetRetryPending)', finalizeStart);
  const providerStart = source.indexOf('// Provider failure:', finalizeStart);
  const retry = source.indexOf('await retryModelRateLimitedTurn(key, state)', structuralStart);
  const structuralEnd = source.indexOf('return;', retry) + 'return;'.length;
  const structural = source.slice(structuralStart, structuralEnd);

  assert.ok(finalizeStart >= 0);
  assert.ok(structuralStart > finalizeStart);
  assert.ok(providerStart > structuralStart);
  assert.ok(retry > structuralStart);
  assert.ok(structuralEnd > retry);
  assert.match(structural, /await retryModelRateLimitedTurn\(key, state\)/);
  assert.match(structural, /return;/);
  assert.doesNotMatch(structural, /isAutoContinueEnabled|shouldKeepUnresolvedCampaign/);
  assert.doesNotMatch(structural, /scheduleModelRateLimitRetry|giveUpCodexTurn|markRouteFailure/);
  assert.doesNotMatch(structural, /modelRetryAttempts\s*=/);

  const routes = functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute');
  assert.match(routes, /item\.compactionSessionResetRetryPending/);

  const prestart = functionSource('shouldPrestartProbeClaudeRoute', '\nasync function prepareClaudeProbeCandidates');
  assert.match(prestart, /item\.compactionSessionResetRetryPending/);

  const launch = functionSource('runCodexTurnClaimed', '\nfunction buildCodexWrapperScript');
  const rememberPending = launch.indexOf(
    'const compactionResetRetryPending = Boolean(item.compactionSessionResetRetryPending)'
  );
  const selectRoute = launch.indexOf('getCodexRoute(item, settings)', rememberPending);
  const spawn = launch.indexOf('const child = spawn(', selectRoute);
  const pid = launch.indexOf('state.pid = child.pid || null', spawn);
  const guardedConsume = launch.indexOf('if (compactionResetRetryPending && state.pid)', pid);
  const spawnedOwnershipDurable = launch.indexOf('persistJobState(key, state, { durable: true })', guardedConsume);
  const consumePending = launch.indexOf('delete item.compactionSessionResetRetryPending', spawnedOwnershipDurable);
  const markDone = launch.indexOf('item.compactionSessionResetRetryDone = true', consumePending);
  const durableConsume = launch.indexOf('persistJobState(key, state, { durable: true })', markDone);
  const restorePending = launch.indexOf('item.compactionSessionResetRetryPending = true', durableConsume);

  assert.ok(rememberPending >= 0);
  assert.ok(selectRoute > rememberPending);
  assert.ok(spawn > selectRoute);
  assert.ok(pid > spawn);
  assert.ok(guardedConsume > pid);
  assert.ok(spawnedOwnershipDurable > guardedConsume);
  assert.ok(consumePending > spawnedOwnershipDurable);
  assert.ok(markDone > consumePending);
  assert.ok(durableConsume > markDone);
  assert.ok(restorePending > durableConsume);
  assert.match(launch, /settings\.rememberContext && !forceFreshSessionPending && !item\.compactionSessionResetRetryPending/);
  assert.match(launch, /rememberedSessionId !== compactionResetRetiredSessionId/);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\nasync function retryModelRateLimitedTurn');
  assert.match(scheduler, /!item\.compactionSessionResetRetryPending/);
  assert.doesNotMatch(scheduler, /!item\.compactionSessionResetDone/);
});

test('turning auto-continue off cancels a generic recovery wait cleanly', () => {
  assert.match(source, /async function cancelAutoContinueRecoveryWait\(/);
  const callbacks = source.slice(
    source.indexOf("data === 'cmd:autocont_toggle'"),
    source.indexOf("data === 'cmd:sessions'")
  );
  assert.match(callbacks, /cancelAutoContinueRecoveryWait\(key/);
  const cancel = functionSource('cancelAutoContinueRecoveryWait', '\nfunction modelRateLimitRetryDelayMs');
  assert.match(cancel, /record\.recoveryRetry/);
  assert.match(cancel, /cancelStartingTurn\(key/);
});

test('owner new-turn takeover never inherits the parked recovery campaign', () => {
  const body = functionSource('runOwnerTurnNow', '\nasync function runClarificationNow');
  const replace = body.indexOf('replaceQueueWithOwnerTurn(key, item');
  const complete = body.indexOf("finishOwnerReplacedJob(key, state, 'owner-takeover-no-live-process')", replace);
  assert.ok(replace >= 0);
  assert.ok(complete > replace);
  assert.doesNotMatch(body, /inheritRecoveryCampaign\(/);
  assert.match(body, /ownerReplacementRequested/);
});

test('a policy blocker preserves the owner choice but queues safe autonomous work before deleting the running job', () => {
  const body = functionSource('tripPolicyCircuitBreaker', '\nasync function offerPolicyRephrasings');
  const pending = body.indexOf('createPendingPolicyRetry(');
  const blockedCampaign = body.indexOf('rememberBlockedLongTurnCampaign(key, state, {');
  const queuedAlternative = body.indexOf('enqueueManagedContinuationFront(key, item, {');
  const unpin = body.indexOf("unpinQueueItem(item, 'policy-blocked')");
  const complete = body.indexOf('completeCodexJob(key, state)');
  assert.ok(pending >= 0);
  assert.ok(blockedCampaign > pending);
  assert.ok(queuedAlternative > blockedCampaign && queuedAlternative < complete);
  assert.match(body.slice(queuedAlternative, unpin), /blockedFallback:\s*true[\s\S]*forceFreshSessionOnce:\s*true/);
  assert.ok(unpin > pending);
  assert.ok(complete > unpin);
});

test('manual Auto treats verified BLOCKED as a safe-alternative handoff, never as a terminal pause', () => {
  const finalizeStart = source.indexOf("await unpinQueueItem(item, 'completed');");
  const finalizeEnd = source.indexOf('\n    } else {', finalizeStart);
  const body = source.slice(finalizeStart, finalizeEnd);

  assert.match(body, /autoContinueBlocked[\s\S]*enqueueManagedContinuationFront\(key, item, \{ blockedFallback: true \}\)/);
  assert.match(body, /Блокер зафиксирован, Auto продолжает работу/);
  assert.doesNotMatch(body, /Длинная задача остановлена реальным блокером/);
  assert.doesNotMatch(body, /Автопродолжение осталось включённым, но поставлено на паузу/);
  assert.doesNotMatch(body, /managedHandoffStatus = 'blocked'/);
});

test('startup never resurrects BLOCKED from a resumed pointer without a pause', () => {
  assert.doesNotMatch(
    source,
    /blockedLongTurnCampaign\s*&&\s*!entry\.pauseReason[\s\S]{0,160}entry\.pauseReason\s*=\s*AUTO_CONTINUE_PAUSE_BLOCKED/
  );
});

test('startup repairs exactly the explicit safe-alternative BLOCKED handoff', () => {
  const ensure = functionSource('ensureBlockedSafeAlternativeContinuation', '\nfunction resumePausedManagedContinuation');
  const schedule = functionSource('scheduleQueuedOnStartup', '\nfunction sendHelp');

  assert.match(ensure, /entry\.pauseReason !== AUTO_CONTINUE_PAUSE_BLOCKED/);
  assert.match(ensure, /campaign\.continuationMode !== 'safe_alternatives'/);
  assert.match(ensure, /jobs\[key\][\s\S]*active\.get\(key\)/);
  assert.doesNotMatch(ensure, /if \(exactQueued\) return false/);
  assert.match(ensure, /enqueueManagedContinuationFront\(key, lastItem, \{[\s\S]*blockedFallback: true/);
  assert.match(ensure, /forceFreshSessionOnce: Boolean\(campaign\.forceFreshSessionOnce\)/);
  assert.ok(schedule.indexOf('ensureBlockedSafeAlternativeContinuation(key)') < schedule.indexOf('for (const key of Object.keys(queues))'));
});

test('policy safe continuation durably detaches the rejected session before consuming its baton and spawning', () => {
  const run = functionSource('runCodexTurnClaimed', '\nfunction buildCodexWrapperScript');
  const pending = run.indexOf('const forceFreshSessionPending = Boolean(item.forceFreshSessionOnce)');
  const detach = run.indexOf('detachBlockedContinuationSession(key)', pending);
  const consume = run.indexOf('delete item.forceFreshSessionOnce', detach);
  const persistLease = run.indexOf('saveJsonDurable(jobsFile, jobs, { backup: true })', consume);
  const noResume = run.indexOf('!forceFreshSessionPending', persistLease);
  const spawn = run.indexOf('const child = spawn(', noResume);

  assert.ok(pending >= 0 && detach > pending && consume > detach);
  assert.ok(persistLease > consume && noResume > persistLease && spawn > noResume);

  const detacher = functionSource('detachBlockedContinuationSession', '\nfunction retireClaudeSessionAfterEmptyAnswer');
  assert.match(detacher, /rememberPrevSession\(key\)/);
  assert.match(detacher, /delete sessions\[key\]/);
  assert.match(detacher, /delete sessionEngines\[key\]/);
  assert.match(detacher, /saveJsonDurable\(sessionsFile, sessions\)/);
  assert.match(detacher, /saveJsonDurable\(sessionEnginesFile, sessionEngines\)/);

  const enqueue = functionSource('enqueueManagedContinuationFront', '\nfunction ensureBlockedSafeAlternativeContinuation');
  assert.match(enqueue, /options\.blockedFallback \|\| lastItem\.managedBlockedContinuation/);
  assert.match(enqueue, /if \(forceFreshSessionOnce\) continuation\.forceFreshSessionOnce = true;/);
  assert.match(enqueue, /else delete continuation\.forceFreshSessionOnce;/);

  const inherit = functionSource('inheritBlockedLongTurnCampaign', '\nfunction inheritRecoveryCampaign');
  assert.match(inherit, /if \(campaign\.forceFreshSessionOnce\) item\.forceFreshSessionOnce = true;/);
});

test('clearqueue reconstructs the exact blocked safe-alternative while Auto remains on', () => {
  const callbackStart = source.indexOf("data === 'cmd:clearqueue'");
  const callbackEnd = source.indexOf("data === 'cmd:autocont_toggle'", callbackStart);
  const callback = source.slice(callbackStart, callbackEnd);
  const commandStart = source.indexOf("case '/clearqueue':");
  const commandEnd = source.indexOf("case '/resume':", commandStart);
  const command = source.slice(commandStart, commandEnd);

  for (const body of [callback, command]) {
    const clear = body.indexOf('queues[key] = []');
    const recover = body.indexOf('ensureBlockedSafeAlternativeContinuation(key)', clear);
    const run = body.indexOf('runNextQueued(key)', recover);
    assert.ok(clear >= 0 && recover > clear && run > recover);
  }
});

test('safe-alternative prompt keeps authority boundaries while requiring real progress', () => {
  assert.match(source, /const AUTO_CONTINUE_BLOCKED_PROMPT[\s\S]{0,1800}не выдумывай пароль, секрет, полномочие или решение владельца/);
  assert.match(source, /const AUTO_CONTINUE_BLOCKED_PROMPT[\s\S]{0,2000}другой безопасный, независимый и полезный шаг/);
  assert.match(source, /const AUTO_CONTINUE_BLOCKED_PROMPT[\s\S]{0,2200}не скрывая старый блокер/);
  assert.match(source, /const AUTO_CONTINUE_BLOCKED_PROMPT[\s\S]{0,2400}Остановить Auto может только владелец через OFF или \/stop/);
});

test('manual Auto is an unconditional perpetual owner order and reset paths re-arm it', () => {
  assert.match(source, /const AUTO_CONTINUE_PERPETUAL = true;/);
  assert.doesNotMatch(source, /const AUTO_CONTINUE_PERPETUAL = String\(env\.AUTO_CONTINUE_PERPETUAL/);
  assert.match(source, /AUTO_CONTINUE_PERPETUAL=.*is ignored; only owner OFF\/stop may end Auto/);
  assert.match(source, /const AUTO_CONTINUE_PROMPT[\s\S]{0,2200}Если текущей исполнимой задачи или сохранённого плана нет/);

  const callbackStart = source.indexOf("data === 'cmd:new'");
  const callbackEnd = source.indexOf("data === 'cmd:resume'", callbackStart);
  const callback = source.slice(callbackStart, callbackEnd);
  const commandStart = source.indexOf("case '/new':");
  const commandEnd = source.indexOf("case '/stop':", commandStart);
  const command = source.slice(commandStart, commandEnd);
  for (const body of [callback, command]) {
    const durableReset = body.lastIndexOf('saveJsonDurable(queuesFile, queues, { backup: true })');
    const rearm = body.indexOf('maybeScheduleAutoContinue(key,', durableReset);
    const cosmeticReply = Math.min(
      ...['await answer(', 'await safeSend(']
        .map((needle) => body.indexOf(needle, durableReset))
        .filter((index) => index >= 0)
    );
    assert.ok(durableReset >= 0 && rearm > durableReset);
    assert.ok(rearm < cosmeticReply, 'Auto must be armed before a cosmetic Telegram reply');
  }
});

test('Auto timer, attachment intake and recovered model retry all re-arm after exceptions', () => {
  const schedule = functionSource('maybeScheduleAutoContinue', '\nasync function runAutoContinue');
  assert.match(schedule, /scheduleAutoContinueKickRetry\(key, lastItem, err, 'timer-run'\)/);

  const intake = functionSource('flushIntake', '\nfunction buildTurnItem');
  const promptAwait = intake.indexOf('await buildPrompt(msgs)');
  const promptCatch = intake.indexOf('catch (error)', promptAwait);
  const visible = intake.indexOf('error.userText', promptCatch);
  const rearm = intake.indexOf('scheduleAutoContinueKickRetry(key,', promptCatch);
  assert.ok(promptAwait >= 0 && promptCatch > promptAwait && visible > promptCatch && rearm > promptCatch);

  const recovered = functionSource('scheduleRecoveredModelRetry', '\nasync function cancelAutoContinueRecoveryWait');
  assert.match(recovered, /rearmRecoveredModelRetryAfterFailure\(key, state, err\)/);
  const arm = recovered.indexOf('state.modelRetryTimer = setTimeout');
  const persist = recovered.indexOf('persistJobState(key, state', arm);
  assert.ok(arm >= 0 && persist > arm, 'live retry timer must be armed before fallible persistence');
  assert.match(recovered, /live timer retained/);

  const scheduler = functionSource('scheduleModelRateLimitRetry', '\n\/\/ OPUS PARALLEL REACH-THROUGH orchestrator.');
  assert.match(scheduler, /retryModelRateLimitedTurn\(key, state\)\.catch\(\(err\) =>\s*rearmRecoveredModelRetryAfterFailure\(key, state, err\)/s);
  const force = functionSource('forceRecoveryRetryNow', '\nasync function maybeNotifyModelRateLimit');
  assert.match(force, /rearmRecoveredModelRetryAfterFailure\(key, state, err\)/);
  const reach = functionSource('runOpusReachThrough', '\nasync function giveUpCodexTurn');
  assert.match(reach, /opus reach probe-round failed[\s\S]*scheduleProbeRound\(retryMs\)/);
});

test('perpetual completion is leased before its gate clears and can ignore only non-owner backlog', () => {
  const run = functionSource('runAutoContinue', '\nfunction startingLeaseMatches');
  assert.match(run, /const startsNewCycle = autoContinuePauseReason\(key\) === AUTO_CONTINUE_PAUSE_COMPLETED/);
  assert.match(run, /queuedOwnerItem/);
  assert.match(run, /item\.perpetualNewCycle = true/);
  const claim = run.indexOf('claimTurnStart(key, item)');
  const clear = run.indexOf("clearCompletedAutoContinueCampaign(key, 'perpetual-new-cycle-leased')", claim);
  const launch = run.indexOf('runClaimedCodexTurn(key, item, launchToken)', clear);
  assert.ok(claim >= 0 && clear > claim && launch > clear);
  assert.doesNotMatch(run.slice(0, claim), /clearCompletedAutoContinueCampaign/);
});

test('BLOCKED artifact loss is rebuilt as an explicit unknown blocker instead of parking Auto', () => {
  const repair = functionSource('repairBlockedCampaignArtifacts', '\nfunction rememberBlockedLongTurnCampaign');
  assert.match(repair, /RECOVERED_BLOCKER/);
  assert.match(repair, /RECOVERY_SAFE_WORK/);
  assert.match(repair, /buildInitialLongTurnState\(\)/);
  assert.match(repair, /savePrivateJsonAtomic/);
  assert.match(repair, /fs\.writeFileSync/);
  assert.match(repair, /parseLongTurnPlan\(planText\)/);
  assert.match(repair, /parsedPlan\.statusCount !== 1/);
  assert.match(repair, /parsedPlan\.checkboxCount < 1/);
  assert.match(repair, /requirementLedgerFingerprint\(ledger\)/);
  assert.match(repair, /requirementStateVersion !== 1/);
  assert.match(repair, /resolved\.startsWith\(`\$\{topicRunDir\}\$\{path\.sep\}`\)/);
  assert.match(repair, /const ledgerRequirements = !stateInvalid && previousState/);

  const ensure = functionSource('ensureBlockedSafeAlternativeContinuation', '\nfunction resumePausedManagedContinuation');
  assert.match(ensure, /repairBlockedCampaignArtifacts\(key, campaign\)/);
  assert.doesNotMatch(ensure, /reason=missing-artifact[\s\S]{0,120}return false/);
});

test('a recovered BLOCKED plan initializes a valid ledger and can physically reach BLOCKED', () => {
  const inProgress = [
    PLAN_SENTINEL,
    'LONG_TURN_STATUS: IN_PROGRESS',
    'LONG_TURN_VERIFICATION: PENDING',
    'LONG_TURN_VERIFICATION_REASON:',
    'LONG_TURN_BLOCKER: Утраченное действие требует уточнения владельца.',
    '- [ ] [TASK:RECOVERED_BLOCKER] Не выполнять неизвестное действие.',
    '- [ ] [TASK:RECOVERY_SAFE_WORK] Выполнить независимый безопасный шаг.'
  ].join('\n');
  const first = evaluateLongTurnDirect({
    assistantText: 'Выполняю безопасную альтернативу.',
    planText: inProgress,
    previousState: buildInitialLongTurnState(),
    requireLedgerBootstrapBlock: true,
    strictRequirementState: true,
    turnId: 'recovered-blocker-1'
  });
  assert.equal(first.outcome, '');
  assert.equal(first.nextState.requirementLedgerCorrupt, false);

  const blocked = inProgress
    .replace('LONG_TURN_STATUS: IN_PROGRESS', 'LONG_TURN_STATUS: BLOCKED')
    .replace('- [ ] [TASK:RECOVERY_SAFE_WORK]', '- [x] [TASK:RECOVERY_SAFE_WORK]');
  const second = evaluateLongTurnDirect({
    assistantText: `Безопасная работа сделана; исходный блокер сохранён.\n${BLOCKED_MARKER}`,
    planText: blocked,
    previousState: first.nextState,
    requireLedgerBootstrapBlock: true,
    strictRequirementState: true,
    turnId: 'recovered-blocker-2'
  });
  assert.equal(second.nextState.requirementLedgerCorrupt, false);
  assert.equal(second.outcome, 'blocked');
});

test('Auto queue dispatch failures retain a retry path instead of becoming terminal logs', () => {
  const rollback = functionSource('rollbackStartingTurnLaunch', '\nasync function runClaimedCodexTurn');
  assert.match(rollback, /turn launch retry failed[\s\S]*scheduleAutoContinueKickRetry\(key, item, retryError, 'turn-launch-queue'\)/);
  const giveUp = functionSource('giveUpCodexTurn', '\nfunction scheduleRecoveredModelRetry');
  assert.match(giveUp, /give up runNext failed[\s\S]*scheduleAutoContinueKickRetry\(key, item, err, 'give-up-queue'\)/);
  const startup = functionSource('scheduleQueuedOnStartup', '\nfunction sendHelp');
  assert.match(startup, /startup queue failed[\s\S]*scheduleAutoContinueKickRetry\(key, q\[0\], err, 'startup-queue'\)/);
  const finalize = functionSource('scheduleFinalizeRetry', '\nasync function scheduleModelRateLimitRetry');
  assert.match(finalize, /finalize retry failed[\s\S]*scheduleFinalizeRetry\(key, state\)/);
});

test('Claude probe API errors override a later success wrapper', () => {
  const helperSource = functionSource('claudeProbeOutcomeSucceeded', '\nasync function probeClaudeRoute');
  const helper = new Function(`${helperSource}\nreturn claudeProbeOutcomeSucceeded;`)();
  assert.equal(helper(true, ''), true);
  assert.equal(helper(true, 'API Error: 403 tier insufficient'), false);
  assert.equal(helper(true, 'API Error: 503 overloaded'), false);
  assert.equal(helper(false, ''), false);
  const probeSource = functionSource('probeClaudeRouteUnchecked', '\nfunction classifyClaudeProbeError');
  assert.match(probeSource, /claudeProbeOutcomeSucceeded\(success, eventError\)/);
  assert.match(probeSource, /const raw = eventError \|\| stderr \|\| stdout/);
});

test('endpoint capability store is reloaded before ranking and mutation', () => {
  const reloadSource = functionSource('refreshFreeModelEndpointStoreFromDisk', '\nfunction saveFreeModelEndpointStore');
  assert.match(reloadSource, /fs\.statSync\(freeModelEndpointStoreFile\)\.mtimeMs/);
  assert.match(reloadSource, /loadJsonWithBackup\([\s\S]*freeModelEndpointStoreFile/);
  const outcome = functionSource('noteFreeModelEndpointOutcome', '\nfunction tagFreeModelEndpointRoute');
  assert.match(outcome, /refreshFreeModelEndpointStoreFromDisk\(\)/);
  const variants = functionSource('buildFreeModelEndpointVariants', '\nfunction classifyFreeModelEndpointError');
  assert.match(variants, /refreshFreeModelEndpointStoreFromDisk\(\)/);
  const save = functionSource('saveFreeModelEndpointStore', '\nfunction freeModelEndpointHealthKey');
  assert.match(save, /saveJsonDurable\(freeModelEndpointStoreFile/);
  assert.match(save, /freeModelEndpointStoreMtimeMs = fs\.statSync/);
});

test('Claude payload breaker uses ready reserves but never creates a total outage', () => {
  const centralBuilder = functionSource('buildCodexRoutesForPreference', '\nfunction buildDirectOmniRoute');
  assert.match(centralBuilder, /const taskReserveForced = Boolean\(orderOpts && orderOpts\.forceProviderReserve\)/);
  assert.match(centralBuilder, /const providerPauseRequested = !isGatewayOnlyModel\(directClaude\)[\s\S]*?claudeProviderPaused\(\) \|\| taskReserveForced/);
  assert.match(centralBuilder, /const pauseRoutes = providerPauseRequested[\s\S]*?buildClaudeProviderPauseFallbackRoutes\(settings, directClaude\)/);
  assert.match(centralBuilder, /const providerPauseApplied = providerPauseRequested[\s\S]*?pauseRoutes\.some\(\(route\) => route && !isRouteCoolingDown\(route\)\)/);
  assert.match(centralBuilder, /providerPauseApplied[\s\S]*?pauseRoutes[\s\S]*?: buildFreeModelClaudeChain\(directClaude, orderOpts\)/);
  assert.match(centralBuilder, /providerPauseFallback: true/);
  assert.match(centralBuilder, /providerPauseBypassedNoReserve: true/);

  const reachBuilder = functionSource('buildClaudeReachProbeRoutes', '\nasync function buildGptReachProbeRoutes');
  assert.match(reachBuilder, /const taskProviderReserve = taskSilentPayloadReserveActive\(item\)/);
  assert.match(reachBuilder, /const automaticProviderPauseRequested = Boolean\([\s\S]*?claudeProviderPaused\(\) \|\| taskProviderReserve/);
  assert.match(reachBuilder, /const automaticProviderPauseApplied = automaticProviderPauseRequested[\s\S]*?pauseRoutes\.some\(\(route\) => route && !isRouteCoolingDown\(route\)\)/);
  assert.match(reachBuilder, /automaticProviderPauseApplied[\s\S]*?pauseRoutes[\s\S]*?: buildFreeModelClaudeChain\(automaticModel, orderOpts\)/);
  assert.match(reachBuilder, /claude reach provider-pause/);
  assert.match(reachBuilder, /applied=\$\{automaticProviderPauseApplied \? 1 : 0\}/);
  assert.match(reachBuilder, /reserveRoutes=\$\{pauseRoutes\.length\} chainRoutes=\$\{chain\.length\}/);
});

test('one logical task forces same-model reserves after two distinct silent payload routes', () => {
  assert.match(
    source,
    /CLAUDE_TASK_SILENT_RESERVE_THRESHOLD[\s\S]*?env\.CLAUDE_TASK_SILENT_RESERVE_THRESHOLD[\s\S]*?\b2\b/
  );
  assert.match(source, /CLAUDE_TASK_SILENT_RESERVE_PAUSE_MS[\s\S]*?30 \* 60 \* 1000/);

  const helperSource = functionSource(
    'taskSilentPayloadReserveActive',
    '\nfunction recordClaudeProviderSilentPayloadFailure'
  );
  let now = 1_000_000;
  const helpers = new Function(
    'Date',
    'CLAUDE_TASK_SILENT_RESERVE_WINDOW_MS',
    'CLAUDE_TASK_SILENT_RESERVE_THRESHOLD',
    'CLAUDE_TASK_SILENT_RESERVE_PAUSE_MS',
    'oneLine',
    `${helperSource}\nreturn { taskSilentPayloadReserveActive, recordTaskSilentPayloadFailure };`
  )(
    { now: () => now },
    20 * 60 * 1000,
    2,
    30 * 60 * 1000,
    (value, max = 240) => String(value || '').slice(0, max)
  );

  const item = {};
  const first = helpers.recordTaskSilentPayloadFailure(item, { routeKey: 'route-a', reason: 'silent-a' });
  assert.equal(first.tripped, false);
  assert.equal(first.uniqueRoutes, 1);
  assert.equal(helpers.taskSilentPayloadReserveActive(item), false);

  now += 60_000;
  const repeated = helpers.recordTaskSilentPayloadFailure(item, { routeKey: 'route-a', reason: 'silent-a-again' });
  assert.equal(repeated.tripped, false);
  assert.equal(repeated.uniqueRoutes, 1);

  now += 60_000;
  const second = helpers.recordTaskSilentPayloadFailure(item, { routeKey: 'route-b', reason: 'silent-b' });
  assert.equal(second.tripped, true);
  assert.equal(second.uniqueRoutes, 2);
  assert.equal(helpers.taskSilentPayloadReserveActive(item), true);
  assert.equal(item.silentPayloadReserveReason, 'silent-b');
  assert.equal(item.silentPayloadRuntimeFailures.length, 3);

  const orderOpts = functionSource('claudeOrderOpts', '\nfunction getCodexRoute');
  assert.match(orderOpts, /forceProviderReserve: taskSilentPayloadReserveActive\(item\)/);

  const getRoute = functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute');
  assert.match(getRoute, /automaticDirectRecoveryBlocked = routes\.some\(\(route\) => route && route\.providerPauseFallback\)/);

  const prestart = functionSource('pickReadyClaudeRouteBeforeLaunch', '\nconst activeClaudeProbeProcessGroups');
  assert.match(prestart, /automaticRecoveryModel[\s\S]*?taskSilentPayloadReserveActive\(item\) \|\| claudeProviderPaused\(\)/);

  const resetFields = source.slice(
    source.indexOf('const OWNER_REPLACEMENT_RESET_FIELDS = ['),
    source.indexOf('function prepareOwnerReplacementItem')
  );
  for (const field of [
    'silentPayloadRuntimeFailures',
    'silentPayloadRuntimeFailureCount',
    'silentPayloadRuntimeUniqueRoutes',
    'silentPayloadLastFailureAt',
    'silentPayloadReserveUntil',
    'silentPayloadReserveReason'
  ]) assert.match(resetFields, new RegExp(`'${field}'`));
});

test('common FreeModel origin outage admits same-model reserve families before key-by-key exhaustion', () => {
  assert.match(
    source,
    /OPUS_REACH_ORIGIN_OUTAGE_RESERVE_AFTER_ROUNDS[\s\S]*?env\.OPUS_REACH_ORIGIN_OUTAGE_RESERVE_AFTER_ROUNDS[\s\S]*?\b2\b/
  );
  const reachBuilder = functionSource('buildClaudeReachProbeRoutes', '\nasync function buildGptReachProbeRoutes');
  assert.match(reachBuilder, /const originOutageEscalated = OPUS_REACH_EXHAUSTIVE/);
  assert.match(reachBuilder, /opusReachOriginOutageRounds[\s\S]*?OPUS_REACH_ORIGIN_OUTAGE_RESERVE_AFTER_ROUNDS/);
  assert.match(reachBuilder, /freeModelPending > 0 && !originOutageEscalated/);
  assert.match(reachBuilder, /_reachOriginOutageEscalated = originOutageEscalated/);
  assert.match(reachBuilder, /_reachReserveCandidates = reserves\.length/);

  const reach = functionSource('runOpusReachThrough', '\nasync function retryModelRateLimitedTurn');
  assert.match(reach, /reserveEscalated=\$\{probeRoutes\._reachOriginOutageEscalated \? 1 : 0\}/);
  assert.match(reach, /reserveCandidates=\$\{Number\(probeRoutes\._reachReserveCandidates \|\| 0\)\}/);
});

test('semantic progress dedup suppresses repeated broad reviews but keeps concrete findings', () => {
  const semanticSource = functionSource('agentProgressSemanticClass', '\nfunction enqueueAgentMessage');
  const helpers = new Function(
    'oneLine',
    'stripLongTurnControlMarkers',
    `${semanticSource}\nreturn { agentProgressSemanticClass, wasSemanticAgentProgressAlreadySent };`
  )(
    (value, maxChars = 10_000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxChars),
    (value) => String(value || '')
  );

  assert.equal(
    helpers.agentProgressSemanticClass('Проверяю текущее состояние проекта и что уже было сделано.'),
    'state_review'
  );
  assert.equal(
    helpers.agentProgressSemanticClass('Продолжаю: смотрю механику приёма и отдачи файлов.'),
    'file_flow_review'
  );
  assert.equal(
    helpers.agentProgressSemanticClass("I'll read the working plan file first to see exactly which checklist item is next."),
    'plan_resume_review'
  );
  assert.equal(
    helpers.agentProgressSemanticClass('Продолжаю кампанию 2. В дереве есть незакоммиченные правки стенда T102–T103 — читаю их целиком.'),
    'plan_resume_review'
  );
  assert.equal(
    helpers.agentProgressSemanticClass('Нашёл причину в deliverAgentFiles(): подпись теряется при повторной отправке.'),
    ''
  );

  const state = {
    sentAgentMessages: ['Начинаю с проверки текущего состояния проекта.'],
    lastQueuedAgentMessage: '',
    pendingSkippedAgentMessage: ''
  };
  assert.equal(
    helpers.wasSemanticAgentProgressAlreadySent(state, 'Проверяю, что уже сделано в рабочей копии.'),
    true
  );
  assert.equal(
    helpers.wasSemanticAgentProgressAlreadySent(state, 'Нашёл отсутствующую команду /files.'),
    false
  );
  const planState = {
    sentAgentMessages: ["I'll read the working plan file first to see exactly which checklist item is next."],
    lastQueuedAgentMessage: '',
    pendingSkippedAgentMessage: ''
  };
  assert.equal(
    helpers.wasSemanticAgentProgressAlreadySent(
      planState,
      'Продолжаю кампанию 2: проверяю рабочий план и следующий незакрытый пункт T102/T103.'
    ),
    true
  );

  const enqueueSource = functionSource('enqueueAgentMessage', '\nasync function waitAgentMessageQueue');
  assert.match(enqueueSource, /wasSemanticAgentProgressAlreadySent\(state, clean\)/);
  assert.match(enqueueSource, /state\.skippedAgentMessages = \(state\.skippedAgentMessages \|\| 0\) \+ 1/);
});

test('stale model auto-retry can never replace a newer owner turn', () => {
  const helperStart = source.indexOf('function ownerTurnTimestampMs(');
  const helperEnd = source.indexOf('\nfunction discardPendingModelSwitch', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  const active = new Map();
  const jobs = {};
  const queues = {};
  const pendingModelSwitches = new Map();
  const pendingPolicyRetries = new Map();
  const helpers = new Function(
    'isSameTurnItem',
    'active',
    'jobs',
    'queues',
    'pendingModelSwitches',
    'pendingPolicyRetries',
    `${helperSource}\nreturn { ownerTurnIsNewer, pendingModelRetrySuperseder };`
  )(
    (a, b) => Boolean(a && b && a.turnId && a.turnId === b.turnId),
    active,
    jobs,
    queues,
    pendingModelSwitches,
    pendingPolicyRetries
  );

  const key = '-1001234567890:103061';
  const oldItem = {
    turnId: `${key}:103239:old`, chatId: -1001234567890, threadId: 103061,
    messageId: 103239, createdAt: '2026-07-27T11:10:38.386Z', ownerReplacementGeneration: 0
  };
  const newItem = {
    turnId: `${key}:103768:new`, chatId: -1001234567890, threadId: 103061,
    messageId: 103768, createdAt: '2026-07-27T16:31:16.700Z', ownerReplacementGeneration: 1
  };
  const oldPending = { key, item: oldItem, autoRetryEnabled: true };
  pendingModelSwitches.set('old-offer', oldPending);
  pendingModelSwitches.set('new-offer', { key, item: newItem });

  assert.equal(helpers.ownerTurnIsNewer(newItem, oldItem), true);
  assert.equal(helpers.ownerTurnIsNewer(oldItem, newItem), false);
  assert.equal(helpers.ownerTurnIsNewer({ ...oldItem }, oldItem), false);
  const superseder = helpers.pendingModelRetrySuperseder('old-offer', oldPending);
  assert.equal(superseder.source, 'model-switch:new-offer');
  assert.equal(superseder.item.turnId, newItem.turnId);

  pendingModelSwitches.delete('new-offer');
  active.set(key, { item: newItem });
  assert.equal(helpers.pendingModelRetrySuperseder('old-offer', oldPending).source, 'active');

  const run = functionSource('runPendingModelAutoRetry', '\nasync function updateModelSwitchOfferKeyboard');
  const staleCheck = run.indexOf('pendingModelRetrySuperseder(id, pending)');
  const busyCheck = run.indexOf('if (topicIsBusy(pending.key))');
  assert.ok(staleCheck >= 0 && busyCheck > staleCheck, 'stale ownership must be checked before busy requeue');
  assert.match(run, /discardPendingModelSwitch\(id, pending, `newer-owner-turn:\$\{superseder\.source\}`\)/);

  const create = functionSource('createPendingModelSwitch', '\nfunction modelSwitchOfferKeyboard');
  assert.match(create, /prunePendingModelSwitchesForTurn\(key, item\)/);
  assert.match(create, /if \(pruned\.newer\)[\s\S]*?return ''/);

  const callback = functionSource('handleModelSwitchCallback', '\nfunction renderApiKeysMenu');
  assert.match(callback, /pendingModelRetrySuperseder\(id, pending\)/);
  assert.match(callback, /Эта задача уже заменена более новым сообщением в топике/);

  const giveUp = functionSource('giveUpCodexTurn', '\nfunction scheduleRecoveredModelRetry');
  assert.match(giveUp, /offerId = createPendingModelSwitch[\s\S]*?if \(offerId\)[\s\S]*?modelSwitchOfferKeyboard/);
});

test('critical campaign state is fsync-backed and auto-continue can recover from its backup', (t) => {
  assert.match(durableSource, /function saveJsonDurable\(/);
  assert.match(durableSource, /fs\.fsyncSync\(/);
  assert.match(source, /const jobs = loadJsonWithBackup\(jobsFile, \{\}\)/);
  assert.match(source, /const autoContinue = loadJsonWithBackup\(autoContinueFile, \{\}\)/);
  assert.match(source, /function saveAutoContinue\(snapshot = autoContinue\)/);
  assert.match(source, /saveJsonDurable\(autoContinueFile, snapshot, \{ backup: true \}\)/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-campaign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const expected = { topic: '4002', enabled: true, attempt: 7 };
  saveJsonDurable(file, expected, { backup: true });
  fs.writeFileSync(file, '{broken-json');
  const diagnostics = [];
  const recovered = loadJsonWithBackup(file, {}, { log: (line) => diagnostics.push(line) });

  assert.deepEqual(recovered, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(diagnostics.length, 1);
});

test('failed FreeModel prestart jumps to an external same-model reserve, never another unverified direct key', () => {
  const prestart = functionSource('pickReadyClaudeRouteBeforeLaunch', '\nconst activeClaudeProbeProcessGroups');
  const noOk = prestart.slice(prestart.indexOf('triggerClaudeFailureSweep(`prestart_no_ok:'));
  assert.match(noOk, /buildClaudeProviderPauseFallbackRoutes\(settings, automaticModel\)/);
  assert.match(noOk, /providerReserveRoutes\.find/);
  assert.match(noOk, /сразу пробую резерв той же модели/);
  assert.doesNotMatch(noOk, /const chainReserve = allRoutes\.find/);
  assert.ok(
    noOk.indexOf('providerReserveRoutes') < noOk.indexOf('резервов нет, оставляю'),
    'provider reserve must be selected before falling back to the failed FreeModel route'
  );
});

test('Fable and Mythos cannot collapse onto the same saved route identity', () => {
  assert.match(source, /FMCLAUDE_MYTHOS_DISTINCT_MODEL/);
  assert.match(source, /FMCLAUDE_MYTHOS_ENABLED = FMCLAUDE_GATEWAY_ENABLED && FMCLAUDE_MYTHOS_DISTINCT_MODEL/);
  const providerCallback = functionSource('setAiProviderFromCallback', '\nfunction setAiModelFromCallback');
  assert.match(providerCallback, /AI_PROVIDER_FREEMODEL_MYTHOS[\s\S]*?ROUTE_VMPROTECT_PREFIX/);
  const modelCallback = functionSource('setAiModelFromCallback', '\nfunction aiModelCallbackValue');
  assert.match(modelCallback, /AI_PROVIDER_FREEMODEL_MYTHOS[\s\S]*?ROUTE_VMPROTECT_PREFIX/);
});

test('ChatGPT login limits are described as account limits, not API-key limits', () => {
  const fate = functionSource('keyFateLabel', '\nfunction describeRouteFailure');
  assert.match(fate, /chatGptAccount/);
  assert.match(fate, /credentialSubject = chatGptAccount \? 'Аккаунт ChatGPT' : 'Ключ'/);
  assert.match(fate, /\$\{credentialSubject\} → ЛИМИТ/);
});

test('hard provider holds are never bypassed by emergency recovery', () => {
  const start = source.indexOf('function routeHasHardActiveHold(');
  const end = source.indexOf('\nfunction getCodexRoute(', start);
  assert.ok(start >= 0 && end > start);
  const helperSource = source.slice(start, end);
  const now = Date.now();
  const routeHealth = {
    compat1: { kind: 'route_incompatible', coolUntil: now + 8 * 60 * 60 * 1000 }
  };
  const activeEntries = new Map();
  const helpers = new Function(
    'Date',
    'isRouteCompatibilityCoolingDown',
    'routeActiveHealthEntries',
    'isClaudeAccessRestrictionError',
    'isRouteCoolingDown',
    'claudeProviderPauseRemainingMs',
    'agentRouterCompatibilityHealthKey',
    'routeHealth',
    'AUTO_CONTINUE_FAILURE_RETRY_MS',
    'MODEL_AUTO_RETRY_INTERVAL_MS',
    `${helperSource}\nreturn { routeHasHardActiveHold, routeEmergencyProbeAllowed, routeCoolingRetryDelayMs };`
  )(
    Date,
    (route) => route.id === 'agentrouter',
    (route) => activeEntries.get(route.id) || [],
    (reason) => String(reason || '').includes('403'),
    (route) => Boolean(route.cooling),
    () => 0,
    (route) => route.id === 'agentrouter' ? 'compat1' : '',
    routeHealth,
    30_000,
    300_000
  );

  const agentRouter = { id: 'agentrouter', cooling: true };
  assert.equal(helpers.routeHasHardActiveHold(agentRouter, now), true);
  assert.equal(helpers.routeEmergencyProbeAllowed(agentRouter), false);

  for (const kind of ['invalid', 'dead', 'rate_limit']) {
    const route = { id: kind, cooling: true };
    activeEntries.set(kind, [{ entry: { kind, coolUntil: now + 120_000 } }]);
    assert.equal(helpers.routeHasHardActiveHold(route, now), true, kind);
    assert.equal(helpers.routeEmergencyProbeAllowed(route), false, kind);
  }

  const access = { id: 'access', cooling: true };
  activeEntries.set('access', [{ entry: { kind: 'error', reason: 'API Error: 403 forbidden', coolUntil: now + 120_000 } }]);
  assert.equal(helpers.routeHasHardActiveHold(access, now), true);
  assert.equal(helpers.routeEmergencyProbeAllowed(access), false);

  const soft = { id: 'soft', cooling: true };
  activeEntries.set('soft', [{ entry: { kind: 'error', reason: 'HTTP 503 server_error', coolUntil: now + 45_000 } }]);
  assert.equal(helpers.routeHasHardActiveHold(soft, now), false);
  assert.equal(helpers.routeEmergencyProbeAllowed(soft), true);
  assert.equal(helpers.routeCoolingRetryDelayMs([soft], now), 60_000, 'short waits clamp to one minute');
  assert.equal(helpers.routeCoolingRetryDelayMs([agentRouter], now), 300_000, 'long hard holds clamp to retry cadence');
});

test('route-chain recovery waits when every route has a hard hold instead of forcing route zero', () => {
  const routeSelector = functionSource('getCodexRoute', '\nfunction nextCodexFallbackRoute');
  assert.match(routeSelector, /routes\.findIndex\(routeEmergencyProbeAllowed\)/);
  assert.match(routeSelector, /buildUnavailableSelectedRoute\(preference, engine, model, 'выбранная цепочка'\)/);
  assert.match(routeSelector, /retryAfterMs/);
  assert.match(routeSelector, /без принудительного запуска заведомо закрытого маршрута/);
  assert.doesNotMatch(routeSelector, /firstHealthy\s*>=\s*0\s*\?\s*firstHealthy\s*:\s*0/);
});

test('readiness wait preserves model auto-retry and uses the calculated provider delay', () => {
  const launch = source.slice(
    source.indexOf('if (readinessError) {'),
    source.indexOf('\n  if (resumePreflight.reset)', source.indexOf('if (readinessError) {'))
  );
  assert.match(launch, /route\.retryAfterMs/);
  assert.match(launch, /handleFailedModelAutoRetry\(key, state, item, readinessError/);
  assert.match(launch, /kind: 'provider_wait'/);
  assert.ok(
    launch.indexOf('handleFailedModelAutoRetry') < launch.indexOf('scheduleAutoContinueFailureRetry'),
    'offer-owned retry must be handled before generic Auto recovery'
  );

  const failure = functionSource('handleFailedModelAutoRetry', '\n// --- Cross-model switch offer');
  assert.match(failure, /details\.waitMs \|\| pending\.autoRetryIntervalMs/);
  assert.match(failure, /schedulePendingModelAutoRetry\(id, retryDelayMs\)/);
});

test('Claude init-only latency is bounded without shortening thinking, compaction, or productive turns', () => {
  assert.match(source, /const CLAUDE_INIT_ONLY_STALL_TIMEOUT_MS = Math\.max\(15 \* 1000,[\s\S]*?60 \* 1000/);
  const poll = functionSource('pollCodexJob', '\nfunction observeCodexStderr');
  const start = poll.indexOf('const initOnlyStart = Boolean(firstAt)');
  const end = poll.indexOf('// Native compaction is a separate phase', start);
  assert.ok(start >= 0 && end > start);
  const initBlock = poll.slice(start, end);
  assert.match(initBlock, /!compactingActive/);
  assert.match(initBlock, /!state\.routeProgressQualified/);
  assert.match(initBlock, /!thinkingAt/);
  assert.match(initBlock, /streamEvents <= 0 \|\| state\.lastEvent === 'claude\.system'/);
  assert.match(initBlock, /Math\.min\(routeStallTimeoutMs, CLAUDE_INIT_ONLY_STALL_TIMEOUT_MS\)/);
  // The init-only cap must not shorten a thinking turn: the ordinary window is still
  // resolved through claudeStallTimeoutMs, which widens it to thinkingWindowMs while a
  // recent thinking beat is present.
  assert.match(
    initBlock,
    /claudeStallTimeoutMs\(\{[\s\S]*?compactingActive: false,[\s\S]*?routeStallTimeoutMs: ordinaryTimeout,[\s\S]*?thinkingWindowMs,[\s\S]*?recentlyThinking/
  );
  assert.equal(
    claudeStallTimeoutMs({
      compactingActive: false,
      routeStallTimeoutMs: 60 * 1000,
      thinkingWindowMs: 300 * 1000,
      recentlyThinking: true
    }),
    300 * 1000,
    'a recent thinking beat must still widen the ordinary window'
  );

  const compaction = poll.slice(end, poll.indexOf('if (effectiveLastAt', end));
  assert.match(compaction, /compactingActive[\s\S]*?compactionStallTimeoutMs: CLAUDE_COMPACTION_STALL_TIMEOUT_MS/);
  assert.doesNotMatch(compaction, /Math\.min\([^)]*CLAUDE_COMPACTION_STALL_TIMEOUT_MS\)/);
  assert.equal(
    claudeStallTimeoutMs({
      compactingActive: true,
      compactionStallTimeoutMs: 420 * 1000,
      routeStallTimeoutMs: 120 * 1000,
      thinkingWindowMs: 300 * 1000,
      recentlyThinking: true
    }),
    420 * 1000,
    'compaction must be governed by its own budget, uncapped by the reasoning window'
  );

  assert.match(source, /const AGENT_STALL_TIMEOUT_MS = Number\(env\.AGENT_STALL_TIMEOUT_MS \|\| 90 \* 1000\)/);
  assert.match(source, /const AGENT_THINKING_STALL_TIMEOUT_MS = Number\(env\.AGENT_THINKING_STALL_TIMEOUT_MS \|\| 300 \* 1000\)/);
});

test('payload-qualified peer wakes only idle pending auto-retries of the same model', () => {
  const start = source.indexOf('function pendingModelAutoRetrySourceModel(');
  const end = source.indexOf('\nfunction wakePendingModelAutoRetriesFromActivePeers(', start);
  assert.ok(start >= 0 && end > start);
  const helperSource = source.slice(start, end);
  const pendingModelSwitches = new Map([
    ['opus-idle', { key: 'opus-idle', sourceModel: 'claude-opus-5', autoRetryEnabled: true, autoRetryInFlight: false, autoRetryNextAt: Date.now() + 120_000 }],
    ['fable-idle', { key: 'fable-idle', sourceModel: 'claude-fable-5', autoRetryEnabled: true, autoRetryInFlight: false, autoRetryNextAt: Date.now() + 120_000 }],
    ['opus-flight', { key: 'opus-flight', sourceModel: 'claude-opus-5', autoRetryEnabled: true, autoRetryInFlight: true, autoRetryNextAt: 0 }],
    ['opus-busy', { key: 'opus-busy', sourceModel: 'claude-opus-5', autoRetryEnabled: true, autoRetryInFlight: false, autoRetryNextAt: Date.now() + 120_000 }],
    ['peer', { key: 'peer', sourceModel: 'claude-opus-5', autoRetryEnabled: true, autoRetryInFlight: false, autoRetryNextAt: Date.now() + 120_000 }]
  ]);
  const scheduled = [];
  const wake = new Function(
    'pendingModelSwitches',
    'topicIsBusy',
    'getEffectiveSettings',
    'modelSwitchSelectionForSettings',
    'schedulePendingModelAutoRetry',
    'console',
    `${helperSource}\nreturn wakePendingModelAutoRetriesForRoute;`
  )(
    pendingModelSwitches,
    (key) => key === 'opus-busy',
    () => ({ routePreference: 'claude:claude-opus-5' }),
    () => ({ model: 'claude-opus-5' }),
    (id, delayMs) => {
      scheduled.push({ id, delayMs });
      const pending = pendingModelSwitches.get(id);
      pending.autoRetryNextAt = Date.now() + delayMs;
      return true;
    },
    { log() {} }
  );

  assert.equal(wake({ model: 'claude-opus-5' }, 'peer'), 1);
  assert.deepEqual(scheduled, [{ id: 'opus-idle', delayMs: 1000 }]);
  assert.match(pendingModelSwitches.get('opus-idle').autoRetryWakeReason, /payload-qualified peer/);
  assert.equal(wake({ model: 'claude-opus-5' }, 'peer'), 0, 'already-short wake timer must not churn');
});

test('startup and unavailable release wake pending retries from already productive peers', () => {
  const startup = source.slice(
    source.indexOf('try {\n  recoverActiveJobs();'),
    source.indexOf('\n} catch (error) {', source.indexOf('try {\n  recoverActiveJobs();'))
  );
  const recoverAt = startup.indexOf('recoverActiveJobs()');
  const wakeAt = startup.indexOf('wakePendingModelAutoRetriesFromActivePeers()');
  const queueAt = startup.indexOf('scheduleQueuedOnStartup()');
  const pollingAt = startup.indexOf('bot.startPolling()');
  assert.ok(recoverAt >= 0 && wakeAt > recoverAt && queueAt > wakeAt && pollingAt > queueAt);

  const release = source.slice(
    source.indexOf('async function finishUnavailableStartingRoute('),
    source.indexOf('\nasync function runCodexTurn(', source.indexOf('async function finishUnavailableStartingRoute('))
  );
  const deleteAt = release.indexOf('delete jobs[key]');
  const peerWakeAt = release.indexOf('wakePendingModelAutoRetriesFromActivePeers()');
  assert.ok(deleteAt >= 0 && peerWakeAt > deleteAt);
});

test('startup productive peers wake active provider waits and pending model retries together', () => {
  const start = source.indexOf('function wakePendingModelAutoRetriesFromActivePeers(');
  const end = source.indexOf('\nfunction wakeClaudeProviderOutageWaits(', start);
  assert.ok(start >= 0 && end > start);
  const helper = source.slice(start, end);
  assert.match(helper, /state\.pid/);
  assert.match(helper, /state\.routeProgressQualified/);
  assert.match(helper, /wakeClaudeProviderOutageWaits\(route, key\)/);
  assert.doesNotMatch(helper, /wakePendingModelAutoRetriesForRoute\(route, key/);
  assert.match(helper, /claude startup peer wake count/);

  const combined = source.slice(
    source.indexOf('function wakeClaudeProviderOutageWaits('),
    source.indexOf('\nfunction noteClaudeRouteProductiveProgress', source.indexOf('function wakeClaudeProviderOutageWaits('))
  );
  assert.match(combined, /state\.lastEvent !== 'model\.provider_outage_wait'/);
  assert.match(combined, /scheduleRecoveredModelRetry\(key, state\)/);
  assert.match(combined, /wakePendingModelAutoRetriesForRoute\(route, sourceKey, wakeIndex\)/);
});
