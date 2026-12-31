const invalid = () => { throw new Error('Invalid proxy configuration / 代理配置无效'); };
export function validateProxy(c, ephemeral = false) {
  if (c?.mode !== 'proxy' || typeof c.upstreamBaseUrl !== 'string' ||
      !/^https?:\/\//i.test(c.upstreamBaseUrl) || /[\s?#\\]/.test(c.upstreamBaseUrl)) invalid();
  const url = new URL(c.upstreamBaseUrl);
  const providers = new Map([
    ['api.deepseek.com', ['deepseek', 'deepseek-official']],
    ['api.openai.com', ['openai']],
    ['api.anthropic.com', ['anthropic']],
  ]);
  const expected = providers.get(url.hostname);
  if (expected && (url.protocol !== 'https:' || !expected.includes(c.provider))) invalid();
  if (url.username || url.password || /\/(chat\/completions|messages)\/?$/.test(url.pathname)) invalid();
  if (typeof c.host !== 'string' || !/^[\w.:-]+$/.test(c.host) ||
      !Number.isInteger(c.port) || c.port < (ephemeral ? 0 : 1) || c.port > 65535 ||
      typeof c.provider !== 'string' || !/^[\w.-]+$/.test(c.provider)) invalid();
  if (['127.0.0.1','localhost','[::1]'].includes(url.hostname) &&
      Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === c.port) invalid();
  return c;
}
