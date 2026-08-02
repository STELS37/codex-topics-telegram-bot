'use strict';

const http = require('node:http');

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function createLagMonitor(options = {}) {
  const intervalMs = clampNumber(options.intervalMs, 1000, 100, 60_000);
  const windowSize = Math.max(3, Math.floor(clampNumber(options.windowSize, 60, 3, 600)));
  const samples = [];
  let expectedAt = Date.now() + intervalMs;
  const timer = setInterval(() => {
    const now = Date.now();
    const lagMs = Math.max(0, now - expectedAt);
    expectedAt = now + intervalMs;
    samples.push(lagMs);
    if (samples.length > windowSize) samples.splice(0, samples.length - windowSize);
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    snapshot() {
      const current = samples.length ? samples[samples.length - 1] : 0;
      const max = samples.length ? Math.max(...samples) : 0;
      const sorted = samples.slice().sort((a, b) => a - b);
      const p95 = sorted.length
        ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        : 0;
      return {
        currentMs: Math.round(current),
        maxMs: Math.round(max),
        p95Ms: Math.round(p95),
        samples: samples.length,
        windowMs: intervalMs * windowSize
      };
    },
    close() {
      clearInterval(timer);
    }
  };
}

function createDispatcherHealthServer(options = {}) {
  const host = String(options.host || '127.0.0.1');
  const port = Math.max(0, Math.floor(Number(options.port || 0)));
  const maxLagMs = clampNumber(options.maxLagMs, 5000, 100, 120_000);
  const snapshotProvider = typeof options.snapshot === 'function' ? options.snapshot : () => ({});
  const log = options.log || console;
  const lag = createLagMonitor(options.lag || {});
  let server = null;
  let ready = false;
  let startedAt = Date.now();

  function healthPayload() {
    let app = {};
    let snapshotError = '';
    try {
      app = snapshotProvider() || {};
    } catch (error) {
      snapshotError = String(error && error.message || error || 'snapshot failed').slice(0, 300);
    }
    const loop = lag.snapshot();
    const explicitReason = String(app.unhealthyReason || '').trim();
    const reasons = [];
    if (!ready) reasons.push('not_ready');
    if (snapshotError) reasons.push('snapshot_error');
    if (loop.maxMs > maxLagMs) reasons.push('event_loop_lag');
    if (explicitReason) reasons.push(explicitReason);
    return {
      status: reasons.length ? 'unhealthy' : 'ok',
      ready,
      reasons,
      pid: process.pid,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      eventLoop: loop,
      limits: { maxLagMs },
      app,
      ...(snapshotError ? { snapshotError } : {})
    };
  }

  function handler(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'GET' || !['/healthz', '/livez'].includes(path)) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":"not_found"}\n');
      return;
    }
    const payload = healthPayload();
    const healthy = path === '/livez' ? true : payload.status === 'ok';
    res.writeHead(healthy ? 200 : 503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(`${JSON.stringify(payload)}\n`);
  }

  return {
    async start() {
      if (server) return server.address();
      server = http.createServer(handler);
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      startedAt = Date.now();
      const address = server.address();
      if (log && typeof log.log === 'function') {
        log.log(`dispatcher health listening on ${host}:${address && address.port}`);
      }
      return address;
    },
    setReady(value = true) {
      ready = Boolean(value);
    },
    payload: healthPayload,
    async close() {
      ready = false;
      lag.close();
      if (!server) return;
      const current = server;
      server = null;
      await new Promise((resolve) => current.close(() => resolve()));
    }
  };
}

module.exports = {
  createDispatcherHealthServer,
  createLagMonitor
};
