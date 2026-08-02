'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');

const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');


const INTENTS = new Set([
  'print_invoice',
  'print_document',
  'search_documents',
  'trial_balance',
  'account_trial_balance',
  'account_card',
  'credit_obligations',
  'agent',
  'chat',
  'list_capabilities',
  'select_candidate',
  'get_print_forms',
  'change_format',
  'clarify',
  'unknown'
]);

const DEFAULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    intent: { type: 'string', enum: Array.from(INTENTS) },
    reply: { type: 'string' },
    clarification: { type: 'string' },
    params: { type: 'object', additionalProperties: true }
  },
  required: ['intent'],
  additionalProperties: false
});

function createOnecAiBridge(options = {}) {
  const host = String(options.host || '127.0.0.1');
  const port = positiveInt(options.port, 18088);
  const tokenFile = String(options.tokenFile || '');
  const maxBodyBytes = positiveInt(options.maxBodyBytes, 2 * 1024 * 1024);
  const maxConcurrent = positiveInt(options.maxConcurrent, 4);
  const maxRoutes = positiveInt(options.maxRoutes, 16);
  const routeTimeoutMs = positiveInt(options.routeTimeoutMs, 35000);
  const totalTimeoutMs = positiveInt(options.totalTimeoutMs, 90000);

  const researchRouteTimeoutMs = positiveInt(options.researchRouteTimeoutMs, 300000);
  const researchTotalTimeoutMs = positiveInt(options.researchTotalTimeoutMs, 600000);
  const resolveRoutes = typeof options.resolveRoutes === 'function' ? options.resolveRoutes : () => [];
  const isRouteCoolingDown = typeof options.isRouteCoolingDown === 'function'
    ? options.isRouteCoolingDown
    : () => false;
  const markRouteSuccess = typeof options.markRouteSuccess === 'function'
    ? options.markRouteSuccess
    : () => {};
  const markRouteFailure = typeof options.markRouteFailure === 'function'
    ? options.markRouteFailure
    : () => {};
  const routeInvoker = typeof options.invokeRoute === 'function'
    ? options.invokeRoute
    : invokeRoute;

  const customResearchInvoker = typeof options.invokeResearchRoute === 'function';
  const researchRouteInvoker = customResearchInvoker
    ? options.invokeResearchRoute
    : invokeResearchRoute;
  const log = options.log || console;
  let active = 0;
  let server = null;

  const handler = async (req, res) => {
    setSecurityHeaders(res);
    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(res, 200, { status: 'UP', active, capacity: maxConcurrent });
    }
    if (!authorized(req, tokenFile)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    if (req.method === 'GET' && req.url === '/v1/routes') {
      try {
        const routes = await Promise.resolve(resolveRoutes({ diagnostic: true }));
        return sendJson(res, 200, {
          routes: sanitizeRoutes((Array.isArray(routes) ? routes : []).map((route) => ({
            ...route,
            bridgeCoolingDown: isRouteCoolingDown(route)
          }))).slice(0, maxRoutes),
          updatedAt: new Date().toISOString()
        });
      } catch (error) {
        return sendJson(res, 503, { error: safeMessage(error) });
      }
    }
    const recognizeRequest = req.method === 'POST' && req.url === '/v1/recognize';
    const researchRequest = req.method === 'POST' && req.url === '/v1/research';
    if (!recognizeRequest && !researchRequest) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (active >= maxConcurrent) {
      res.setHeader('Retry-After', '1');
      return sendJson(res, 503, { error: 'bridge_busy' });
    }

    active += 1;
    try {
      const payload = await readJsonBody(req, maxBodyBytes);
      const result = researchRequest
        ? await researchWithRoutes(payload, {
            resolveRoutes,
            isRouteCoolingDown,
            markRouteSuccess,
            markRouteFailure,
            invokeResearchRoute: researchRouteInvoker,

            customResearchInvoker,
            maxRoutes,
            routeTimeoutMs: researchRouteTimeoutMs,
            totalTimeoutMs: researchTotalTimeoutMs,
            log
          })
        : await recognizeWithRoutes(payload, {
            resolveRoutes,
            isRouteCoolingDown,
            markRouteSuccess,
            markRouteFailure,
            invokeRoute: routeInvoker,
            maxRoutes,
            routeTimeoutMs,
            totalTimeoutMs,
            log
          });
      return sendJson(res, 200, result);
    } catch (error) {
      const status = error && error.statusCode ? error.statusCode : 503;
      return sendJson(res, status, {
        error: safeMessage(error),
        attempts: Array.isArray(error && error.attempts) ? error.attempts : []
      });
    } finally {
      active = Math.max(0, active - 1);
    }
  };

  return {
    get address() {
      return server && server.address();
    },
    async start() {
      if (server) return server.address();
      assertTokenFile(tokenFile);
      server = http.createServer(handler);
      server.keepAliveTimeout = 5000;
      server.headersTimeout = 10000;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      log.log(`1C AI fallback bridge listening on ${host}:${port}`);
      return server.address();
    },
    async close() {
      if (!server) return;
      const current = server;
      server = null;
      await new Promise((resolve) => current.close(() => resolve()));
    }
  };
}

