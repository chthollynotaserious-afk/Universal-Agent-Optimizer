/**
 * Zero-Dependency Local HTTP Proxy Mode (P2)
 *
 * Exposes:
 *   - POST /v1/chat/completions (OpenAI / DeepSeek / LiteLLM compatible, JSON + SSE)
 *   - POST /v1/messages         (Anthropic Messages API compatible, JSON + SSE)
 *   - GET  /health
 *   - GET  /metrics
 */

import http from 'node:http';
import { UniversalAgentOptimizer } from '../core/optimizer.js';
import { OpenAICompatibleAdapter } from '../adapters/openai-compatible.js';
import { AnthropicAdapter } from '../adapters/anthropic.js';
import {
  accountingProvider, getUpstreamUsageCost, hasUsageReport, inputTokensOf, normalizeUsage, ratesAt,
} from '../core/model-prices.js';
import { extractCacheUsage } from '../core/cache-guard.js';
import { downgradeReasoning } from '../core/model-profile.js';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding('utf8');
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function extractUsageFromSseBuffer(buffer) {
  let latestUsage = null;
  let latestProvider = null;
  let latestModel = null;
  const lines = buffer.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed.model || parsed.message?.model) latestModel = parsed.model || parsed.message.model;
      // OpenRouter puts the serving node in top-level `provider` (on the usage chunk); never guess.
      if (typeof parsed.provider === 'string' && parsed.provider) latestProvider = parsed.provider;
      if (parsed.usage && typeof parsed.usage === 'object') {
        latestUsage = parsed.type === 'message_delta' ? { ...latestUsage, ...parsed.usage } : parsed.usage;
      } else if (parsed.message?.usage && typeof parsed.message.usage === 'object') {
        latestUsage = parsed.message.usage;
      }
    } catch {
      // ignore partial or non-JSON SSE lines
    }
  }
  return { usage: latestUsage, model: latestModel, provider: latestProvider };
}

