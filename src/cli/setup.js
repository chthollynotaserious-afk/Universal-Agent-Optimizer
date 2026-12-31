/**
 * `uao setup` — Guided, safe installer for Usage-Aware Optimizer.
 *
 * Supports:
 * - Interactive TTY mode with bilingual prompts and explicit confirmation
 * - Non-interactive mode (`--yes` / `--non-interactive` or `--dry-run`)
 * - Modes: `dsh` (DSH bundle), `proxy` (local HTTP proxy), `library` (SDK integration)
 */

import { validateProxy, proxyPath, repair } from './proxy-config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  backupFileIfExists,
  findDshBinary,
  listDshProfiles,
  probeToolVersion,
  resolveDefaultConfigPath,
  resolveDshHomeDir,
  runCommandSafe,

} from './env.js';
import { t } from './i18n.js';
import { CLIENT_TYPES, buildClientConfig, isValidClient } from './client-config.js';

const VALID_MODES = new Set(['dsh', 'proxy', 'library']);
const PLAN_TEMPLATE_REL = path.join('benchmark', 'plan.full.json');

// 发布版基准计划模板: runs/costN12USD 一律留空由用户按自己的账单填, 免得拿别人的预算当自己的。
export function buildPlanTemplate() {
  return {
    schemaVersion: 1,
    runsSemantics: 'per-arm; one full A/B group = 2*runs',
    budgetUSD: 0,
    autoTopUpUSD: 0,
    runsPerArm: 12,
    models: [
      {
        id: 'vendor/model',
        vendor: 'openrouter',
        runs: 0,
        costN12USD: null,
        reason: 'template entry: fill costN12USD from your own billing records (n=12 per arm), then set runs to 12 (or keep 0 with a reason)',
      },
    ],
  };
}