async function recognizeWithRoutes(payload, options) {
  const systemInstruction = requireText(payload && payload.systemInstruction, 'systemInstruction', 500000);
  const messages = normalizeMessages(payload && payload.messages);
  const schema = normalizeSchema(payload && payload.responseSchema);
  const startedAt = Date.now();
  const deadline = startedAt + options.totalTimeoutMs;
  const requestContext = {
    topicKey: String(payload && payload.topicKey || ''),
    userId: String(payload && payload.userId || ''),
    requestId: String(payload && payload.requestId || ''),
    messages,
    systemInstruction
  };
  const resolved = await Promise.resolve(options.resolveRoutes(requestContext));
  const routes = dedupeRoutes(Array.isArray(resolved) ? resolved : [])
    .filter((route) => route && !route.unavailable)
    .filter((route) => !options.isRouteCoolingDown(route))
    .filter((route) => routeCallable(route, typeof options.invokeRoute === 'function'))
    .slice(0, options.maxRoutes);
  if (!routes.length) {
    const error = new Error('В системе бота нет доступных HTTP-маршрутов для fallback.');
    error.statusCode = 503;
    throw error;
  }

  const attempts = [];
  for (const route of routes) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeoutMs = Math.max(1000, Math.min(options.routeTimeoutMs, remaining));
    const publicRoute = sanitizeRoute(route);
    try {
      const response = await (typeof options.invokeRoute === 'function' ? options.invokeRoute : invokeRoute)(route, {
        systemInstruction,
        messages,
        schema,
        timeoutMs
      }, invokeRoute);
      const recognition = parseRecognition(response.text);
      options.markRouteSuccess(route, { source: 'onec-ai-bridge', purpose: 'structured-recognition' });
      options.log.log(
        `1C AI bridge success provider=${publicRoute.provider} model=${publicRoute.model} source=${publicRoute.source || 'bot'}`
      );
      return {
        ...recognition,
        route: publicRoute,
        elapsedMs: Date.now() - startedAt
      };
    } catch (error) {
      const classification = classifyFailure(error);
      attempts.push({
        route: publicRoute,
        status: Number(error && error.httpStatus || 0) || undefined,
        kind: classification,
        error: safeMessage(error)
      });
      try {
        options.markRouteFailure(route, classification, safeMessage(error), { source: 'onec-ai-bridge', purpose: 'structured-recognition' });
      } catch (_) {}
      options.log.warn(
        `1C AI bridge route failed provider=${publicRoute.provider} model=${publicRoute.model} kind=${classification}: ${safeMessage(error)}`
      );
    }
  }

  const error = new Error('Все актуальные маршруты бота для fallback временно недоступны.');
  error.statusCode = 503;
  error.attempts = attempts;
  throw error;
}

