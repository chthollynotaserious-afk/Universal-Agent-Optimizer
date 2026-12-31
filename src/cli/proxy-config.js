import fs from 'node:fs';
import path from 'node:path';
import { resolveDefaultConfigPath } from './env.js';

import { validateProxy } from './proxy-validation.js';
export { validateProxy };

const invalid = () => { throw new Error('Invalid proxy configuration / 代理配置无效'); };
export const repair = '请检查 --config、--profile、端口和服务商，或重新运行 node bin/uao.js setup --mode proxy --upstream <BaseURL> --yes';

export function proxyPath(flags, env = process.env) {
  const { profile, config } = flags;
  if (profile !== undefined && (typeof profile !== 'string' || !/^[\w-][\w.-]{0,79}$/.test(profile))) invalid();
  if (config !== undefined && (typeof config !== 'string' || !config.trim())) invalid();
  const file = resolveDefaultConfigPath(config, env);
  return profile && !config && !env.UAO_CONFIG_PATH?.trim()
    ? path.join(path.dirname(file), 'profiles', profile + '.json') : file;
}

export function loadProxy(flags, env = process.env) {
  const file = proxyPath(flags, env);
  let saved = {};
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const standalone = !flags.profile && !flags.config && !env.UAO_CONFIG_PATH &&
      (flags.upstream || env.UAO_UPSTREAM_URL) && ['library','dsh'].includes(data?.mode);
    if (!standalone) saved = validateProxy(data);
    if (saved.profile !== flags.profile) invalid();
  } else if (flags.config || flags.profile || env.UAO_CONFIG_PATH?.trim()) invalid();
  const port = flags.port ?? env.UAO_PORT ?? saved.port ?? 8787;
  if (!/^\d+$/.test(port)) invalid();
  const supplied = flags.upstream ?? env.UAO_UPSTREAM_URL;
  const inferred = /^https:\/\/api\.(deepseek|openai|anthropic)\.com(?:\/|$)/i.exec(supplied)?.[1]?.toLowerCase();
  return validateProxy({
    mode: 'proxy', port: Number(port),
    host: flags.host ?? env.UAO_HOST ?? saved.host ?? '127.0.0.1',
    provider: flags.provider ?? env.UAO_PROVIDER ?? inferred ?? saved.provider ?? 'openai',
    upstreamBaseUrl: supplied ?? saved.upstreamBaseUrl,
  }, flags.port === '0');
}
