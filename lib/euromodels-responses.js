'use strict';

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createEuroModelsResponseNormalizer() {
  const items = new Map();
  let pendingError = null;
  let responseTemplate = null;
  let terminal = false;

  function itemState(outputIndex, fallbackItem = null) {
    const index = Number.isFinite(Number(outputIndex)) ? Number(outputIndex) : items.size;
    if (!items.has(index)) {
      const item = clone(fallbackItem) || {
        id: `euromodels_item_${index}`,
        type: 'message',
        role: 'assistant',
        status: 'in_progress',
        content: []
      };
      items.set(index, {
        argumentsDone: false,
        contentDone: new Set(),
        index,
        item,
        itemDone: false,
        textDone: new Set()
      });
    }
    return items.get(index);
  }

  function ensureContentPart(state, contentIndex) {
    const index = Number.isFinite(Number(contentIndex)) ? Number(contentIndex) : 0;
    if (!Array.isArray(state.item.content)) state.item.content = [];
    if (!state.item.content[index]) {
      state.item.content[index] = { type: 'output_text', text: '', annotations: [] };
    }
    return { index, part: state.item.content[index] };
  }

  function completeItem(state) {
    const item = clone(state.item);
    item.status = 'completed';
    if (item.type === 'function_call') item.arguments = String(item.arguments || '');
    if (item.type === 'message') {
      item.role = item.role || 'assistant';
      item.content = Array.isArray(item.content) ? item.content.filter(Boolean) : [];
    }
    return item;
  }

  function syntheticCompletionEvents(template) {
    const events = [];
    const sequenceNumber = template && template.sequence_number;
    for (const state of [...items.values()].sort((a, b) => a.index - b.index)) {
      if (state.item.type === 'function_call' && !state.argumentsDone) {
        events.push({
          type: 'response.function_call_arguments.done',
          sequence_number: sequenceNumber,
          output_index: state.index,
          item_id: state.item.id,
          arguments: String(state.item.arguments || '')
        });
        state.argumentsDone = true;
      }
      if (state.item.type === 'message') {
        const content = Array.isArray(state.item.content) ? state.item.content : [];
        for (let contentIndex = 0; contentIndex < content.length; contentIndex += 1) {
          const part = content[contentIndex];
          if (!part) continue;
          if (part.type === 'output_text' && !state.textDone.has(contentIndex)) {
            events.push({
              type: 'response.output_text.done',
              sequence_number: sequenceNumber,
              output_index: state.index,
              content_index: contentIndex,
              item_id: state.item.id,
              text: String(part.text || '')
            });
            state.textDone.add(contentIndex);
          }
          if (!state.contentDone.has(contentIndex)) {
            events.push({
              type: 'response.content_part.done',
              sequence_number: sequenceNumber,
              output_index: state.index,
              content_index: contentIndex,
              item_id: state.item.id,
              part: clone(part)
            });
            state.contentDone.add(contentIndex);
          }
        }
      }
      if (!state.itemDone) {
        state.item = completeItem(state);
        events.push({
          type: 'response.output_item.done',
          sequence_number: sequenceNumber,
          output_index: state.index,
          item: clone(state.item)
        });
        state.itemDone = true;
      }
    }
    return events;
  }

  function completeResponse(template, status, error = null) {
    const prefix = syntheticCompletionEvents(template);
    const response = {
      ...(clone(responseTemplate) || {}),
      ...(clone(template && template.response) || {}),
      status,
      output: [...items.values()]
        .sort((a, b) => a.index - b.index)
        .map((state) => completeItem(state))
    };
    if (status === 'failed' && error) response.error = clone(error);
    terminal = true;
    return [
      ...prefix,
      {
        ...(clone(template) || {}),
        type: 'response.completed',
        response
      }
    ];
  }

  function transform(event) {
    if (!event || typeof event !== 'object' || terminal) return [];
    const type = String(event.type || '');
    if (event.response && !responseTemplate) responseTemplate = clone(event.response);

    if (type === 'error') {
      pendingError = clone(event.error || event);
      return [event];
    }
    if (type === 'response.failed') {
      terminal = true;
      return [event];
    }
    if (type === 'response.output_item.added') {
      itemState(event.output_index, event.item);
      return [event];
    }
    if (type === 'response.content_part.added') {
      const state = itemState(event.output_index);
      const { index } = ensureContentPart(state, event.content_index);
      state.item.content[index] = clone(event.part) || state.item.content[index];
      return [event];
    }
    if (type === 'response.output_text.delta') {
      const state = itemState(event.output_index);
      const { part } = ensureContentPart(state, event.content_index);
      part.text = String(part.text || '') + String(event.delta || '');
      return [event];
    }
    if (type === 'response.output_text.done') {
      const state = itemState(event.output_index);
      const { index, part } = ensureContentPart(state, event.content_index);
      if (event.text) part.text = String(event.text);
      state.textDone.add(index);
      return [{ ...event, text: String(part.text || '') }];
    }
    if (type === 'response.content_part.done') {
      const state = itemState(event.output_index);
      const { index, part } = ensureContentPart(state, event.content_index);
      if (event.part && event.part.type === 'output_text') {
        state.item.content[index] = {
          ...part,
          ...clone(event.part),
          text: String(event.part.text || part.text || '')
        };
      } else if (event.part) {
        state.item.content[index] = clone(event.part);
      }
      state.contentDone.add(index);
      return [{ ...event, part: clone(state.item.content[index] || part) }];
    }
    if (type === 'response.function_call_arguments.delta') {
      const state = itemState(event.output_index);
      if (state.item.type !== 'function_call') {
        state.item = {
          id: event.item_id || state.item.id,
          type: 'function_call',
          call_id: event.call_id || '',
          name: event.name || '',
          arguments: '',
          status: 'in_progress'
        };
      }
      state.item.arguments = String(state.item.arguments || '') + String(event.delta || '');
      return [event];
    }
    if (type === 'response.function_call_arguments.done') {
      const state = itemState(event.output_index);
      state.item.arguments = String(event.arguments || state.item.arguments || '');
      state.argumentsDone = true;
      return [{ ...event, arguments: state.item.arguments }];
    }
    if (type === 'response.output_item.done') {
      const state = itemState(event.output_index, event.item);
      if (state.item && event.item && state.item.id && event.item.id && state.item.id !== event.item.id) {
        return [];
      }
      state.item = completeItem(state);
      state.itemDone = true;
      return [{ ...event, item: clone(state.item) }];
    }
    if (type === 'response.completed') {
      const failed = event.response && event.response.status === 'failed';
      const status = failed || pendingError ? 'failed' : 'completed';
      return completeResponse(event, status, pendingError || (event.response && event.response.error));
    }
    return [event];
  }

  function finish() {
    if (terminal || (!responseTemplate && !items.size && !pendingError)) return [];
    const status = pendingError ? 'failed' : 'completed';
    return completeResponse({ type: 'response.completed' }, status, pendingError);
  }

  return { finish, transform };
}