async function researchWithRoutes(payload, options) {
  const prompt = requireText(payload && payload.prompt, 'prompt', 500000);
  const context = optionalText(payload && payload.context, 500000);
  const requirements = normalizeTextList(payload && payload.requirements, 32, 1000);
  const completionCriteria = normalizeTextList(payload && payload.completionCriteria, 32, 1000);
  const maxSources = Math.max(3, Math.min(positiveInt(payload && payload.maxSources, 12), 30));
  const startedAt = Date.now();
  const deadline = startedAt + options.totalTimeoutMs;
  const requestContext = {
    topicKey: String(payload && payload.topicKey || ''),
    userId: String(payload && payload.userId || ''),
    requestId: String(payload && payload.requestId || ''),
    purpose: 'deep-research',
    qualityProfile: 'max-research',
    prompt,
    context
  };
  const resolved = await Promise.resolve(options.resolveRoutes(requestContext));
  const customResearchInvoker = options.customResearchInvoker === undefined
    ? typeof options.invokeResearchRoute === 'function'
    : Boolean(options.customResearchInvoker);
  const routes = selectMaxResearchRoutes(Array.isArray(resolved) ? resolved : [], {
    maxRoutes: options.maxRoutes,
    isRouteCoolingDown: options.isRouteCoolingDown,
    hasCustomInvoker: customResearchInvoker
  });
  if (!routes.length) {
    const error = new Error('В системе бота нет доступной максимальной модели ветки Opus или GPT для исследования.');
    error.statusCode = 503;
    throw error;
  }
  if (typeof options.invokeResearchRoute !== 'function') {
    const error = new Error('Исполнитель глубокого исследования не подключён к bridge.');
    error.statusCode = 503;
    throw error;
  }

  const attempts = [];
  for (const route of routes) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeoutMs = Math.max(1000, Math.min(options.routeTimeoutMs, remaining));
    const publicRoute = sanitizeRoute(route);
    try {
      const response = await options.invokeResearchRoute(route, {
        purpose: 'deep-research',
        qualityProfile: 'max-research',
        reasoning: 'max',
        prompt,
        context,
        requirements,
        completionCriteria,
        maxSources,
        timeoutMs
      });
      const research = parseResearchResult(response);
      options.markRouteSuccess(route, { source: 'onec-ai-bridge', purpose: 'deep-research' });
      options.log.log(
        `1C AI bridge research success provider=${publicRoute.provider} model=${publicRoute.model} source=${publicRoute.source || 'bot'}`
      );
      return {
        ...research,
        route: publicRoute,
        qualityProfile: 'max-research',
        elapsedMs: Date.now() - startedAt
      };
    } catch (error) {
      const classification = classifyFailure(error);
      attempts.push({
        route: publicRoute,
        status: Number(error && error.httpStatus || 0) || undefined,
        kind: classification,
        error: safeMessage(error)
      });
      try {
        options.markRouteFailure(route, classification, safeMessage(error), {
          source: 'onec-ai-bridge',
          purpose: 'deep-research'
        });
      } catch (_) {}
      options.log.warn(
        `1C AI bridge research route failed provider=${publicRoute.provider} model=${publicRoute.model} kind=${classification}: ${safeMessage(error)}`
      );
    }
  }

  const error = new Error('Все максимальные маршруты Opus/GPT для глубокого исследования временно недоступны.');
  error.statusCode = 503;
  error.attempts = attempts;
  throw error;
}

function selectMaxResearchRoutes(routes, options = {}) {
  const maximum = positiveInt(options.maxRoutes, 16);
  const hasCustomInvoker = Boolean(options.hasCustomInvoker);
  const isCooling = typeof options.isRouteCoolingDown === 'function'
    ? options.isRouteCoolingDown
    : () => false;
  const available = dedupeRoutes(Array.isArray(routes) ? routes : [])
    .filter((route) => route && !route.unavailable)
    .filter((route) => !isCooling(route))
    .filter((route) => researchFamily(route))
    .filter((route) => researchRouteCallable(route, hasCustomInvoker));

  const familyOrder = [];
  const groups = new Map();
  for (let index = 0; index < available.length; index += 1) {
    const route = available[index];
    const family = researchFamily(route);
    if (!groups.has(family)) {
      groups.set(family, []);
      familyOrder.push(family);
    }
    groups.get(family).push({ route, index });
  }

  const selected = [];
  for (const family of familyOrder) {
    const entries = groups.get(family) || [];
    if (!entries.length) continue;
    const best = entries.reduce((winner, candidate) =>
      compareResearchModels(candidate.route, winner.route) < 0 ? candidate : winner);
    const bestModel = normalizedResearchModel(best.route);
    entries
      .filter((entry) => normalizedResearchModel(entry.route) === bestModel)
      .sort((left, right) => left.index - right.index)
      .forEach((entry) => selected.push(entry.route));
  }
  return selected.slice(0, maximum);
}

function compareResearchModels(left, right) {
  const a = researchVersionVector(left && (left.displayModel || left.model));
  const b = researchVersionVector(right && (right.displayModel || right.model));
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (b[index] || 0) - (a[index] || 0);
    if (diff) return diff;
  }
  const aLatest = /latest/i.test(String(left && (left.displayModel || left.model) || '')) ? 1 : 0;
  const bLatest = /latest/i.test(String(right && (right.displayModel || right.model) || '')) ? 1 : 0;
  return bLatest - aLatest;
}

function researchVersionVector(value) {
  return (String(value || '').match(/\d+/g) || []).slice(0, 6).map((item) => Number(item) || 0);
}

function normalizedResearchModel(route) {
  return String(route && (route.displayModel || route.model) || '').trim().toLowerCase();
}

function researchFamily(route) {
  const model = normalizedResearchModel(route);
  if (model.includes('opus')) return 'opus';
  if (/(^|[/:])gpt[-_.]/.test(model) || model.startsWith('gpt-')) return 'gpt';
  return '';
}

