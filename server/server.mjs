import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVoiceHandlers, getVoiceAgent } from './voice.mjs';
import { getQuotaStatus, maybeRecordFromError } from './quota.mjs';

const serviceDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(serviceDir, '..');
const publicRoot = resolve(projectRoot, 'public');

loadEnv(resolve(projectRoot, '.env'));
loadEnv(resolve(serviceDir, '.env'));

const config = {
  host: process.env.LLM_POOL_HOST || '127.0.0.1',
  port: numberFromEnv('LLM_POOL_PORT', numberFromEnv('PORT', 8787)),
  openRouterApiKey: normalizeSecret(process.env.OPENROUTER_API_KEY || ''),
  openRouterBaseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  openRouterSiteUrl: process.env.OPENROUTER_SITE_URL || 'https://antonov-ai.ru',
  openRouterSiteTitle: process.env.OPENROUTER_SITE_TITLE || 'antonov-ai.ru LLM Pool',
  preferredModel: process.env.OPENROUTER_MODEL || '',
  defaultModel: process.env.LLM_POOL_DEFAULT_MODEL || 'openai/gpt-oss-120b:free',
  fallbackModel: process.env.OPENROUTER_FALLBACK_MODEL || 'openrouter/free',
  rankingUrl: process.env.LLM_POOL_RANKING_URL || 'https://shir-man.com/api/free-llm/top-models',
  rankingTimeoutMs: numberFromEnv('LLM_POOL_RANKING_TIMEOUT_MS', 9000),
  rateLimitWindowMs: numberFromEnv('LLM_POOL_RATE_WINDOW_MS', 5 * 60 * 1000),
  rateLimitRequests: numberFromEnv('LLM_POOL_RATE_LIMIT', 20)
};

const rateState = new Map();
let rankingCache = {
  data: null,
  fetchedAt: 0,
  error: null
};

let _voiceHandlers = null;
function getVoiceHandlers() {
  if (_voiceHandlers) return _voiceHandlers;
  _voiceHandlers = createVoiceHandlers({
    config,
    getActiveRoute,
    summarizeRanking,
    checkRateLimit,
    readJsonBody
  });
  return _voiceHandlers;
}

const server = createServer(async (request, response) => {
  const startedAt = Date.now();

  try {
    setBaseHeaders(response);

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);

    if (url.pathname.startsWith('/api/')) {
      await handleApi(request, response, url, startedAt);
      return;
    }

    await serveStatic(response, url.pathname);
  } catch (error) {
    respondError(response, error);
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[llm-pool] listening on http://${config.host}:${config.port}`);
  console.log(`[llm-pool] openrouter key configured: ${Boolean(config.openRouterApiKey)}`);
});

