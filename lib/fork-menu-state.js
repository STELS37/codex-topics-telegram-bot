'use strict';

const { loadJsonWithBackup, saveJsonDurable } = require('./durable-json');

function freshTimedMap(records, timestampField, ttlMs, now) {
  return new Map(Object.entries(records && typeof records === 'object' ? records : {})
    .filter(([, value]) => (
      value
      && typeof value === 'object'
      && (ttlMs <= 0 || now - Number(value[timestampField] || 0) <= ttlMs)
    )));
}

function pruneTimedMap(records, timestampField, ttlMs, now) {
  if (ttlMs <= 0) return;
  for (const [slot, value] of records) {
    if (
      !value
      || typeof value !== 'object'
      || now - Number(value[timestampField] || 0) > ttlMs
    ) {
      records.delete(slot);
    }
  }
}

function pendingSearchOwner(searches, key, messageId) {
  const prefix = `${String(key || '')}:`;
  for (const [slot, search] of searches) {
    if (!slot.startsWith(prefix)) continue;
    if (Number(search && search.menuMessageId) !== messageId) continue;
    return String(search && search.ownerUserId || slot.slice(prefix.length));
  }
  return '';
}

function liveViewOwner(views, key, messageId, viewTtlMs, now) {
  const prefix = `${String(key || '')}:`;
  const suffix = `:${messageId}`;
  const expiredSlots = [];
  for (const [slot, view] of views) {
    if (!slot.startsWith(prefix) || !slot.endsWith(suffix)) continue;
    if (now - Number(view && view.updatedAt || 0) > viewTtlMs) {
      expiredSlots.push(slot);
      continue;
    }
    return {
      expiredSlots,
      owner: String(
        view && view.ownerUserId
        || slot.slice(prefix.length, -suffix.length)
      )
    };
  }
  return { expiredSlots, owner: '' };
}

function createForkMenuStateStore(options = {}) {
  const file = String(options.file || '').trim();
  const searchTtlMs = Math.max(0, Number(options.searchTtlMs) || 0);
  const viewTtlMs = Math.max(1, Number(options.viewTtlMs) || 1);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const loaded = file
    ? loadJsonWithBackup(file, { searches: {}, views: {} }, { log: onError })
    : { searches: {}, views: {} };
  const searches = freshTimedMap(loaded && loaded.searches, 'createdAt', searchTtlMs, now());
  const views = freshTimedMap(loaded && loaded.views, 'updatedAt', viewTtlMs, now());

  function persist() {
    if (!file) return;
    const currentTime = now();
    pruneTimedMap(searches, 'createdAt', searchTtlMs, currentTime);
    pruneTimedMap(views, 'updatedAt', viewTtlMs, currentTime);
    try {
      saveJsonDurable(file, {
        version: 1,
        searches: Object.fromEntries(searches),
        views: Object.fromEntries(views)
      }, { backup: true });
    } catch (error) {
      onError(error);
    }
  }

  function setSearch(slot, payload) {
    searches.set(slot, payload);
    persist();
  }

  function deleteSearch(slot) {
    if (searches.delete(slot)) persist();
  }

  function setView(slot, payload) {
    views.set(slot, payload);
    persist();
  }

  function replaceView(previousSlot, slot, payload) {
    if (previousSlot && previousSlot !== slot) views.delete(previousSlot);
    views.set(slot, payload);
    persist();
  }

  function deleteView(slot) {
    if (views.delete(slot)) persist();
  }

  function ownerForMessage(key, messageId) {
    const normalizedMessageId = Math.max(0, Number(messageId) || 0);

    // A pending search outlives its menu view by design: it owns the user's next
    // ordinary message until that user answers or explicitly cancels it. Check it
    // first so an expired view cannot let another group member hide the prompt.
    const pendingOwner = pendingSearchOwner(searches, key, normalizedMessageId);
    if (pendingOwner) return pendingOwner;

    const result = liveViewOwner(
      views,
      key,
      normalizedMessageId,
      viewTtlMs,
      now()
    );
    for (const slot of result.expiredSlots) views.delete(slot);
    if (result.expiredSlots.length) persist();
    return result.owner;
  }

  return {
    deleteSearch,
    deleteView,
    ownerForMessage,
    persist,
    searches,
    setSearch,
    setView,
    replaceView,
    views
  };
}

module.exports = {
  createForkMenuStateStore
};
