/**
 * Client integration snippets for the local UAO proxy.
 *
 * Pure functions (no I/O). Route facts come from src/proxy/server.js:
 *   POST /v1/chat/completions  (OpenAI-compatible)  -> base URL http://host:port/v1
 *   POST /v1/messages          (Anthropic Messages) -> base URL http://host:port  (SDK appends /v1/messages)
 * API keys are never embedded: the proxy forwards the client's own
 * `authorization` / `x-api-key` headers to the upstream.
 */

export const CLIENT_TYPES = ['openai-compatible', 'claude-code', 'cursor', 'generic'];

export function isValidClient(client) {
  return CLIENT_TYPES.includes(client);
}

export function buildClientConfig({ client, host = '127.0.0.1', port = 8787 } = {}) {
  if (!isValidClient(client)) {
    throw new Error(`unknown client "${client}"; expected ${CLIENT_TYPES.join(' | ')}`);
  }
  const origin = `http://${host}:${port}`;
  const v1 = `${origin}/v1`;

  if (client === 'openai-compatible') {
    const env = { OPENAI_BASE_URL: v1 };
    return {
      client, baseUrl: v1, env,
      snippet: [
        '# OpenAI SDK / any OpenAI-compatible agent (keep your own OPENAI_API_KEY)',
        `export OPENAI_BASE_URL=${v1}`,
        `# PowerShell: $env:OPENAI_BASE_URL = "${v1}"`,
        `# or in code: new OpenAI({ baseURL: "${v1}" })`,
      ].join('\n'),
      notes: ['Start the proxy first with --provider openai (or deepseek).'],
    };
  }
  if (client === 'claude-code') {
    const env = { ANTHROPIC_BASE_URL: origin };
    return {
      client, baseUrl: origin, env,
      snippet: [
        '# Claude Code / Anthropic SDK (keep your own ANTHROPIC_API_KEY; no /v1 suffix)',
        `export ANTHROPIC_BASE_URL=${origin}`,
        `# PowerShell: $env:ANTHROPIC_BASE_URL = "${origin}"`,
        '# then run: claude',
      ].join('\n'),
      notes: ['Start the proxy with --upstream https://api.anthropic.com (uses POST /v1/messages).'],
    };
  }
  if (client === 'cursor') {
    return {
      client, baseUrl: v1, env: {},
      snippet: [
        '# Cursor: in its Models settings, find "Override OpenAI Base URL"',
        `#   (menu location differs between Cursor versions; follow your local UI) and set:  ${v1}`,
        '#   Use your own provider API key for the OpenAI key field.',
        '# Note: Cursor may send requests from its own servers; if localhost is',
        '#   unreachable, expose the proxy through a tunnel you control.',
      ].join('\n'),
      notes: ['Only custom OpenAI-compatible models are routed through the override.'],
    };
  }
  return {
    client, baseUrl: v1, env: {},
    snippet: [
      '# Generic HTTP check (OpenAI-compatible route)',
      `curl ${v1}/chat/completions \\`,
      '  -H "authorization: Bearer $OPENAI_API_KEY" -H "content-type: application/json" \\',
      '  -d \'{"model":"<model>","messages":[{"role":"user","content":"ping"}]}\'',
      `# Anthropic route: POST ${origin}/v1/messages (x-api-key + anthropic-version headers)`,
    ].join('\n'),
    notes: [`Health check: GET ${origin}/health`],
  };
}
