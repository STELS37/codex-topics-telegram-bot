#!/usr/bin/env node
'use strict';

const { createEuroModelsResponsesProxy } = require('../lib/euromodels-responses');

const host = String(process.env.EUROMODELS_PROXY_HOST || '127.0.0.1');
const port = Math.max(1, Number(process.env.EUROMODELS_PROXY_PORT || 19788));
const upstreamUrl = String(process.env.EUROMODELS_UPSTREAM_URL || 'https://euromodels.xyz');
const server = createEuroModelsResponsesProxy({ upstreamUrl });

server.timeout = 0;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
server.listen(port, host, () => {
  console.log(`EuroModels Responses proxy listening on http://${host}:${port} -> ${upstreamUrl}`);
});