function researchRouteCallable(route, hasCustomInvoker) {
  if (!route || !route.model) return false;
  const engine = String(route.engine || 'codex').toLowerCase();
  if (!['codex', 'claude'].includes(engine)) return false;
  if (hasCustomInvoker) return true;
  return Boolean(route.baseUrl && route.apiKey);
}

function parseResearchResult(response) {
  let value = response;
  if (response && typeof response === 'object' && typeof response.text === 'string') {
    const raw = stripFence(response.text);
    try { value = JSON.parse(raw); }
    catch (_) { value = { answer: raw }; }
  }
  if (!value || typeof value !== 'object') value = { answer: String(value || '') };
  const answer = requireText(value.answer, 'research_answer', 500000);
  return {
    answer,
    sources: sanitizeResearchSources(value.sources),
    assumptions: normalizeTextList(value.assumptions, 32, 2000),
    calculations: normalizeTextList(value.calculations, 32, 4000),
    limitations: normalizeTextList(value.limitations, 32, 2000)
  };
}

function sanitizeResearchSources(values) {
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (!value || typeof value !== 'object' || result.length >= 30) continue;
    const url = safePublicResearchUrl(value.url);
    if (!url) continue;
    result.push({
      title: safeText(value.title || '', 500),
      url,
      publishedAt: safeText(value.publishedAt || '', 80),
      accessedAt: safeText(value.accessedAt || '', 80),
      supportsClaim: safeText(value.supportsClaim || '', 1000)
    });
  }
  return result;
}

function safePublicResearchUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 2048) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (parsed.username || parsed.password) return '';
  const hostname = String(parsed.hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!hostname || isPrivateResearchHostname(hostname)) return '';
  return parsed.href;
}

function isPrivateResearchHostname(hostname) {
  if (hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname.endsWith('.local')
      || hostname.endsWith('.internal')
      || hostname.endsWith('.lan')
      || hostname.endsWith('.home')
      || hostname.endsWith('.test')
      || hostname.endsWith('.invalid')) return true;
  const version = net.isIP(hostname);
  if (version === 4) return isPrivateIpv4(hostname);
  if (version === 6) return isPrivateIpv6(hostname);
  return false;
}

function isPrivateIpv4(hostname) {
  const octets = hostname.split('.').map((item) => Number(item));
  if (octets.length !== 4 || octets.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) {
    return true;
  }
  const [a, b] = octets;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}

function isPrivateIpv6(hostname) {
  const normalized = hostname.split('%')[0].toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(normalized)) return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    return net.isIP(mapped) === 4 && isPrivateIpv4(mapped);
  }
  return false;
}

function normalizeTextList(values, maximum, maxLength) {
  if (!Array.isArray(values)) return [];
  return values
    .map((value) => safeText(value, maxLength).trim())
    .filter(Boolean)
    .slice(0, maximum);
}

function optionalText(value, maxLength) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length > maxLength) {
    const error = new Error('context_too_long');
    error.statusCode = 413;
    throw error;
  }
  return text;
}

function routeCallable(route, hasCustomInvoker = false) {
  if (!route || !route.model) return false;
  const engine = String(route.engine || 'codex').toLowerCase();
  if (hasCustomInvoker && (engine === 'codex' || engine === 'claude')) return true;
  return Boolean(route.baseUrl && route.apiKey && (engine === 'codex' || engine === 'claude'));
}

async function invokeResearchRoute(route, request) {
  const engine = String(route && route.engine || 'codex').toLowerCase();
  if (engine === 'claude') return invokeClaudeResearchRoute(route, request);
  if (engine === 'codex') return invokeOpenAiResearchRoute(route, request);
  const error = new Error(`Research is not supported by engine ${engine || 'unknown'}.`);
  error.httpStatus = 422;
  throw error;
}