export function createProxyServer({
  optimizer = null,
  upstreamBaseUrl,
  provider = 'openai',
  fetchImpl = globalThis.fetch,
  quiet = false,
  passthrough = false,
  timeoutMs = 60_000,
} = {}) {
  if (!upstreamBaseUrl) throw new Error('createProxyServer: upstreamBaseUrl is required');
  const activeOptimizer = optimizer || new UniversalAgentOptimizer();

  const upstream = upstreamBaseUrl.replace(/\/+$/, '');
  // Official SDK bases can already end in a version, e.g. /api/v3 or /compatible-mode/v1.
  const versionedUpstream = /\/v\d+(?:beta\d+)?$/i.test(upstream);
  const openaiAdapter = new OpenAICompatibleAdapter({ optimizer: activeOptimizer, provider });
  const anthropicAdapter = new AnthropicAdapter({ optimizer: activeOptimizer });

  let received = 0;
  const billing = {
    requests: 0, successfulResponses: 0, usageMissingResponses: 0, upstreamAttempts: 0, upstreamRetries: 0,
    promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, cacheReadReports: 0,
    cost: 0, costReports: 0,
  };
  const warnedModels = new Set();

  // Accumulate fields reported in successful upstream responses.
  function recordBilling(usage, model, routeProvider) {
    billing.successfulResponses += 1;
    if (!hasUsageReport(usage)) {
      billing.usageMissingResponses += 1;
      return;
    }
    const buckets = normalizeUsage(usage);
    const upstreamCost = getUpstreamUsageCost(usage);
    billing.requests += 1;
    billing.promptTokens += inputTokensOf(buckets);
    billing.completionTokens += buckets.output + buckets.reasoning;
    billing.cachedTokens += buckets.cacheHit;
    billing.cacheWriteTokens += buckets.cacheWrite;
    billing.cacheReadReports += Number(Boolean(extractCacheUsage(usage)));
    billing.cost += upstreamCost ?? 0;
    billing.costReports += Number(upstreamCost !== null);

    const key = String(model || '').trim();
    if (!quiet && key && !warnedModels.has(key)) {
      try {
        if (ratesAt(key, undefined, activeOptimizer.priceTable, routeProvider, true).unknownModel) {
          warnedModels.add(key);
          process.stderr.write(`[uao] WARNING: unknown model "${key}" - no accounting price entry. Set UAO_PRICE_TABLE to inject prices.\n`);
        }
      } catch {
        // strict mode or a bad price table: surfaced by the optimizer path, not here
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      return sendJson(res, 200, { ok: true, mode: passthrough ? 'passthrough' : 'proxy', provider });
    }

    if (req.method === 'GET' && urlPath === '/metrics') {
      return sendJson(res, 200, { ok: true, metrics: activeOptimizer.getMetrics(), billing: { ...billing } });
    }

    if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/v1/messages')) {
      received += 1;
      const client = new AbortController();
      res.once('close', () => { if (!res.writableEnded) client.abort(); });
      try {
        const body = await readJsonBody(req);
        const sessionId = String(req.headers['x-session-id'] || 'proxy-default');
        const conversationKey = String(req.headers['x-conversation-key'] || sessionId);
        const scene = String(req.headers['x-agent-scene'] || 'default');
        const agentId = String(req.headers['x-agent-id'] || 'proxy-client');
        const reqPassthrough = passthrough || req.headers['x-uao-passthrough'] === 'true';

        const isAnthropic = urlPath === '/v1/messages';
        const adapter = isAnthropic ? anthropicAdapter : openaiAdapter;
        const routeProvider = isAnthropic && provider === 'openai' ? 'anthropic' : provider;
        const meta = { agentId, sessionId, conversationKey, scene, provider: routeProvider, model: body.model };

        let payload = body;
        let prepared = null;
        if (!reqPassthrough) {
          const transformed = await adapter.transformRequest(body, meta);
          payload = transformed.payload;
          prepared = transformed.prepared;
        }

        const forwardHeaders = { 'content-type': 'application/json' };
        if (req.headers.authorization) forwardHeaders.authorization = req.headers.authorization;
        if (req.headers['x-api-key']) forwardHeaders['x-api-key'] = req.headers['x-api-key'];
        if (req.headers['anthropic-version']) forwardHeaders['anthropic-version'] = req.headers['anthropic-version'];

        const signal = client.signal;
        if (timeoutMs > 0) {
          const timer = setTimeout(() => client.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
          timer.unref();
          res.once('close', () => clearTimeout(timer));
        }

        const upstreamUrl = `${upstream}${versionedUpstream ? urlPath.slice('/v1'.length) : urlPath}`;
        const send = () => {
          billing.upstreamAttempts += 1;
          return fetchImpl(upstreamUrl, {
            method: 'POST',
            redirect: 'error',
            headers: forwardHeaders,
            body: JSON.stringify(payload),
            ...(signal ? { signal } : {}),
          });
        };
        let upstreamRes = await send();
        // output-first: provider rejected our reasoning.max_tokens -> retry once with reasoning.effort
        if (upstreamRes.status === 400 && prepared?.outputControl && payload?.reasoning?.max_tokens !== undefined
          && body?.reasoning?.max_tokens === undefined) {
          const errText = await upstreamRes.clone().text().catch(() => '');
          const fallback = /reasoning/i.test(errText)
            ? downgradeReasoning(payload, prepared.outputControl.reasoningEffort || 'low') : null;
          if (fallback) {
            payload = fallback;
            billing.upstreamRetries += 1;
            upstreamRes = await send();
          }
        }

        const contentType = upstreamRes.headers?.get?.('content-type') || 'application/json; charset=utf-8';
        const isSse = contentType.includes('text/event-stream');

        const responseHeaders = {
          'content-type': contentType,
          'x-uao-session-id': prepared?.sessionId || sessionId,
          'x-uao-cache-intact': String(prepared?.cacheCheck?.prefixIntact ?? true),
          'x-uao-passthrough': String(reqPassthrough),
        };

        if (isSse && upstreamRes.body && typeof upstreamRes.body.getReader === 'function') {
          res.writeHead(upstreamRes.status, responseHeaders);
          const reader = upstreamRes.body.getReader();
          const decoder = new TextDecoder();
          let sseText = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              res.write(value);
              sseText += decoder.decode(value, { stream: true });
            }
          }
          res.end();

          if (upstreamRes.ok) {
            const { usage, model, provider: upstreamProvider } = extractUsageFromSseBuffer(sseText);
            recordBilling(usage, model || payload.model, accountingProvider(routeProvider, upstreamProvider));
            if (hasUsageReport(usage) && !reqPassthrough) {
              await adapter.recordResponse(meta, { model: model || payload.model, usage, ...(upstreamProvider ? { provider: upstreamProvider } : {}) }, prepared);
            }
          }
          return;
        }

        const rawText = await upstreamRes.text();
        let responseJson = null;
        try {
          responseJson = rawText ? JSON.parse(rawText) : null;
        } catch {
          responseJson = null;
        }

        if (upstreamRes.ok) {
          recordBilling(
            responseJson?.usage ?? responseJson?.message?.usage,
            responseJson?.model || responseJson?.message?.model || payload.model,
            accountingProvider(routeProvider, responseJson?.provider)
          );
        }
        if (!reqPassthrough && upstreamRes.ok && responseJson) {
          await adapter.recordResponse(meta, responseJson, prepared);
        }

        res.writeHead(upstreamRes.status, responseHeaders);
        res.end(rawText);
      } catch (err) {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        sendJson(res, isTimeout ? 504 : 502, {
          error: isTimeout ? 'proxy_timeout' : 'proxy_error',
          message: err?.message || String(err),
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  server.billingSnapshot = () => ({ received, ...billing });
  return server;
}
