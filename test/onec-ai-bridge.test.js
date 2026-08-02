'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const {
  classifyFailure,

  invokeResearchRoute,
  parseRecognition,
  parseResearchResult,
  recognizeWithRoutes,
  researchWithRoutes,
  sanitizeRoute,
  selectMaxResearchRoutes
} = require('../lib/onec-ai-bridge');

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`
      });
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('accepts every production 1C intent including credit obligations', () => {
  const value = parseRecognition('{"intent":"credit_obligations","params":{"asOfDate":"2026-07-28"}}');
  assert.equal(value.intent, 'credit_obligations');
  assert.equal(value.params.asOfDate, '2026-07-28');
});

test('preserves a free conversational reply without turning it into an operation', () => {
  const value = parseRecognition(JSON.stringify({
    intent: 'chat',
    reply: 'Я могу обсудить задачу, предложить план и выполнить доступные действия.',
    params: {}
  }));
  assert.equal(value.intent, 'chat');
  assert.equal(value.reply, 'Я могу обсудить задачу, предложить план и выполнить доступные действия.');
  assert.equal(value.clarification, null);
  assert.deepEqual(value.params, {});
});

test('parses a fenced structured recognition', () => {
  const value = parseRecognition('```json\n{"intent":"search_documents","params":{"number":"42"}}\n```');
  assert.equal(value.intent, 'search_documents');
  assert.deepEqual(value.params, { number: '42' });
});

test('classifies provider failures for the shared bot health machinery', () => {
  assert.equal(classifyFailure({ httpStatus: 429 }), 'rate_limit');
  assert.equal(classifyFailure({ httpStatus: 503 }), 'server_error');
  assert.equal(classifyFailure({ httpStatus: 401 }), 'invalid');
  assert.equal(classifyFailure({ httpStatus: 403 }), 'model_unavailable');
  assert.equal(classifyFailure({ httpStatus: 402 }), 'dead');
  assert.equal(classifyFailure({ network: true }), 'proxy_error');
});

test('tries bot routes in order and records the failed and successful route', async () => {
  const calls = [];
  const provider = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body || '{}');
    calls.push(payload.model);
    res.setHeader('Content-Type', 'application/json');
    if (payload.model === 'broken-model') {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: 'temporary outage' } }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            intent: 'account_card',
            params: { account: '51' },
            reply: null,
            clarification: null
          })
        }
      }]
    }));
  });

  const failures = [];
  const successes = [];
  try {
    const result = await recognizeWithRoutes({
      systemInstruction: 'Return a structured intent.',
      messages: [{ role: 'user', content: 'Карточка счёта 51' }]
    }, {
      resolveRoutes: () => [
        {
          engine: 'codex',
          provider: 'test',
          providerName: 'Test Provider',
          baseUrl: provider.baseUrl,
          wireApi: 'chat',
          apiKey: 'test-key-one',
          model: 'broken-model',
          label: 'broken',
          bridgeSource: 'topic'
        },
        {
          engine: 'codex',
          provider: 'test',
          providerName: 'Test Provider',
          baseUrl: provider.baseUrl,
          wireApi: 'chat',
          apiKey: 'test-key-two',
          model: 'working-model',
          label: 'working',
          bridgeSource: 'user'
        }
      ],
      isRouteCoolingDown: () => false,
      markRouteFailure: (route, kind, reason, meta) => failures.push([route.model, kind, meta && meta.source]),
      markRouteSuccess: (route, meta) => successes.push([route.model, meta && meta.source]),
      maxRoutes: 4,
      routeTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      log: { log() {}, warn() {} }
    });

    assert.deepEqual(calls, ['broken-model', 'working-model']);
    assert.equal(result.intent, 'account_card');
    assert.equal(result.params.account, '51');
    assert.equal(result.route.model, 'working-model');
    assert.deepEqual(failures, [['broken-model', 'server_error', 'onec-ai-bridge']]);
    assert.deepEqual(successes, [['working-model', 'onec-ai-bridge']]);
  } finally {
    await close(provider.server);
  }
});

test('uses a custom route invoker for official provider clients', async () => {
  const called = [];
  const result = await recognizeWithRoutes({
    systemInstruction: 'Return a structured intent.',
    messages: [{ role: 'user', content: 'Найди документ' }]
  }, {
    resolveRoutes: () => [{
      engine: 'claude',
      provider: 'freemodel',
      providerName: 'FreeModel',
      baseUrl: 'http://not-used.invalid',
      apiKey: 'test-key',
      model: 'claude-opus-5',
      bridgeSource: 'topic'
    }],
    invokeRoute: async (route, request, directInvoker) => {
      called.push([route.engine, request.messages[0].content, typeof directInvoker]);
      return { text: JSON.stringify({ intent: 'search_documents', params: {} }) };
    },
    isRouteCoolingDown: () => false,
    markRouteFailure() {},
    markRouteSuccess() {},
    maxRoutes: 2,
    routeTimeoutMs: 5000,
    totalTimeoutMs: 10000,
    log: { log() {}, warn() {} }
  });

  assert.equal(result.intent, 'search_documents');
  assert.deepEqual(called, [['claude', 'Найди документ', 'function']]);
});

test('never exposes provider credentials in route diagnostics', () => {
  const value = sanitizeRoute({
    engine: 'claude',
    provider: 'freemodel',
    providerName: 'FreeModel',
    apiKey: 'secret-value-must-not-leak',
    proxyUrl: 'http://user:password@example.test:8080',
    model: 'claude-opus-5',
    label: 'FreeModel/claude-opus-5',
    bridgeSource: 'topic'
  });
  assert.equal(value.provider, 'FreeModel');
  assert.equal(value.model, 'claude-opus-5');
  assert.equal(Object.prototype.hasOwnProperty.call(value, 'apiKey'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(value, 'proxyUrl'), false);
  assert.doesNotMatch(JSON.stringify(value), /secret-value|password/);
});


test('max research selects the newest live Opus and GPT branches without fixed model names', () => {
  const routes = selectMaxResearchRoutes([
    { engine: 'claude', provider: 'p1', model: 'claude-opus-5', apiKey: 'a' },
    { engine: 'codex', provider: 'openai', model: 'gpt-5.5', apiKey: 'b' },
    { engine: 'claude', provider: 'p2', model: 'claude-opus-5.1', apiKey: 'c' },
    { engine: 'codex', provider: 'openai', model: 'gpt-5.6-sol', apiKey: 'd' },
    { engine: 'claude', provider: 'p3', model: 'claude-fable-6', apiKey: 'e' },
    { engine: 'codex', provider: 'openai', model: 'gemini-flash-latest', apiKey: 'f' }
  ], {
    maxRoutes: 8,
    hasCustomInvoker: true,
    isRouteCoolingDown: () => false
  });

  assert.deepEqual(routes.map((route) => route.model), [
    'claude-opus-5.1',
    'gpt-5.6-sol'
  ]);
});

test('default research invoker ignores auth-only and unsupported agent routes', () => {
  const routes = selectMaxResearchRoutes([
    { engine: 'codex', provider: 'openai', model: 'gpt-6.0', authMode: 'chatgpt' },
    { engine: 'codebuddy', provider: 'workbuddy', model: 'gpt-7.0-sol', apiKey: 'k' },
    { engine: 'codex', provider: 'gateway', model: 'gpt-5.6-sol', baseUrl: 'https://api.example.com', apiKey: 'k' },
    { engine: 'claude', provider: 'gateway', model: 'claude-opus-5.1', baseUrl: 'https://claude.example.com', apiKey: 'k' }
  ], {
    maxRoutes: 8,
    hasCustomInvoker: false,
    isRouteCoolingDown: () => false
  });

  assert.deepEqual(routes.map((route) => route.model), [
    'gpt-5.6-sol',
    'claude-opus-5.1'
  ]);
});

test('max research preserves live family priority and falls back across branches', async () => {
  const calls = [];
  const failures = [];
  const successes = [];
  const result = await researchWithRoutes({
    prompt: 'Проверь рынок и рассчитай безопасную ставку.',
    context: 'Работа в Якутии, привлечённая техника, отсрочка 90 дней.',
    requirements: ['Проверить рыночные ставки', 'Учесть стоимость денег'],
    completionCriteria: ['Есть источники', 'Допущения отделены от фактов'],
    maxSources: 8
  }, {
    resolveRoutes: () => [
      { engine: 'claude', provider: 'freemodel', providerName: 'FreeModel', model: 'claude-opus-5', apiKey: 'a' },
      { engine: 'codex', provider: 'openai', providerName: 'OpenAI', model: 'gpt-5.6-luna', apiKey: 'b' }
    ],
    invokeResearchRoute: async (route, request) => {
      calls.push([route.model, request.qualityProfile, request.reasoning, request.maxSources]);
      if (route.model.includes('opus')) {
        const error = new Error('temporary');
        error.httpStatus = 503;
        throw error;
      }
      return {
        answer: 'Проверенный вывод.',
        sources: [{ title: 'Источник', url: 'https://example.com/source', supportsClaim: 'Рыночная ставка' }],
        assumptions: ['Техника работает 10 часов в смену'],
        calculations: ['Ставка = затраты + риск + маржа'],
        limitations: []
      };
    },
    isRouteCoolingDown: () => false,
    markRouteFailure: (route, kind, reason, meta) => failures.push([route.model, kind, meta && meta.purpose]),
    markRouteSuccess: (route, meta) => successes.push([route.model, meta && meta.purpose]),
    maxRoutes: 4,
    routeTimeoutMs: 5000,
    totalTimeoutMs: 10000,
    log: { log() {}, warn() {} }
  });

  assert.deepEqual(calls, [
    ['claude-opus-5', 'max-research', 'max', 8],
    ['gpt-5.6-luna', 'max-research', 'max', 8]
  ]);
  assert.equal(result.answer, 'Проверенный вывод.');
  assert.equal(result.route.model, 'gpt-5.6-luna');
  assert.equal(result.qualityProfile, 'max-research');
  assert.deepEqual(failures, [['claude-opus-5', 'server_error', 'deep-research']]);
  assert.deepEqual(successes, [['gpt-5.6-luna', 'deep-research']]);
});

test('research result keeps safe public sources and drops unsafe links', () => {
  const result = parseResearchResult({
    answer: 'Вывод',
    sources: [
      { title: 'Нормальный источник', url: 'https://example.com/a', supportsClaim: 'Факт' },
      { title: 'Локальный файл', url: 'file:///etc/passwd' },
      { title: 'JavaScript', url: 'javascript:alert(1)' },
      { title: 'Loopback', url: 'http://127.0.0.1/admin' },
      { title: 'Private network', url: 'http://10.0.0.1/data' },
      { title: 'IPv6 loopback', url: 'http://[::1]/' },
      { title: 'Internal hostname', url: 'https://service.internal/report' },
      { title: 'Credentials in URL', url: 'https://user:password@example.com/private' }
    ],
    assumptions: ['Допущение'],
    calculations: ['1 + 1 = 2'],
    limitations: ['Нет точной ставки подрядчика']
  });

  assert.equal(result.answer, 'Вывод');
  assert.deepEqual(result.sources, [{
    title: 'Нормальный источник',
    url: 'https://example.com/a',
    publishedAt: '',
    accessedAt: '',
    supportsClaim: 'Факт'
  }]);
  assert.deepEqual(result.assumptions, ['Допущение']);
});


test('Claude Opus 5 research uses adaptive max effort and continues pause_turn', async () => {
  const requests = [];
  const pausedContent = [{
    type: 'server_tool_use',
    id: 'srvtoolu_1',
    name: 'web_search',
    input: { query: 'official source' }
  }, {
    type: 'web_search_tool_result',
    tool_use_id: 'srvtoolu_1',
    content: []
  }];
  const provider = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(body || '{}')
    });
    res.setHeader('Content-Type', 'application/json');
    if (requests.length === 1) {
      res.end(JSON.stringify({
        stop_reason: 'pause_turn',
        content: pausedContent
      }));
      return;
    }
    res.end(JSON.stringify({
      stop_reason: 'end_turn',
      content: [{
        type: 'text',
        text: JSON.stringify({
          answer: 'Проверенный вывод Claude.',
          sources: [{
            title: 'Официальный источник',
            url: 'https://example.com/official',
            supportsClaim: 'Подтверждает вывод'
          }],
          assumptions: [],
          calculations: [],
          limitations: []
        })
      }]
    }));
  });

  try {
    const response = await invokeResearchRoute({
      engine: 'claude',
      provider: 'anthropic',
      providerName: 'Anthropic',
      baseUrl: provider.baseUrl,
      apiKey: 'k',
      model: 'claude-opus-5'
    }, {
      prompt: 'Проверь актуальный официальный факт.',
      context: '',
      requirements: ['Использовать первичный источник'],
      completionCriteria: ['Вернуть источник'],
      maxSources: 8,
      timeoutMs: 5000
    });

    const result = parseResearchResult(response);
    assert.equal(result.answer, 'Проверенный вывод Claude.');
    assert.equal(result.sources[0].url, 'https://example.com/official');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, '/v1/messages');
    assert.equal(requests[0].headers['x-api-key'], 'k');
    assert.equal(requests[0].headers['anthropic-beta'], 'web-search-2025-03-05');
    assert.equal(requests[0].body.model, 'claude-opus-5');
    assert.equal(requests[0].body.max_tokens, 65536);
    assert.deepEqual(requests[0].body.thinking, { type: 'adaptive' });
    assert.deepEqual(requests[0].body.output_config, { effort: 'max' });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'temperature'), false);
    assert.deepEqual(requests[0].body.tools, [{
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: 12
    }]);
    assert.equal(requests[1].body.messages.length, 2);
    assert.equal(requests[1].body.messages[1].role, 'assistant');
    assert.deepEqual(requests[1].body.messages[1].content, pausedContent);
    assert.match(requests[0].body.system, /live web search/);
  } finally {
    await close(provider.server);
  }
});

test('older Claude research keeps manual thinking without temperature', async () => {
  let captured = null;
  const provider = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured = JSON.parse(body || '{}');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      stop_reason: 'end_turn',
      content: [{
        type: 'text',
        text: JSON.stringify({
          answer: 'Результат старой ветки.',
          sources: [],
          assumptions: [],
          calculations: [],
          limitations: []
        })
      }]
    }));
  });

  try {
    const response = await invokeResearchRoute({
      engine: 'claude',
      provider: 'anthropic',
      baseUrl: provider.baseUrl,
      apiKey: 'k',
      model: 'claude-opus-4-5-20251101'
    }, {
      prompt: 'Проверь факт.',
      maxSources: 4,
      timeoutMs: 5000
    });
    assert.equal(JSON.parse(response.text).answer, 'Результат старой ветки.');
    assert.equal(captured.max_tokens, 32768);
    assert.deepEqual(captured.thinking, {
      type: 'enabled',
      budget_tokens: 24000
    });
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'output_config'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'temperature'), false);
  } finally {
    await close(provider.server);
  }
});

test('GPT max research sends native web search and model-specific maximum reasoning', async () => {
  let captured = null;
  const provider = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured = JSON.parse(body || '{}');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      output_text: JSON.stringify({
        answer: 'Проверенный ответ.',
        sources: [{
          title: 'Официальный источник',
          url: 'https://example.com/official',
          publishedAt: '2026-07-01',
          accessedAt: '2026-07-31',
          supportsClaim: 'Подтверждает рыночный диапазон.'
        }],
        assumptions: [],
        calculations: ['Расчёт выполнен по полной себестоимости.'],
        limitations: []
      })
    }));
  });

  try {
    const result = await invokeResearchRoute({
      engine: 'codex',
      provider: 'openai',
      providerName: 'OpenAI',
      baseUrl: provider.baseUrl,
      wireApi: 'responses',
      apiKey: 'k',
      model: 'gpt-5.6-luna'
    }, {
      prompt: 'Проверь рынок и рассчитай ставку.',
      context: 'Работа в Якутии, отсрочка 90 дней.',
      requirements: ['Проверить рынок'],
      completionCriteria: ['Есть источники'],
      maxSources: 10,
      timeoutMs: 5000
    });

    assert.equal(JSON.parse(result.text).answer, 'Проверенный ответ.');
    assert.equal(captured.model, 'gpt-5.6-luna');
    assert.deepEqual(captured.tools, [{ type: 'web_search' }]);
    assert.equal(captured.reasoning.effort, 'max');
    assert.equal(captured.text.format.type, 'json_schema');
    assert.equal(captured.text.format.strict, true);
    assert.match(captured.instructions, /глубокое исследование/i);
    assert.match(captured.input[0].content[0].text, /отсрочка 90 дней/i);
  } finally {
    await close(provider.server);
  }
});
