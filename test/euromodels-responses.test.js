'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  createEuroModelsResponseNormalizer,
  createEuroModelsResponsesProxy
} = require('../lib/euromodels-responses');

function responseEvent(type, extra = {}) {
  return { type, sequence_number: 1, ...extra };
}

test('EuroModels normalizer rebuilds message text and completed response output from deltas', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const events = [
    responseEvent('response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    }),
    responseEvent('response.content_part.added', {
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    }),
    responseEvent('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      delta: 'Ответ'
    }),
    responseEvent('response.output_text.done', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      text: ''
    }),
    responseEvent('response.output_item.done', {
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [] }
    }),
    responseEvent('response.completed', {
      response: { id: 'resp_1', status: 'completed', output: [] }
    })
  ].flatMap((event) => normalizer.transform(event));

  assert.equal(events.find((event) => event.type === 'response.output_text.done').text, 'Ответ');
  const itemDone = events.find((event) => event.type === 'response.output_item.done');
  assert.equal(itemDone.item.content[0].text, 'Ответ');
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.output[0].content[0].text, 'Ответ');
});

test('EuroModels normalizer accepts complete text from output_text.done without deltas', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const events = [
    responseEvent('response.created', { response: { id: 'resp_done_text', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_done_text', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    }),
    responseEvent('response.output_text.done', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_done_text',
      text: 'Только финальный текст'
    }),
    responseEvent('response.completed', {
      response: { id: 'resp_done_text', status: 'completed', output: [] }
    })
  ].flatMap((event) => normalizer.transform(event));

  assert.equal(
    events.find((event) => event.type === 'response.output_text.done').text,
    'Только финальный текст'
  );
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.output[0].content[0].text, 'Только финальный текст');
});

test('EuroModels normalizer accepts complete output_text content parts without deltas', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const events = [
    responseEvent('response.created', { response: { id: 'resp_done_part', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_done_part', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    }),
    responseEvent('response.content_part.done', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_done_part',
      part: { type: 'output_text', text: 'Текст из готовой части', annotations: [] }
    }),
    responseEvent('response.completed', {
      response: { id: 'resp_done_part', status: 'completed', output: [] }
    })
  ].flatMap((event) => normalizer.transform(event));

  const partDone = events.find((event) => event.type === 'response.content_part.done');
  assert.equal(partDone.part.text, 'Текст из готовой части');
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.output[0].content[0].text, 'Текст из готовой части');
});

test('EuroModels normalizer prefers complete function arguments over a partial delta', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const events = [
    responseEvent('response.created', { response: { id: 'resp_done_args', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: {
        id: 'call_item_done_args',
        type: 'function_call',
        call_id: 'call_done_args',
        name: 'example_tool',
        arguments: '',
        status: 'in_progress'
      }
    }),
    responseEvent('response.function_call_arguments.delta', {
      output_index: 0,
      item_id: 'call_item_done_args',
      delta: '{"value":'
    }),
    responseEvent('response.function_call_arguments.done', {
      output_index: 0,
      item_id: 'call_item_done_args',
      arguments: '{"value":7}'
    }),
    responseEvent('response.completed', {
      response: { id: 'resp_done_args', status: 'completed', output: [] }
    })
  ].flatMap((event) => normalizer.transform(event));

  const argsDone = events.find((event) => event.type === 'response.function_call_arguments.done');
  assert.equal(argsDone.arguments, '{"value":7}');
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.output[0].arguments, '{"value":7}');
});

test('EuroModels normalizer completes function calls when upstream omits their done events', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const events = [
    responseEvent('response.created', { response: { id: 'resp_tool', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: {
        id: 'call_item_1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'example_tool',
        arguments: '',
        status: 'in_progress'
      }
    }),
    responseEvent('response.function_call_arguments.delta', {
      output_index: 0,
      item_id: 'call_item_1',
      delta: '{"value":7}'
    }),
    responseEvent('response.output_item.done', {
      output_index: 0,
      item: { id: 'reasoning_1', type: 'reasoning', summary: [] }
    }),
    responseEvent('response.completed', {
      response: { id: 'resp_tool', status: 'completed', output: [] }
    })
  ].flatMap((event) => normalizer.transform(event));

  const argsDone = events.find((event) => event.type === 'response.function_call_arguments.done');
  assert.equal(argsDone.arguments, '{"value":7}');
  const callDone = events.find(
    (event) => event.type === 'response.output_item.done' && event.item.type === 'function_call'
  );
  assert.equal(callDone.item.name, 'example_tool');
  assert.equal(callDone.item.arguments, '{"value":7}');
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.output[0].type, 'function_call');
});