async function handleApi(request, response, url, startedAt) {
  if (request.method === 'GET' && url.pathname === '/api/llm-pool/health') {
    const route = getCachedRoute();
    respondJson(response, 200, {
      ok: true,
      service: 'llm-pool',
      agent: getVoiceAgent().id,
      keyConfigured: Boolean(config.openRouterApiKey),
      model: route.primaryModel,
      fallbackModel: route.fallbackModel,
      rankingUpdatedAt: route.ranking?.updatedAt || null
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/llm-pool/quota') {
    respondJson(response, 200, getQuotaStatus());
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/agents/voice/status') {
    await getVoiceHandlers().handleStatus(request, response);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/agents/voice/transcribe') {
    await getVoiceHandlers().handleTranscribe(request, response, startedAt);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/agents/voice/turn') {
    await getVoiceHandlers().handleTurn(request, response, startedAt);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/agents/voice/tts') {
    await getVoiceHandlers().handleTts(request, response, startedAt);
    return;
  }

  throw httpError(404, 'API route not found', 'not_found');
}

async function getActiveRoute() {
  const ranking = await getRanking();
  const primaryModel = config.preferredModel || ranking?.models?.[0]?.id || config.defaultModel;

  return {
    primaryModel,
    fallbackModel: config.fallbackModel,
    source: config.preferredModel ? 'env' : ranking?.models?.[0]?.id ? 'ranking' : 'default',
    ranking
  };
}

function getCachedRoute() {
  const ranking = rankingCache.data;
  return {
    primaryModel: config.preferredModel || ranking?.models?.[0]?.id || config.defaultModel,
    fallbackModel: config.fallbackModel,
    source: config.preferredModel ? 'env' : ranking?.models?.[0]?.id ? 'ranking-cache' : 'default',
    ranking
  };
}

async function getRanking() {
  const cacheTtlMs = 15 * 60 * 1000;
  const now = Date.now();

  if (rankingCache.data && now - rankingCache.fetchedAt < cacheTtlMs) {
    return rankingCache.data;
  }

  try {
    const response = await fetchWithTimeout(config.rankingUrl, { method: 'GET' }, config.rankingTimeoutMs);
    if (!response.ok) {
      throw new Error(`ranking source returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (!Array.isArray(payload.models)) {
      throw new Error('ranking payload does not include models[]');
    }

    rankingCache = {
      data: payload,
      fetchedAt: now,
      error: null
    };
    return payload;
  } catch (error) {
    rankingCache.error = error.message;
    return rankingCache.data;
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  const limit = 128 * 1024;

  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) {
      throw httpError(413, 'Request body is too large', 'body_too_large');
    }
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) {
    return {};
  }

  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== 'object') {
    throw httpError(400, 'Request body must be valid JSON', 'invalid_json');
  }

  return parsed;
}

function checkRateLimit(ip) {
  const now = Date.now();
  const current = rateState.get(ip) || { count: 0, resetAt: now + config.rateLimitWindowMs };

  if (now > current.resetAt) {
    current.count = 0;
    current.resetAt = now + config.rateLimitWindowMs;
  }

  current.count += 1;
  rateState.set(ip, current);

  if (current.count > config.rateLimitRequests) {
    const error = httpError(429, 'Too many chat requests. Please retry later.', 'rate_limited');
    error.retryAfterSeconds = Math.ceil((current.resetAt - now) / 1000);
    throw error;
  }
}

async function serveStatic(response, pathname) {
  const safePath = decodeURIComponent(pathname);
  let filePath = resolve(publicRoot, `.${safePath}`);

  if (!isInside(publicRoot, filePath)) {
    throw httpError(403, 'Forbidden', 'forbidden');
  }

  let fileStat;
  try {
    fileStat = await stat(filePath);
    if (fileStat.isDirectory()) {
      filePath = resolve(filePath, 'index.html');
      fileStat = await stat(filePath);
    }
  } catch {
    throw httpError(404, 'Static file not found', 'not_found');
  }

  response.writeHead(200, {
    'Content-Type': contentType(filePath),
    'Content-Length': fileStat.size,
    'Cache-Control': filePath.endsWith(`${sep}index.html`) ? 'no-store' : 'public, max-age=3600'
  });

  createReadStream(filePath).pipe(response);
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    const wrapped = httpError(504, 'Upstream request timed out or failed', 'upstream_timeout');
    wrapped.retryable = true;
    wrapped.cause = error;
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeRanking(ranking) {
  if (!ranking) {
    return {
      available: false,
      error: rankingCache.error || null
    };
  }

  return {
    available: true,
    updatedAt: ranking.updatedAt || null,
    confidence: ranking.rankingConfidence || null,
    confidenceReason: ranking.rankingConfidenceReason || null,
    source: ranking.source || null,
    topModels: ranking.models.slice(0, 6).map((model) => ({
      rank: model.rank,
      id: model.id,
      name: model.name,
      score: model.score,
      contextLength: model.contextLength,
      supportsTools: Boolean(model.supportsTools),
      supportsReasoning: Boolean(model.supportsReasoning),
      healthStatus: model.healthStatus || null,
      latencyMs: model.latencyMs ?? null,
      reason: model.reason || null
    }))
  };
}

function respondJson(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(payload));
}

function respondError(response, error) {
  const status = error.status && error.status >= 400 ? error.status : 500;
  // Любая всплывающая HTTP-ошибка проходит через эту функцию — учитываем
  // OpenRouter rate-limit / empty-content, чтобы /api/llm-pool/quota показывал
  // реальный статус.
  maybeRecordFromError('upstream_error', error);
  const payload = {
    error: {
      code: error.code || 'internal_error',
      message: error.publicMessage || 'Internal server error'
    }
  };

  if (error.retryAfterSeconds) {
    response.setHeader('Retry-After', String(error.retryAfterSeconds));
  }

  if (error.details) {
    payload.error.details = error.details;
  }

  respondJson(response, status, payload);
}

function setBaseHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.publicMessage = message;
  return error;
}

function contentType(filePath) {
  const types = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp'
  };

  return types[extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isInside(root, candidate) {
  const normalizedRoot = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(normalizedRoot);
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeSecret(value) {
  const trimmed = String(value || '').trim();
  return trimmed && !trimmed.includes('replace-me') ? trimmed : '';
}

function loadEnv(filePath) {
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const separator = trimmed.indexOf('=');
      if (separator === -1) continue;

      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '');

      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    // Local .env files are optional.
  }
}