function createEuroModelsResponsesProxy(options = {}) {
  const upstreamUrl = new URL(options.upstreamUrl || 'https://euromodels.xyz');
  const transport = upstreamUrl.protocol === 'http:' ? http : https;
  const logger = options.logger || console;
  const userAgent = String(options.userAgent || 'curl/8.5.0');

  return http.createServer((clientReq, clientRes) => {
    const target = new URL(clientReq.url || '/', upstreamUrl);
    const headers = { ...clientReq.headers, host: target.host, 'user-agent': userAgent };
    delete headers['accept-encoding'];
    let upstreamResRef = null;
    const upstreamReq = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: clientReq.method,
      path: `${target.pathname}${target.search}`,
      headers
    }, (upstreamRes) => {
      upstreamResRef = upstreamRes;
      const status = upstreamRes.statusCode || 502;
      const contentType = String(upstreamRes.headers['content-type'] || '');
      if (status < 200 || status >= 300 || !/text\/event-stream/i.test(contentType)) {
        clientRes.writeHead(status, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
        return;
      }

      const responseHeaders = { ...upstreamRes.headers };
      delete responseHeaders['content-length'];
      delete responseHeaders['content-encoding'];
      clientRes.writeHead(status, responseHeaders);
      upstreamRes.setEncoding('utf8');
      const normalizer = createEuroModelsResponseNormalizer();
      let buffer = '';

      function emitBlock(block) {
        const dataLines = block.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (!dataLines.length) {
          if (block) clientRes.write(`${block}\n\n`);
          return;
        }
        const payload = dataLines.join('\n');
        if (payload === '[DONE]') {
          for (const transformed of normalizer.finish()) {
            clientRes.write(`data: ${JSON.stringify(transformed)}\n\n`);
          }
          clientRes.write('data: [DONE]\n\n');
          return;
        }
        try {
          const event = JSON.parse(payload);
          for (const transformed of normalizer.transform(event)) {
            clientRes.write(`data: ${JSON.stringify(transformed)}\n\n`);
          }
        } catch (_) {
          clientRes.write(`${block}\n\n`);
        }
      }

      upstreamRes.on('data', (chunk) => {
        buffer += chunk;
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          emitBlock(block);
        }
      });
      upstreamRes.on('end', () => {
        if (buffer) emitBlock(buffer);
        for (const transformed of normalizer.finish()) {
          clientRes.write(`data: ${JSON.stringify(transformed)}\n\n`);
        }
        clientRes.end();
      });
      upstreamRes.on('error', (error) => {
        logger.error(`EuroModels upstream stream error: ${error.message}`);
        clientRes.end();
      });
    });

    clientRes.on('close', () => {
      if (clientRes.writableEnded) return;
      if (upstreamResRef) upstreamResRef.destroy();
      upstreamReq.destroy();
    });
    clientReq.on('aborted', () => upstreamReq.destroy());

    upstreamReq.setTimeout(0);
    upstreamReq.on('error', (error) => {
      logger.error(`EuroModels upstream error: ${error.message}`);
      if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({ error: { type: 'proxy_error', message: 'EuroModels upstream unavailable' } }));
    });
    clientReq.pipe(upstreamReq);
  });
}

module.exports = {
  createEuroModelsResponseNormalizer,
  createEuroModelsResponsesProxy
};
