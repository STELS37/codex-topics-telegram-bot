'use strict';

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function activityRecord(activity, key) {
  const value = activity && activity[key];
  if (value && typeof value === 'object') {
    return {
      atMs: positiveNumber(value.atMs),
      messageId: Math.floor(positiveNumber(value.messageId))
    };
  }
  return { atMs: positiveNumber(value), messageId: 0 };
}

function topicActivityMs(activity, key) {
  return activityRecord(activity, key).atMs;
}

function topicActivityMessageId(activity, key) {
  return activityRecord(activity, key).messageId;
}

function observationIsNewer(current, next) {
  if (next.atMs !== current.atMs) return next.atMs > current.atMs;
  return next.messageId > current.messageId;
}

function observeTopicActivity(activity, key, observation = {}) {
  if (!activity || typeof activity !== 'object' || !key) return false;
  const next = {
    atMs: positiveNumber(observation.atMs),
    messageId: Math.floor(positiveNumber(observation.messageId))
  };
  if (!next.atMs || !observationIsNewer(activityRecord(activity, key), next)) return false;

  activity[key] = {
    ...next,
    direction: observation.direction === 'outgoing' ? 'outgoing' : 'incoming'
  };
  return true;
}

module.exports = {
  observeTopicActivity,
  topicActivityMessageId,
  topicActivityMs
};