test('EuroModels normalizer preserves model failure and suppresses a contradictory success', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  const error = responseEvent('error', {
    error: { message: 'model temporarily unavailable', type: 'server_error' }
  });
  const failed = responseEvent('response.completed', {
    response: {
      id: 'resp_failed',
      status: 'failed',
      output: []
    }
  });
  const falseSuccess = responseEvent('response.completed', {
    response: { id: 'resp_failed', status: 'completed', output: [] }
  });

  assert.deepEqual(normalizer.transform(error), [error]);
  const [completed] = normalizer.transform(failed);
  assert.equal(completed.type, 'response.completed');
  assert.equal(completed.response.status, 'failed');
  assert.deepEqual(completed.response.error, error.error);
  assert.deepEqual(normalizer.transform(falseSuccess), []);
});

test('EuroModels normalizer synthesizes a completed response when upstream closes after deltas', () => {
  const normalizer = createEuroModelsResponseNormalizer();
  [
    responseEvent('response.created', { response: { id: 'resp_eof', status: 'in_progress', output: [] } }),
    responseEvent('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_eof', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    }),
    responseEvent('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_eof',
      delta: 'EOF'
    })
  ].forEach((event) => normalizer.transform(event));

  const events = normalizer.finish();
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(completed.response.status, 'completed');
  assert.equal(completed.response.output[0].content[0].text, 'EOF');
  assert.deepEqual(normalizer.finish(), []);
});

test('EuroModels HTTP proxy normalizes a complete server-sent event stream', async (t) => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      responseEvent('response.created', { response: { id: 'resp_http', status: 'in_progress', output: [] } }),
      responseEvent('response.output_item.added', {
        output_index: 0,
        item: { id: 'msg_http', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
      }),
      responseEvent('response.output_text.delta', {
        output_index: 0,
        content_index: 0,
        item_id: 'msg_http',
        delta: '4'
      }),
      responseEvent('response.output_text.done', {
        output_index: 0,
        content_index: 0,
        item_id: 'msg_http',
        text: ''
      }),
      responseEvent('response.completed', {
        response: { id: 'resp_http', status: 'completed', output: [] }
      })
    ];
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());

  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createEuroModelsResponsesProxy({ upstreamUrl, logger: { log() {}, error() {} } });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());

  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'accounts/euromodels/models/test', input: '2+2' })
  });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /"text":"4"/);
  assert.match(body, /"output":\[\{"id":"msg_http"/);
});

test('EuroModels HTTP proxy aborts the upstream stream when the client disconnects', async (t) => {
  let markUpstreamClosed;
  const upstreamClosed = new Promise((resolve) => { markUpstreamClosed = resolve; });
  const upstream = http.createServer((req, res) => {
    req.once('close', markUpstreamClosed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(responseEvent('response.created', {
      response: { id: 'resp_cancel', status: 'in_progress', output: [] }
    }))}\n\n`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createEuroModelsResponsesProxy({ upstreamUrl, logger: { log() {}, error() {} } });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });

  const clientClosed = new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxy.address().port,
      path: '/v1/responses',
      method: 'POST'
    });
    req.once('error', (error) => {
      if (error.code === 'ECONNRESET') resolve();
      else reject(error);
    });
    req.once('response', (res) => {
      res.once('data', () => {
        res.destroy();
        resolve();
      });
    });
    req.end('{}');
  });

  await clientClosed;
  await Promise.race([
    upstreamClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted')), 1000))
  ]);
});