async function invokeClaudeResearchRoute(route, request) {
  const url = appendApiPath(route.baseUrl, 'messages');
  const maxUses = Math.max(3, Math.min(Number(request.maxSources || 12) + 4, 40));
  const reasoning = claudeResearchReasoning(route);
  const basePayload = {
    model: route.model,
    max_tokens: reasoning.maxTokens,
    system: researchSystemInstruction(request),
    tools: [{
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: maxUses
    }],
    thinking: reasoning.thinking
  };
  if (reasoning.outputConfig) basePayload.output_config = reasoning.outputConfig;
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'web-search-2025-03-05'
  };
  if (route.customHeaderName) headers[String(route.customHeaderName)] = route.apiKey;
  else if (String(route.authMode || '').toLowerCase() === 'auth_token') {
    headers.Authorization = `Bearer ${route.apiKey}`;
  } else {
    headers['x-api-key'] = route.apiKey;
  }

  const deadline = Date.now() + Math.max(1000, Number(request.timeoutMs || 300000));
  let messages = [{ role: 'user', content: researchUserPrompt(request) }];
  for (let continuation = 0; continuation < 4; continuation += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const error = new Error('Anthropic web research exceeded its route timeout.');
      error.network = true;
      throw error;
    }
    const response = await curlJson({
      url,
      payload: { ...basePayload, messages },
      headers,
      proxyUrl: route.sanitizerProxyHeader ? '' : route.proxyUrl,
      timeoutMs: Math.max(1000, remaining)
    });
    const body = response.body || {};
    if (body.stop_reason !== 'pause_turn') return { text: claudeText(body) };
    const content = Array.isArray(body.content) ? body.content : [];
    if (!content.length) {
      const error = new Error('Anthropic returned pause_turn without continuation content.');
      error.httpStatus = 502;
      throw error;
    }
    messages = [...messages, { role: 'assistant', content }];
  }
  const error = new Error('Anthropic web research exceeded the continuation limit.');
  error.httpStatus = 503;
  throw error;
}

function claudeResearchReasoning(route) {
  if (claudeSupportsAdaptiveThinking(route)) {
    return {
      maxTokens: 65536,
      thinking: { type: 'adaptive' },
      outputConfig: { effort: 'max' }
    };
  }
  return {
    maxTokens: 32768,
    thinking: { type: 'enabled', budget_tokens: 24000 },
    outputConfig: null
  };
}

