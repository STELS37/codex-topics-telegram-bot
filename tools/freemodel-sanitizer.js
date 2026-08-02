#!/usr/bin/env node
'use strict';

/*
 * FreeModel request sanitizer — a tiny transparent reverse proxy in front of the
 * FreeModel GPT endpoint (api.freemodel.dev, OpenAI "responses" wire API).
 *
 * WHY THIS EXISTS
 *   Codex CLI tags shell/custom tool-call items with a `namespace` field (and sometimes
 *   `internal_chat_message_metadata_passthrough`). The real OpenAI API tolerates these
 *   Codex-internal extensions, but FreeModel is a STRICT OpenAI-compatible gateway and
 *   rejects any unknown field:
 *       400 invalid_request_error  "Unknown parameter: 'input[N].namespace'"
 *   That 400 is reproduced by EVERY key/route, so the bot's route rotation loops forever
 *   (a wall of "Резервный маршрут упал" cards). Text-only turns pass; any turn where the
 *   model uses a tool poisons the follow-up request and fails.
 *
 * WHAT IT DOES
 *   1. REQUEST side — buffers each request body, recursively strips the offending keys from
 *      the JSON, and forwards everything else UNCHANGED to the real upstream. This kills the
 *      `input[N].namespace` 400.
 *   2. RESPONSE side — the streaming (SSE) reply ALSO carries `namespace` on every
 *      `custom_tool_call` item (FreeModel echoes it: {"type":"custom_tool_call","name":"exec",
 *      "namespace":"exec",...}). Codex's tool router then builds its dispatch key as
 *      namespace+name = "exec"+"exec" = "execexec", which is unregistered, so EVERY tool call
 *      is rejected with `unsupported custom tool call: execexec` and the model can print text
 *      but never run a command. So we transform the SSE line-by-line (streaming preserved) and
 *      strip the same keys from each `data:` event before forwarding. With name left clean
 *      ("exec"), the router dispatches correctly and code-mode tools actually execute.
 *   Auth headers pass through untouched — the proxy never logs or stores them. Non-JSON or
 *   unparseable bodies/lines are forwarded verbatim. Non-SSE responses pipe byte-for-byte.
 *
 * DEPLOY
 *   Runs as a systemd service on 127.0.0.1:19787. The bot points FreeModel GPT at it via
 *   FREEMODEL_GPT_BASE_URL=http://127.0.0.1:19787. If this proxy is down, codex just gets a
 *   connection error -> the bot rotates to its other providers (Wellflow/omniroute), and the
 *   in-bot loop-breaker prevents any infinite retry. So it fails safe.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

const PORT = Number(process.env.SANITIZER_PORT || 19787);
const HOST = process.env.SANITIZER_HOST || '127.0.0.1';
const DEFAULT_UPSTREAM = new URL(process.env.SANITIZER_UPSTREAM || 'https://api.freemodel.dev');
const UPSTREAM_HEADER = 'x-freemodel-upstream';
const UPSTREAMS = new Map([
  ['api', new URL('https://api.freemodel.dev')],
  ['vip-sg', new URL('https://vip-sg.freemodel.dev')],
  ['api-t2-sg', new URL('https://api-t2-sg.freemodel.dev')]
]);
if (DEFAULT_UPSTREAM.hostname !== 'api.freemodel.dev') {
  UPSTREAMS.set('api', DEFAULT_UPSTREAM);
}

function resolveUpstream(upstreamId) {
  const id = String(upstreamId || 'api').trim().toLowerCase() || 'api';
  const upstream = UPSTREAMS.get(id) || null;
  return upstream ? { id, upstream } : null;
}

// Codex-internal fields a strict OpenAI-compatible gateway rejects. Extend if new ones appear.
const STRIP_KEYS = new Set([
  'namespace',
  'internal_chat_message_metadata_passthrough'
]);

// Keep-alive agent to the upstream for lower latency across the many per-turn requests.
const directAgents = new Map();
const EGRESS_PROXY_HEADER = 'x-freemodel-egress-proxy';
const proxyAgents = new Map();

function directAgentFor(upstreamId) {
  const id = String(upstreamId || 'api');
  if (!directAgents.has(id)) directAgents.set(id, new https.Agent({ keepAlive: true, maxSockets: 128 }));
  return directAgents.get(id);
}

function safeProxyTag(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    return `${parsed.hostname}:${parsed.port || 80}`;
  } catch (_) {
    return 'invalid';
  }
}

// HTTPS-over-HTTP CONNECT agent used by the local sanitizer. Codex itself connects
// to 127.0.0.1, so its HTTP_PROXY variables cannot affect this second upstream hop.
// Keeping the proxy selection in a local-only header lets every key retain its
// pinned egress IP while request/response sanitizing remains in place.
function proxyAgentFor(proxyUrl, upstreamId, upstream) {
  const raw = String(proxyUrl || '').trim();
  if (!raw) return directAgentFor(upstreamId);
  const cacheKey = `${upstreamId}:${raw}`;
  if (proxyAgents.has(cacheKey)) return proxyAgents.get(cacheKey);
  const proxy = new URL(raw);
  if (proxy.protocol !== 'http:') throw new Error(`unsupported egress proxy protocol: ${proxy.protocol}`);

  const agent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  agent.createConnection = (options, callback) => {
    const targetHost = String(options.servername || options.hostname || options.host || upstream.hostname);
    const targetPort = Number(options.port || 443);
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 80) });
    let settled = false;
    let response = Buffer.alloc(0);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('timeout');
      callback(error, value);
    };
    socket.setTimeout(10_000);
    socket.once('timeout', () => {
      socket.destroy();
      finish(new Error(`egress proxy CONNECT timeout (${safeProxyTag(raw)})`));
    });
    socket.once('error', (error) => finish(error));
    socket.once('connect', () => {
      const auth = proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`
        : '';
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${targetHost}:${targetPort}\r\n` +
        auth +
        'Connection: keep-alive\r\n\r\n'
      );
    });
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      const headerEnd = response.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (response.length > 16 * 1024) {
          socket.destroy();
          finish(new Error(`oversized egress proxy CONNECT response (${safeProxyTag(raw)})`));
        }
        return;
      }
      const head = response.subarray(0, headerEnd).toString('latin1');
      const status = Number((/^HTTP\/\d(?:\.\d)?\s+(\d+)/i.exec(head) || [])[1] || 0);
      if (status !== 200) {
        socket.destroy();
        finish(new Error(`egress proxy CONNECT returned HTTP ${status || 'unknown'} (${safeProxyTag(raw)})`));
        return;
      }
      const remaining = response.subarray(headerEnd + 4);
      if (remaining.length) socket.unshift(remaining);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('timeout');
      socket.setTimeout(0);
      const secure = tls.connect({ socket, servername: targetHost });
      secure.once('secureConnect', () => finish(null, secure));
      secure.once('error', (error) => finish(error));
    });
  };
  proxyAgents.set(cacheKey, agent);
  return agent;
}

// Recursively delete STRIP_KEYS anywhere in the parsed JSON. Iterative stack walk so a very
// large `input` array (thousands of items on a long session) can never blow the call stack.
// Returns the number of keys removed (for observability only — never logs values).
function stripKeys(root) {
  let removed = 0;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const v of node) if (v && typeof v === 'object') stack.push(v);
    } else if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) {
        if (STRIP_KEYS.has(key)) {
          delete node[key];
          removed++;
          continue;
        }
        const v = node[key];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }
  return removed;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const server = http.createServer((clientReq, clientRes) => {
  const chunks = [];
  let size = 0;
  clientReq.on('data', (c) => { chunks.push(c); size += c.length; });
  clientReq.on('error', (err) => {
    log('client req error', err && err.message);
    try { clientRes.writeHead(400); clientRes.end('bad request'); } catch (_) {}
  });

  clientReq.on('end', () => {
    let body = Buffer.concat(chunks, size);
    let removed = 0;

    // Only attempt to rewrite when there is a JSON body. Anything else is forwarded as-is.
    const ctype = String(clientReq.headers['content-type'] || '');
    if (body.length && /json/i.test(ctype)) {
      try {
        const parsed = JSON.parse(body.toString('utf8'));
        removed = stripKeys(parsed);
        if (removed > 0) body = Buffer.from(JSON.stringify(parsed), 'utf8');
      } catch (_) {
        // Unparseable JSON: forward the original bytes untouched.
      }
    }

    // Copy client headers, then fix host/length for the upstream hop. Authorization and all
    // other headers pass through unchanged (never logged).
    const headers = Object.assign({}, clientReq.headers);
    const egressProxy = String(headers[EGRESS_PROXY_HEADER] || '').trim();
    const upstreamChoice = resolveUpstream(headers[UPSTREAM_HEADER]);
    delete headers[EGRESS_PROXY_HEADER];
    delete headers[UPSTREAM_HEADER];
    if (!upstreamChoice) {
      log(`${clientReq.method} ${clientReq.url} -> 400 invalid upstream id`);
      clientRes.writeHead(400, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({ error: { message: 'invalid freemodel upstream id', type: 'invalid_request_error' } }));
      return;
    }
    const { id: upstreamId, upstream } = upstreamChoice;
    delete headers['host'];
    delete headers['content-length'];
    // Force an identity (uncompressed) response so we can parse & rewrite the SSE stream.
    // SSE is not normally compressed, but drop the hint to be safe; Codex handles identity fine.
    delete headers['accept-encoding'];
    if (body.length) headers['content-length'] = Buffer.byteLength(body);
    headers['host'] = upstream.host;

    let selectedAgent;
    try {
      selectedAgent = proxyAgentFor(egressProxy, upstreamId, upstream);
    } catch (error) {
      log(`${clientReq.method} ${clientReq.url} -> 502 invalid egress proxy=${safeProxyTag(egressProxy)}`);
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({ error: { message: String(error && error.message || error), type: 'proxy_error' } }));
      return;
    }
    const options = {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      method: clientReq.method,
      path: clientReq.url,
      headers,
      agent: selectedAgent
    };

    const upstreamReq = https.request(options, (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      const respCtype = String(upstreamRes.headers['content-type'] || '');
      const isSSE = /event-stream/i.test(respCtype);

      // Non-SSE (errors, /models, JSON) or non-2xx: pass straight through, byte-for-byte.
      if (!isSSE || status < 200 || status >= 300) {
        clientRes.writeHead(status, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
        log(`${clientReq.method} ${clientReq.url} -> ${status} stripped=${removed} bytes=${body.length} upstream=${upstreamId} egress=${egressProxy ? safeProxyTag(egressProxy) : 'direct'} (passthrough)`);
        return;
      }

      // SSE: strip STRIP_KEYS from each event so custom_tool_call items lose `namespace`.
      // Length changes after rewrite; we forced identity upstream so no content-encoding.
      const outHeaders = Object.assign({}, upstreamRes.headers);
      delete outHeaders['content-length'];
      delete outHeaders['content-encoding'];
      clientRes.writeHead(status, outHeaders);

      // Rewrite a single SSE line. Fast path: only parse `data:` lines that actually carry a
      // strip key, so token-delta events stream through untouched. Partial/non-JSON -> verbatim.
      let respRemoved = 0;
      const transformLine = (line) => {
        if (line.indexOf('"namespace"') === -1 &&
            line.indexOf('internal_chat_message_metadata_passthrough') === -1) return line;
        const eol = line.endsWith('\r\n') ? '\r\n' : (line.endsWith('\n') ? '\n' : '');
        const bare = eol ? line.slice(0, -eol.length) : line;
        const m = /^data:\s*/.exec(bare);
        if (!m) return line;
        const payload = bare.slice(m[0].length);
        if (!payload || payload === '[DONE]') return line;
        try {
          const obj = JSON.parse(payload);
          const n = stripKeys(obj);
          if (n === 0) return line;
          respRemoved += n;
          return 'data: ' + JSON.stringify(obj) + eol;
        } catch (_) {
          return line; // incomplete/non-JSON — never seen with line buffering, but fail safe
        }
      };

      // Line-buffered so a `data:` payload split across TCP chunks is never parsed half-formed.
      upstreamRes.setEncoding('utf8');
      let buf = '';
      upstreamRes.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl + 1);
          buf = buf.slice(nl + 1);
          clientRes.write(transformLine(line));
        }
      });
      upstreamRes.on('end', () => {
        if (buf.length) clientRes.write(transformLine(buf));
        clientRes.end();
        log(`${clientReq.method} ${clientReq.url} -> ${status} reqStripped=${removed} respStripped=${respRemoved} bytes=${body.length} upstream=${upstreamId} egress=${egressProxy ? safeProxyTag(egressProxy) : 'direct'} (sse)`);
      });
      upstreamRes.on('error', (err) => {
        log('upstream sse error', err && err.message);
        try { clientRes.end(); } catch (_) {}
      });
    });

    // No idle timeout: xhigh reasoning turns can legitimately stream for minutes.
    upstreamReq.setTimeout(0);
    upstreamReq.on('error', (err) => {
      log('upstream error', err && err.message);
      if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'application/json' });
      try { clientRes.end(JSON.stringify({ error: { message: `sanitizer upstream error: ${err && err.message}`, type: 'proxy_error' } })); } catch (_) {}
    });

    if (body.length) upstreamReq.write(body);
    upstreamReq.end();
  });
});

// Disable the server-level socket timeout for long streaming turns.
server.timeout = 0;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    log(`freemodel-sanitizer listening on http://${HOST}:${PORT} upstreams=[${[...UPSTREAMS.keys()].join(',')}] stripping [${[...STRIP_KEYS].join(', ')}]`);
  });
}

module.exports = { resolveUpstream, UPSTREAMS, UPSTREAM_HEADER, EGRESS_PROXY_HEADER, stripKeys };