// 只补缺, 绝不覆盖: 已存在的 plan 原样留着(顺便报一下它是否自洽)。
export function ensureBenchmarkPlanTemplate({ flags = {}, io = { stdout() {}, stderr() {} }, lang = 'en', dryRun = false } = {}) {
  const target = path.resolve(
    typeof flags.plan === 'string' && flags.plan.trim() ? flags.plan.trim() : path.resolve(process.cwd(), PLAN_TEMPLATE_REL),
  );
  if (fs.existsSync(target)) {
    io.stdout(
      t(
        lang,
        `Benchmark plan already exists, left untouched: ${target}`,
        `基准计划已存在，保持原样不动：${target}`,
      ),
    );
    return { path: target, created: false };
  }
  if (dryRun) {
    io.stdout(t(lang, `[dry-run] Would create benchmark plan template: ${target}`, `[dry-run] 将生成基准计划模板：${target}`));
    return { path: target, created: false, dryRun: true };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(buildPlanTemplate(), null, 2)}\n`, 'utf8');
  io.stdout(
    t(
      lang,
      `Benchmark plan template created: ${target}\nFill runs/costN12USD per model, then: uao plan check --plan "${target}"`,
      `已生成基准计划模板：${target}\n填好每个模型的 runs/costN12USD 后执行：uao plan check --plan "${target}"`,
    ),
  );
  return { path: target, created: true };
}
const DEFAULT_PROVIDER_UPSTREAMS = {
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com',
};
const DEFAULT_PROVIDER_ENV_VARS = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

export function detectSetupEnvironment({ dshBin = null, dshHome = null, env = process.env } = {}) {
  const npm = probeToolVersion('npm');
  const pnpm = probeToolVersion('pnpm');
  const dsh = findDshBinary(dshBin, env);
  const resolvedDshHome = resolveDshHomeDir(dshHome, env);
  const profiles = listDshProfiles(resolvedDshHome);

  return {
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    nodeVersion: process.version,
    npm,
    pnpm,
    dsh,
    dshHome: resolvedDshHome,
    dshProfiles: profiles,
  };
}

async function promptChoice(rl, question, defaultValue) {
  const answer = (await rl.question(`${question} `)).trim();
  return answer || defaultValue;
}

export async function runSetup(flags = {}, io = { stdout: console.log, stderr: console.error }, lang = 'en') {
  const envInfo = detectSetupEnvironment({
    dshBin: typeof flags['dsh-bin'] === 'string' ? flags['dsh-bin'] : null,
    dshHome: typeof flags['dsh-home'] === 'string' ? flags['dsh-home'] : null,
  });

  const dryRun = Boolean(flags['dry-run']);
  const nonInteractive = Boolean(flags.yes || flags['non-interactive']);
  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !nonInteractive;

  io.stdout(t(lang, '=== Usage-Aware Optimizer — Guided Setup ===', '=== Usage-Aware Optimizer — 交互式安装向导 ==='));
  io.stdout(
    t(
      lang,
      `Detected: OS=${envInfo.os} | Node=${envInfo.nodeVersion} | npm=${envInfo.npm.version || 'missing'} | pnpm=${envInfo.pnpm.version || 'missing'} | DSH=${envInfo.dsh.found ? envInfo.dsh.version : 'not found'}`,
      `环境检测：OS=${envInfo.os} | Node=${envInfo.nodeVersion} | npm=${envInfo.npm.version || '未安装'} | pnpm=${envInfo.pnpm.version || '未安装'} | DSH=${envInfo.dsh.found ? envInfo.dsh.version : '未检测到'}`
    )
  );

  let mode = typeof flags.mode === 'string' ? flags.mode.trim().toLowerCase() : '';
  let rl = null;
  if (isTty) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  }

  try {
    if (!VALID_MODES.has(mode)) {
      if (rl) {
        io.stdout(
          t(
            lang,
            '\nSelect integration mode:\n  1) dsh     — DSH (DeepSeek Harness) bundle plugin\n  2) proxy   — Local HTTP proxy (OpenAI / Anthropic / DeepSeek compatible)\n  3) library — Node.js / Python library integration',
            '\n请选择集成模式：\n  1) dsh     — DSH（DeepSeek Harness）Bundle 插件\n  2) proxy   — 本地 HTTP 代理（兼容 OpenAI / Anthropic / DeepSeek）\n  3) library — Node.js / Python 代码库集成'
          )
        );
        const choice = await promptChoice(rl, t(lang, 'Mode [dsh/proxy/library] (default: proxy):', '模式 [dsh/proxy/library]（默认：proxy）：'), 'proxy');
        mode = choice === '1' ? 'dsh' : choice === '2' ? 'proxy' : choice === '3' ? 'library' : choice.toLowerCase();
      } else {
        mode = envInfo.dsh.found ? 'dsh' : 'proxy';
      }
    }

    // 三种模式都要有基准计划模板: 缺就补一个, 已存在绝不覆盖(用户的预算账本不能被安装流程改写)。
    const planTemplate = ensureBenchmarkPlanTemplate({ flags, io, lang, dryRun });

    if (!VALID_MODES.has(mode)) {
      const errMsg = t(lang, `setup: invalid --mode "${mode}". Expected dsh, proxy, or library.`, `setup：无效的 --mode "${mode}"，应为 dsh、proxy 或 library。`);
      io.stderr(errMsg);
      return { code: 1, error: errMsg };
    }

    const configPath = resolveDefaultConfigPath(typeof flags.config === 'string' ? flags.config : null);

    if (mode === 'dsh') {
      if (!envInfo.dsh.found) {
        const msg = t(
          lang,
          'setup: DSH CLI was not found on PATH. Install DSH first or pass --dsh-bin <path>, or use --mode proxy.',
          'setup：未在 PATH 中检测到 DSH CLI。请先安装 DSH 或通过 --dsh-bin <path> 指定路径，或改用 --mode proxy。'
        );
        io.stderr(msg);
        return { code: 1, error: msg };
      }

      let profile = typeof flags.profile === 'string' ? flags.profile.trim() : '';
      if (!profile) {
        if (rl) {
          if (envInfo.dshProfiles.length > 0) {
            io.stdout(t(lang, `Existing DSH profiles: ${envInfo.dshProfiles.join(', ')}`, `现有 DSH Profile：${envInfo.dshProfiles.join(', ')}`));
          }
          profile = await promptChoice(
            rl,
            t(lang, 'Target DSH profile name (recommended disposable test profile: uao-test):', '目标 DSH Profile 名称（建议先用一次性测试 Profile：uao-test）：'),
            'uao-test'
          );
        } else {
          const msg = t(
            lang,
            'setup: --profile <name> is required in non-interactive DSH mode so active profiles are never modified implicitly.',
            'setup：非交互式 DSH 模式必须显式指定 --profile <name>，绝不隐式猜测或修改生产 Profile。'
          );
          io.stderr(msg);
          return { code: 1, error: msg };
        }
      }

      const dshPkg = typeof flags['dsh-package'] === 'string' && flags['dsh-package'].trim()
        ? flags['dsh-package'].trim()
        : 'universal-agent-optimizer-dsh';

      const proposedConfig = {
        mode: 'dsh',
        profile,
        dshPackage: dshPkg,
        dshHome: envInfo.dshHome,
        createdBy: 'uao-setup',
      };

      io.stdout(t(lang, `\nProposed DSH action:\n  1. Run: ${envInfo.dsh.bin} plugin --profile ${profile} add ${dshPkg}\n  2. Write UAO metadata config to: ${configPath}`, `\n即将执行的 DSH 操作：\n  1. 执行：${envInfo.dsh.bin} plugin --profile ${profile} add ${dshPkg}\n  2. 写入 UAO 配置元数据到：${configPath}`));

      if (dryRun) {
        io.stdout(t(lang, '[dry-run] No files or DSH profiles were modified.', '[dry-run] 未修改任何文件或 DSH Profile。'));
        return { code: 0, dryRun: true, mode, profile, configPath, proposedConfig };
      }

      if (rl) {
        const confirm = await promptChoice(rl, t(lang, 'Proceed with installation? [y/N]:', '确认继续安装？[y/N]：'), 'n');
        if (!/^y(es)?$/i.test(confirm)) {
          io.stdout(t(lang, 'Setup cancelled by user.', '用户已取消安装。'));
          return { code: 0, cancelled: true };
        }
      }

      const installRes = runCommandSafe(envInfo.dsh.bin, ['plugin', '--profile', profile, 'add', dshPkg], {
        env: { ...process.env, DSH_HOME: envInfo.dshHome },
        timeout: 60000,
      });

      if (installRes.status !== 0) {
        const errMsg = t(
          lang,
          `setup: DSH plugin installation failed (exit=${installRes.status}). ${installRes.stderr || installRes.stdout}`,
          `setup：DSH 插件安装失败（exit=${installRes.status}）。${installRes.stderr || installRes.stdout}`
        );
        io.stderr(errMsg);
        return { code: 1, error: errMsg, details: installRes };
      }

      const backup = backupFileIfExists(configPath);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, `${JSON.stringify(proposedConfig, null, 2)}\n`, 'utf8');

      io.stdout(
        t(
          lang,
          `\nSuccess! UAO DSH bundle installed into profile "${profile}".\n${backup ? `Backup created: ${backup}\n` : ''}Next command: uao doctor --profile ${profile}`,
          `\n安装成功！UAO DSH Bundle 已安装到 Profile "${profile}"。\n${backup ? `已创建备份：${backup}\n` : ''}下一步诊断命令：uao doctor --profile ${profile}`
        )
      );
      return { code: 0, mode, profile, configPath, backup };
    }

    if (mode === 'proxy') {
      const client = typeof flags.client === 'string' ? flags.client.trim().toLowerCase() : null;
      if (flags.client !== undefined && !isValidClient(client)) {
        const msg = t(lang, `setup: invalid --client "${flags.client}". Expected ${CLIENT_TYPES.join(', ')}.`, `setup：无效的 --client "${flags.client}"，应为 ${CLIENT_TYPES.join('、')}。`);
        io.stderr(msg);
        return { code: 1, error: msg };
      }
      let configPath;
      try { configPath = proxyPath(flags); }
      catch { io.stderr(repair); return { code: 1, error: repair }; }
      const supplied = flags.upstream ?? process.env.UAO_UPSTREAM_URL;
      const inferred = /^https:\/\/api\.(deepseek|openai|anthropic)\.com(?:\/|$)/i.exec(supplied)?.[1];
      const provider = String(flags.provider ?? process.env.UAO_PROVIDER ?? inferred ??
        (client === 'claude-code' ? 'anthropic' : 'openai')).trim().toLowerCase();
      const defaultUpstream = Object.hasOwn(DEFAULT_PROVIDER_UPSTREAMS, provider)
        ? DEFAULT_PROVIDER_UPSTREAMS[provider] : '';
      let upstream = supplied ?? defaultUpstream;

      if (rl && !flags.upstream && !process.env.UAO_UPSTREAM_URL) {
        upstream = await promptChoice(
          rl,
          t(lang, `Upstream provider base URL (default: ${defaultUpstream}):`, `上游 Provider Base URL（默认：${defaultUpstream}）：`),
          defaultUpstream
        );
      }

      const host = flags.host ?? process.env.UAO_HOST ?? '127.0.0.1';
      const rawPort = flags.port ?? process.env.UAO_PORT ?? 8787;
      const port = Number(rawPort);
      try {
        if (!/^\d+$/.test(rawPort) || flags.provider === true) throw new Error();
        validateProxy({ mode, upstreamBaseUrl: upstream, provider, host, port });
      } catch { io.stderr(repair); return { code: 1, error: repair }; }

      const envKeyName = Object.hasOwn(DEFAULT_PROVIDER_ENV_VARS, provider) ? DEFAULT_PROVIDER_ENV_VARS[provider] : 'OPENAI_API_KEY';
      const proposedConfig = {
        mode: 'proxy',
        ...(flags.profile ? { profile: flags.profile } : {}),
        provider,
        upstreamBaseUrl: upstream,
        host,
        port,
        apiKeyEnvVar: envKeyName,
        createdBy: 'uao-setup',
      };

      io.stdout(
        t(
          lang,
          `\nProxy configuration preview (${configPath}):\n${JSON.stringify(proposedConfig, null, 2)}\nNote: Keep API keys in the client. The proxy forwards client credentials.`,
          `\n代理配置预览（${configPath}）：\n${JSON.stringify(proposedConfig, null, 2)}\n说明：密钥留在原客户端，代理转发客户端认证头。`
        )
      );

      const clientCfg = client ? buildClientConfig({ client, host, port }) : null;
      if (clientCfg) {
        io.stdout(t(lang, `
--- Client snippet (${client}) — copy & paste ---`, `
--- 客户端接入片段（${client}）— 可直接复制 ---`));
        io.stdout(clientCfg.snippet);
      }

      if (dryRun) {
        io.stdout(t(lang, '[dry-run] No files were written.', '[dry-run] 未写入任何文件。'));
        return { code: 0, dryRun: true, mode, configPath, proposedConfig, ...(clientCfg ? { client: clientCfg } : {}) };
      }

      if (rl) {
        const confirm = await promptChoice(rl, t(lang, 'Write this configuration? [y/N]:', '确认写入此配置？[y/N]：'), 'n');
        if (!/^y(es)?$/i.test(confirm)) {
          io.stdout(t(lang, 'Setup cancelled by user.', '用户已取消安装。'));
          return { code: 0, cancelled: true };
        }
      }

      const backup = backupFileIfExists(configPath);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, `${JSON.stringify(proposedConfig, null, 2)}\n`, 'utf8');

      io.stdout(
        t(
          lang,
          `\nSuccess! Proxy config saved to ${configPath}.\n${backup ? `Backup created: ${backup}\n` : ''}Next commands:\n  1. node bin/uao.js doctor --config "${configPath}"\n  2. node bin/uao.js proxy --config "${configPath}"${flags.profile ? " --profile " + flags.profile : ""}\n  3. Point your agent's base_url to http://${host}:${port}/v1`,
          `\n配置成功！代理配置已保存到 ${configPath}。\n${backup ? `已创建备份：${backup}\n` : ''}下一步命令：\n  1. node bin/uao.js doctor --config "${configPath}"\n  2. node bin/uao.js proxy --config "${configPath}"${flags.profile ? " --profile " + flags.profile : ""}\n  3. 将你的 Agent 的 base_url 指向 http://${host}:${port}/v1`
        )
      );
      let snippetPath = null;
      if (clientCfg && flags.write) {
        snippetPath = path.join(path.dirname(configPath), `client-${client}.snippet.txt`);
        backupFileIfExists(snippetPath);
        fs.writeFileSync(snippetPath, `${clientCfg.snippet}\n`, 'utf8');
        io.stdout(t(lang, `Client snippet written to ${snippetPath} (your global agent/IDE config was not touched).`, `客户端片段已写入 ${snippetPath}（未改动你全局的 Agent/IDE 配置）。`));
      }
      return { code: 0, mode, configPath, backup, proposedConfig, ...(clientCfg ? { client: clientCfg, snippetPath } : {}) };
    }

    // library mode
    const proposedConfig = {
      mode: 'library',
      package: 'universal-agent-optimizer',
      createdBy: 'uao-setup',
    };
    io.stdout(
      t(
        lang,
        `\nLibrary integration snippet (ESM):\n  import { UniversalAgentOptimizer } from 'universal-agent-optimizer';\n  const optimizer = new UniversalAgentOptimizer();\n\nConfig metadata path: ${configPath}`,
        `\n代码库集成示例（ESM）：\n  import { UniversalAgentOptimizer } from 'universal-agent-optimizer';\n  const optimizer = new UniversalAgentOptimizer();\n\n配置元数据路径：${configPath}`
      )
    );

    if (dryRun) {
      io.stdout(t(lang, '[dry-run] No files were written.', '[dry-run] 未写入任何文件。'));
      return { code: 0, dryRun: true, mode, configPath, proposedConfig };
    }

    if (rl) {
      const confirm = await promptChoice(rl, t(lang, 'Save library mode metadata? [y/N]:', '确认保存库模式配置元数据？[y/N]：'), 'n');
      if (!/^y(es)?$/i.test(confirm)) {
        io.stdout(t(lang, 'Setup cancelled by user.', '用户已取消安装。'));
        return { code: 0, cancelled: true };
      }
    }

    const backup = backupFileIfExists(configPath);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(proposedConfig, null, 2)}\n`, 'utf8');

    io.stdout(
      t(
        lang,
        `\nSuccess! Library integration metadata saved to ${configPath}.\nNext command: node bin/uao.js doctor --config "${configPath}"`,
        `\n配置成功！库集成元数据已保存到 ${configPath}。\n下一步命令：node bin/uao.js doctor --config "${configPath}"`
      )
    );
    return { code: 0, mode, configPath, backup, proposedConfig };
  } finally {
    rl?.close();
  }
}
