'use strict';

const crypto = require('node:crypto');

function keyId(apiKey) {
  const raw = String(apiKey || '');
  if (!raw) return '';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(-12);
}

function createFreeModelKeyLeaseManager(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ownerAlive = typeof options.ownerAlive === 'function' ? options.ownerAlive : () => true;
  const maxAgeMs = Math.max(1000, Number(options.maxAgeMs || 10 * 60 * 1000));
  const execution = new Map();
  const probes = new Map();

  function normalizeOwner(ownerId) {
    return String(ownerId || '').trim();
  }

  function prune() {
    const current = now();
    let removed = 0;
    for (const [id, lease] of execution) {
      // A real agent may legitimately run for hours. Its liveness is authoritative;
      // age alone must never release a key while the owner process still exists.
      if (!lease || !ownerAlive(lease.ownerId, lease)) {
        execution.delete(id);
        removed += 1;
      }
    }
    for (const [id, lease] of probes) {
      // Probe leases are short and have no durable process owner, so age is their
      // crash-safety fuse.
      if (!lease || current - Number(lease.acquiredAt || 0) > maxAgeMs) {
        probes.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  function reserveExecution(apiKey, ownerId, meta = {}) {
    const id = keyId(apiKey);
    const owner = normalizeOwner(ownerId);
    if (!id || !owner) return false;
    prune();
    const currentExecution = execution.get(id);
    if (currentExecution && currentExecution.ownerId !== owner) return false;
    const currentProbe = probes.get(id);
    if (currentProbe && currentProbe.ownerId !== owner) return false;
    execution.set(id, {
      ownerId: owner,
      acquiredAt: currentExecution ? currentExecution.acquiredAt : now(),
      topicKey: String(meta.topicKey || ''),
      jobId: String(meta.jobId || ''),
      endpointId: String(meta.endpointId || ''),
      proxyTag: String(meta.proxyTag || '')
    });
    return true;
  }

  function releaseExecution(apiKey, ownerId = '') {
    const id = keyId(apiKey);
    if (!id) return false;
    const current = execution.get(id);
    if (!current) return false;
    const owner = normalizeOwner(ownerId);
    if (owner && current.ownerId !== owner) return false;
    execution.delete(id);
    return true;
  }

  function acquireProbe(apiKey, ownerId, meta = {}) {
    const id = keyId(apiKey);
    const owner = normalizeOwner(ownerId);
    if (!id || !owner) return null;
    prune();
    const currentExecution = execution.get(id);
    if (currentExecution && currentExecution.ownerId !== owner) return null;
    const currentProbe = probes.get(id);
    if (currentProbe) return null;
    const lease = {
      ownerId: owner,
      acquiredAt: now(),
      topicKey: String(meta.topicKey || ''),
      jobId: String(meta.jobId || ''),
      endpointId: String(meta.endpointId || ''),
      proxyTag: String(meta.proxyTag || '')
    };
    probes.set(id, lease);
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      const current = probes.get(id);
      if (!current || current.ownerId !== owner) return false;
      probes.delete(id);
      return true;
    };
  }

  function isBusy(apiKey, ownerId = '') {
    const id = keyId(apiKey);
    if (!id) return false;
    prune();
    const owner = normalizeOwner(ownerId);
    const currentExecution = execution.get(id);
    if (currentExecution && (!owner || currentExecution.ownerId !== owner)) return true;
    const currentProbe = probes.get(id);
    if (currentProbe && (!owner || currentProbe.ownerId !== owner)) return true;
    return false;
  }

  function executionOwner(apiKey) {
    const id = keyId(apiKey);
    if (!id) return null;
    prune();
    const lease = execution.get(id);
    return lease ? { ...lease, keyId: id } : null;
  }

  function snapshot() {
    prune();
    return {
      execution: [...execution.entries()].map(([id, lease]) => ({ keyId: id, ...lease })),
      probes: [...probes.entries()].map(([id, lease]) => ({ keyId: id, ...lease }))
    };
  }

  return {
    keyId,
    prune,
    reserveExecution,
    releaseExecution,
    acquireProbe,
    isBusy,
    executionOwner,
    snapshot
  };
}

module.exports = { keyId, createFreeModelKeyLeaseManager };