function claudeSupportsAdaptiveThinking(route) {
  const model = normalizedResearchModel(route);
  const familyFirst = model.match(/(?:claude[-_.:/]*)?(?:opus|sonnet|haiku|fable|mythos)[-_.]?(\d+)(?:[-_.](\d+))?/i);
  const versionFirst = model.match(/claude[-_.]?(\d+)(?:[-_.](\d+))?[-_.](?:opus|sonnet|haiku)/i);
  const match = familyFirst || versionFirst;
  if (!match) return true;
  const major = Number(match[1]) || 0;
  const rawMinor = Number(match[2]) || 0;
  const minor = rawMinor >= 100 ? 0 : rawMinor;
  return major > 4 || (major === 4 && minor >= 6);
}
async function invokeOpenAiResearchRoute(route, request) {
  const wireApi = String(route.wireApi || 'responses').toLowerCase();
  if (wireApi !== 'responses') {
    const error = new Error('GPT research route does not expose the Responses web-search API.');
    error.httpStatus = 422;
    throw error;
  }
  const url = appendApiPath(route.baseUrl, 'responses');
  const effort = researchReasoningEffort(route);
  const payload = {
    model: route.model,
    instructions: researchSystemInstruction(request),
    input: [{
      role: 'user',
      content: [{ type: 'input_text', text: researchUserPrompt(request) }]
    }],
    max_output_tokens: 32768,
    reasoning: { effort },
    tools: [{ type: 'web_search' }],
    tool_choice: 'auto',
    text: {
      format: {
        type: 'json_schema',
        name: 'onec_deep_research',
        strict: true,
        schema: researchResultSchema()
      }
    }
  };
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${route.apiKey}`
  };
  if (route.sanitizerProxyHeader && route.proxyUrl) {
    headers[String(route.sanitizerProxyHeader)] = route.proxyUrl;
  }
  if (route.sanitizerUpstreamHeader && route.freeModelUpstreamId) {
    headers[String(route.sanitizerUpstreamHeader)] = route.freeModelUpstreamId;
  }
  const response = await curlJson({
    url,
    payload,
    headers,
    proxyUrl: route.sanitizerProxyHeader ? '' : route.proxyUrl,
    timeoutMs: request.timeoutMs
  });
  return { text: responsesText(response.body) };
}

function researchSystemInstruction(request) {
  const requirements = normalizeTextList(request && request.requirements, 32, 1000);
  const criteria = normalizeTextList(request && request.completionCriteria, 32, 1000);
  return [
    'Ты — ведущий аналитик компании. Выполни глубокое исследование, а не быстрый ответ из памяти.',
    'Обязательно используй live web search и открывай первичные либо максимально авторитетные источники.',
    'Важные цифры проверяй минимум по двум независимым источникам, когда это возможно.',
    'Отделяй проверенные факты, расчётные допущения и собственные выводы.',
    'Не выдумывай цены, нормы, даты, характеристики и требования. При нехватке данных прямо укажи ограничение.',
    'Для финансового решения покажи формулу, диапазон и чувствительность к ключевым допущениям.',
    'Не включай конфиденциальный внутренний контекст, реквизиты, имена клиентов и текст внутренних документов в поисковые запросы.',
    'Пиши итог на русском языке, практично и подробно.',
    `Проверь следующие аспекты: ${requirements.length ? requirements.join('; ') : 'определи полный перечень самостоятельно'}.`,
    `Критерии готовности: ${criteria.length ? criteria.join('; ') : 'источники, расчёты, допущения, риски и практический вывод'}.`,
    `Используй до ${Math.max(3, Math.min(Number(request && request.maxSources || 12), 30))} релевантных источников.`,
    'Верни только JSON по заданной схеме. Для каждого источника укажи URL и какое утверждение он подтверждает.'
  ].join('\n');
}

function researchUserPrompt(request) {
  const context = String(request && request.context || '').trim();
  return [
    'ЗАПРОС:',
    String(request && request.prompt || ''),
    '',
    'ВНУТРЕННИЙ КОНТЕКСТ ДЛЯ АНАЛИЗА (не публиковать и не копировать в поисковые запросы):',
    context || '(нет дополнительного внутреннего контекста)'
  ].join('\n');
}

function researchReasoningEffort(route) {
  const declared = String(route && (route.effort || route.reasoning) || '').trim().toLowerCase();
  if (declared === 'ultra' || declared === 'max') return declared;
  return 'max';
}

function researchResultSchema() {
  return {
    type: 'object',
    properties: {
      answer: { type: 'string' },
      sources: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            url: { type: 'string' },
            publishedAt: { type: 'string' },
            accessedAt: { type: 'string' },
            supportsClaim: { type: 'string' }
          },
          required: ['title', 'url', 'publishedAt', 'accessedAt', 'supportsClaim'],
          additionalProperties: false
        }
      },
      assumptions: { type: 'array', items: { type: 'string' } },
      calculations: { type: 'array', items: { type: 'string' } },
      limitations: { type: 'array', items: { type: 'string' } }
    },
    required: ['answer', 'sources', 'assumptions', 'calculations', 'limitations'],
    additionalProperties: false
  };
}

async function invokeRoute(route, request) {
  const engine = String(route.engine || 'codex').toLowerCase();
  if (engine === 'claude') return invokeClaudeRoute(route, request);
  return invokeOpenAiRoute(route, request);
}

async function invokeClaudeRoute(route, request) {
  const url = appendApiPath(route.baseUrl, 'messages');
  const system = `${request.systemInstruction}\n\n${jsonOnlyInstruction(request.schema)}`;
  const payload = {
    model: route.model,
    max_tokens: 4096,
    temperature: 0,
    system,
    messages: request.messages.map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content
    }))
  };
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01'
  };
  if (route.customHeaderName) headers[String(route.customHeaderName)] = route.apiKey;
  else if (String(route.authMode || '').toLowerCase() === 'auth_token') {
    headers.Authorization = `Bearer ${route.apiKey}`;
  } else {
    headers['x-api-key'] = route.apiKey;
  }
  const response = await curlJson({
    url,
    payload,
    headers,
    proxyUrl: route.sanitizerProxyHeader ? '' : route.proxyUrl,
    timeoutMs: request.timeoutMs
  });
  return { text: claudeText(response.body) };
}

async function invokeOpenAiRoute(route, request) {
  const wireApi = String(route.wireApi || 'chat').toLowerCase();
  const responsesApi = wireApi === 'responses';
  const url = appendApiPath(route.baseUrl, responsesApi ? 'responses' : 'chat/completions');
  const schema = request.schema;
  const payload = responsesApi
    ? {
        model: route.model,
        instructions: request.systemInstruction,
        input: request.messages.map((message) => ({
          role: message.role === 'assistant' ? 'assistant' : 'user',
          content: [{ type: 'input_text', text: message.content }]
        })),
        max_output_tokens: 4096,
        text: {
          format: {
            type: 'json_schema',
            name: 'onec_assistant_recognition',
            strict: true,
            schema
          }
        }
      }
    : {
        model: route.model,
        temperature: 0,
        stream: false,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: request.systemInstruction },
          ...request.messages.map((message) => ({
            role: message.role === 'assistant' ? 'assistant' : 'user',
            content: message.content
          }))
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'onec_assistant_recognition',
            strict: true,
            schema
          }
        }
      };
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${route.apiKey}`
  };
  if (route.sanitizerProxyHeader && route.proxyUrl) {
    headers['X-FreeModel-Egress-Proxy'] = route.proxyUrl;
  }
  const response = await curlJson({
    url,
    payload,
    headers,
    proxyUrl: route.sanitizerProxyHeader ? '' : route.proxyUrl,
    timeoutMs: request.timeoutMs
  });
  return { text: responsesApi ? responsesText(response.body) : chatText(response.body) };
}

