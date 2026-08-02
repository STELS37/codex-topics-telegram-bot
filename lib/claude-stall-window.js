'use strict';

// Stall-window arithmetic for a running Claude turn.
//
// Two phases must not share one rule:
//  * ORDINARY streaming — the route's stall timeout, widened to the reasoning window while a
//    recent thinking heartbeat proves the model is still working.
//  * NATIVE COMPACTION (`status: compacting`) — the client emits no events at all until the
//    compacted context comes back, so the ordinary reasoning window is not a meaningful bound.
//    This phase is governed ONLY by the dedicated compaction budget, measured from the
//    compaction event itself. Before this split the effective budget was min(ordinary,
//    compaction), which silently capped the compaction budget at the 300s reasoning window and
//    made a larger compaction budget impossible to configure.

function positiveMs(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function ordinaryStallTimeoutMs({ routeStallTimeoutMs, thinkingWindowMs, recentlyThinking }) {
  const route = positiveMs(routeStallTimeoutMs, 0);
  if (!recentlyThinking) return route;
  return Math.max(route, positiveMs(thinkingWindowMs, 0));
}

// Returns the number of milliseconds of silence tolerated before the watchdog declares a stall.
function claudeStallTimeoutMs({
  compactingActive,
  compactionStallTimeoutMs,
  routeStallTimeoutMs,
  thinkingWindowMs,
  recentlyThinking
}) {
  const ordinary = ordinaryStallTimeoutMs({ routeStallTimeoutMs, thinkingWindowMs, recentlyThinking });
  if (!compactingActive) return ordinary;
  return positiveMs(compactionStallTimeoutMs, ordinary);
}

module.exports = {
  claudeStallTimeoutMs,
  ordinaryStallTimeoutMs
};