function curlJson({ url, payload, headers, proxyUrl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onec-ai-bridge-'));
    const bodyFile = path.join(tempDir, 'request.json');
    const configFile = path.join(tempDir, 'curl.conf');
    try {
      fs.chmodSync(tempDir, 0o700);
      fs.writeFileSync(bodyFile, JSON.stringify(payload), { mode: 0o600 });
      const config = [
        'silent',
        'show-error',
        'location',
        `connect-timeout = "${Math.max(1, Math.ceil(Math.min(timeoutMs, 10000) / 1000))}"`,
        `max-time = "${Math.max(1, Math.ceil(timeoutMs / 1000))}"`,
        'request = "POST"',
        `url = "${curlEscape(url)}"`,
        `data-binary = "@${curlEscape(bodyFile)}"`,
        'write-out = "\\n__ONEC_HTTP_STATUS__:%{http_code}"'
      ];
      for (const [name, value] of Object.entries(headers || {})) {
        config.push(`header = "${curlEscape(`${name}: ${value}`)}"`);
      }
      if (proxyUrl) config.push(`proxy = "${curlEscape(proxyUrl)}"`);
      fs.writeFileSync(configFile, `${config.join('\n')}\n`, { mode: 0o600 });
    } catch (error) {
      cleanupTemp(tempDir);
      reject(error);
      return;
    }

    const child = spawn('/usr/bin/curl', ['--config', configFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: minimalEnv()
    });
    let stdout = '';
    let stderr = '';
    const maxBytes = 8 * 1024 * 1024;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs + 1500);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 128000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      cleanupTemp(tempDir);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanupTemp(tempDir);
      if (code !== 0) {
        const error = new Error(`curl exit ${code}: ${safeText(stderr || stdout, 700)}`);
        error.network = true;
        reject(error);
        return;
      }
      const marker = '\n__ONEC_HTTP_STATUS__:';
      const index = stdout.lastIndexOf(marker);
      const bodyText = index >= 0 ? stdout.slice(0, index) : stdout;
      const status = index >= 0 ? Number(stdout.slice(index + marker.length).trim()) : 0;
      let body;
      try {
        body = bodyText ? JSON.parse(bodyText) : {};
      } catch (parseError) {
        const error = new Error(`Провайдер вернул не-JSON: ${safeText(bodyText, 700)}`);
        error.httpStatus = status;
        reject(error);
        return;
      }
      if (status < 200 || status >= 300) {
        const error = new Error(providerErrorText(body, status));
        error.httpStatus = status;
        error.responseBody = body;
        reject(error);
        return;
      }
      resolve({ status, body });
    });
  });
}

function parseRecognition(raw) {
  const text = stripFence(String(raw || '').trim());
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text;
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    throw new Error(`Модель не вернула допустимый JSON: ${safeText(text, 700)}`);
  }
  const intent = String(parsed && parsed.intent || '').trim().toLowerCase();
  if (!INTENTS.has(intent)) throw new Error(`Неизвестный intent в ответе модели: ${safeText(intent, 80)}`);
  const params = parsed && parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
    ? parsed.params
    : {};
  const reply = parsed && parsed.reply != null
    ? String(parsed.reply)
    : null;
  const clarification = parsed && parsed.clarification != null
    ? String(parsed.clarification)
    : null;
  return { intent, params, reply, clarification };
}

function chatText(body) {
  const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((item) => item && (item.text || item.content) || '').join('');
  throw new Error('OpenAI-compatible provider returned an empty response.');
}

function responsesText(body) {
  if (typeof (body && body.output_text) === 'string') return body.output_text;
  const parts = [];
  for (const item of Array.isArray(body && body.output) ? body.output : []) {
    for (const content of Array.isArray(item && item.content) ? item.content : []) {
      if (typeof content.text === 'string') parts.push(content.text);
      else if (typeof content.output_text === 'string') parts.push(content.output_text);
    }
  }
  if (parts.length) return parts.join('');
  throw new Error('Responses provider returned an empty response.');
}

function claudeText(body) {
  const parts = [];
  for (const item of Array.isArray(body && body.content) ? body.content : []) {
    if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
  }
  if (parts.length) return parts.join('');
  throw new Error('Anthropic-compatible provider returned an empty response.');
}

function normalizeMessages(messages) {
  const result = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || !message.content) continue;
    const role = String(message.role || '').toLowerCase() === 'assistant' ? 'assistant' : 'user';
    result.push({ role, content: requireText(message.content, 'message.content', 500000) });
  }
  if (!result.length) result.push({ role: 'user', content: '(пустой запрос)' });
  return result.slice(-80);
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return DEFAULT_SCHEMA;
  return schema;
}

function jsonOnlyInstruction(schema) {
  return `Return exactly one JSON object, without Markdown fences or commentary. It must satisfy this JSON Schema: ${JSON.stringify(schema)}`;
}

function appendApiPath(baseUrl, suffix) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Route base URL is empty.');
  if (/\/v1$/i.test(base)) return `${base}/${suffix}`;
  return `${base}/v1/${suffix}`;
}

function classifyFailure(error) {
  const status = Number(error && error.httpStatus || 0);
  if (status === 401) return 'invalid';
  if (status === 403) return 'model_unavailable';
  if (status === 402) return 'dead';
  if (status === 405 || status === 409 || status === 415 || status === 422) return 'route_incompatible';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server_error';
  if (error && error.network) return 'proxy_error';
  return 'error';
}

function sanitizeRoutes(routes) {
  return dedupeRoutes(Array.isArray(routes) ? routes : []).map(sanitizeRoute);
}

function sanitizeRoute(route) {
  return {
    provider: String(route && (route.providerName || route.provider) || 'unknown'),
    model: String(route && (route.displayModel || route.model) || ''),
    label: safeText(route && route.label || '', 180),
    engine: String(route && route.engine || 'codex'),
    source: String(route && route.bridgeSource || ''),
    preference: safeText(route && route.preference || '', 180),
    coolingDown: Boolean(route && route.bridgeCoolingDown)
  };
}

function dedupeRoutes(routes) {
  const seen = new Set();
  const result = [];
  for (const route of routes) {
    if (!route) continue;
    const keyTail = String(route.apiKey || '').slice(-12);
    const key = [route.engine, route.provider, route.baseUrl, route.model, keyTail, route.proxyUrl].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(route);
  }
  return result;
}

function authorized(req, tokenFile) {
  let expected;
  try {
    expected = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch (_) {
    return false;
  }
  const value = String(req.headers.authorization || '');
  const actual = value.startsWith('Bearer ') ? value.slice(7).trim() : '';
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function assertTokenFile(tokenFile) {
  if (!tokenFile) throw new Error('ONEC AI bridge token file is not configured.');
  const stat = fs.statSync(tokenFile);
  if (!stat.isFile()) throw new Error('ONEC AI bridge token path is not a file.');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (token.length < 32) throw new Error('ONEC AI bridge token is too short.');
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error('request_too_large');
        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (_) {
        const error = new Error('invalid_json');
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function requireText(value, field, maxLength) {
  const text = String(value || '').trim();
  if (!text) {
    const error = new Error(`${field}_required`);
    error.statusCode = 400;
    throw error;
  }
  if (text.length > maxLength) {
    const error = new Error(`${field}_too_long`);
    error.statusCode = 413;
    throw error;
  }
  return text;
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.end(body);
}

function setSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function providerErrorText(body, status) {
  const message = body && body.error && (body.error.message || body.error.error)
    || body && (body.message || body.error)
    || `HTTP ${status}`;
  return `Provider HTTP ${status}: ${safeText(typeof message === 'string' ? message : JSON.stringify(message), 700)}`;
}

function stripFence(text) {
  let result = String(text || '').trim();
  if (!result.startsWith('```')) return result;
  const firstNewline = result.indexOf('\n');
  result = firstNewline >= 0 ? result.slice(firstNewline + 1) : result.slice(3);
  const end = result.lastIndexOf('```');
  return (end >= 0 ? result.slice(0, end) : result).trim();
}

function curlEscape(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r|\n/g, ' ');
}

function cleanupTemp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function minimalEnv() {
  return {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: process.env.HOME || '/root',
    LANG: process.env.LANG || 'C.UTF-8',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost'
  };
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function safeText(value, maxLength) {
  return String(value == null ? '' : value)
    .replace(/(?:sk|fe|wf|AIza)[-_A-Za-z0-9.]{12,}/g, '[REDACTED]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[REDACTED]@')
    .slice(0, maxLength);
}

function safeMessage(error) {
  return safeText(error && error.message || error || 'unknown_error', 700);
}

module.exports = {
  DEFAULT_SCHEMA,
  classifyFailure,
  createOnecAiBridge,
  invokeResearchRoute,
  parseRecognition,
  parseResearchResult,
  recognizeWithRoutes,
  researchWithRoutes,
  sanitizeRoute,
  selectMaxResearchRoutes
};
