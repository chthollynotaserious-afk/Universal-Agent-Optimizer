#!/usr/bin/env node
/**
 * Usage-Aware Optimizer CLI (`uao`)
 *
 * Commands:
 *   uao setup     [--mode dsh|proxy|library] [--profile <name>] [--lang auto|en|zh-CN]
 *   uao print-config --client openai-compatible|claude-code|cursor|generic [--host 127.0.0.1] [--port 8787] [--json]
 *   uao doctor    [--profile <name>] [--config <path>] [--json] [--lang auto|en|zh-CN]
 *   uao uninstall [--profile <name>] [--config <path>] [--purge-data] [--lang auto|en|zh-CN]
 *   uao proxy     [--port 8787] [--host 127.0.0.1] [--upstream <url>] [--provider openai] [--ledger <file>]
 *   uao benchmark [--json]
 *   uao run --plan [<path>] [--dry-run] [harness flags...]   # passthrough to tests/benchmark/empirical/real-ab.mjs (NDJSON out)
 *   uao plan check [--plan <path>] [--json]                  # validate benchmark/plan.full.json (runs/cost/budget)
 *   uao update [--check] [--channel alpha|stable] [--auto] [--allow-downgrade]  # check or explicitly install an update
 *   uao inspect-ledger <jsonl-path> [--json]
 */

import { loadProxy, repair } from '../src/cli/proxy-config.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { UniversalAgentOptimizer } from '../src/core/optimizer.js';
import { UniversalTokenLedger } from '../src/observability/token-ledger.js';
import { createProxyServer } from '../src/proxy/server.js';
import { runAllBenchmarks } from '../tests/benchmark/run-benchmark.mjs';
import { msg, resolveLang, t } from '../src/cli/i18n.js';
import { runSetup } from '../src/cli/setup.js';
import { runDoctor, validatePlanFile, resolvePlanPath } from '../src/cli/doctor.js';
import { runUninstall } from '../src/cli/uninstall.js';
import { CLIENT_TYPES, buildClientConfig, isValidClient } from '../src/cli/client-config.js';
import { runUpdateCommand } from '../src/cli/update.js';
import { getUpdateSources } from '../src/cli/update-sources.js';

function readPackageVersion() {
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_REPO_ROOT = path.resolve(CLI_DIR, '..');
const HARNESS_REL_PATH = path.join('tests', 'benchmark', 'empirical', 'real-ab.mjs');
const PLAN_DEFAULT_REL_PATH = path.join('benchmark', 'plan.full.json');

// `uao run` 是薄壳: run 之后的原始参数原样交给 harness, 唯一替用户补的是 --plan 的默认路径。
export function buildHarnessArgv(rawArgv = []) {
  const out = [];
  for (let i = 0; i < rawArgv.length; i += 1) {
    const tok = String(rawArgv[i]);
    if (tok === '--plan') {
      const next = rawArgv[i + 1];
      if (next === undefined || String(next).startsWith('-')) {
        out.push('--plan', path.join(CLI_REPO_ROOT, PLAN_DEFAULT_REL_PATH));
        continue;
      }
      out.push('--plan', String(next));
      i += 1;
      continue;
    }
    if (tok === '--plan=') {
      out.push('--plan', path.join(CLI_REPO_ROOT, PLAN_DEFAULT_REL_PATH));
      continue;
    }
    out.push(tok);
  }
  return out;
}

function formatPlanReport(res, lang) {
  const s = res.stats;
  const lines = [
    t(lang, `=== Benchmark plan check ===`, `=== 基准计划检查 ===`),
    t(lang, `plan: ${res.path}`, `计划文件：${res.path}`),
    s
      ? t(
          lang,
          `entries=${s.models} runnable=${s.runnable} excluded=${s.excluded} runs/arm=${s.runsPerArm} expected NDJSON lines=${s.expectedNdjsonLines}`,
          `条目=${s.models} 可跑=${s.runnable} 排除=${s.excluded} 每臂次数=${s.runsPerArm} 预期 NDJSON 行数=${s.expectedNdjsonLines}`,
        )
      : '',
    s
      ? t(
          lang,
          `sum costN12*(runs/${s.runsPerArm}) = $${s.sumCostN12Usd} vs budget $${s.budgetUsd} + auto-top-up $${s.autoTopUpUsd} = $${s.capUsd}`,
          `ΣcostN12*(runs/${s.runsPerArm}) = $${s.sumCostN12Usd} 对比预算 $${s.budgetUsd} + 自动充值 $${s.autoTopUpUsd} = $${s.capUsd}`,
        )
      : '',
    ...res.problems.slice(0, 20).map((p) => `[FAIL] ${p.code}${p.id ? ` [${p.id}]` : ''}: ${p.message}`),
    res.problems.length > 20 ? `... +${res.problems.length - 20} more` : '',
    res.ok
      ? t(lang, 'Result: OK — plan is consistent and within budget.', '结果：通过 —— 计划自洽且在上限内。')
      : t(lang, `Result: ${res.problems.length} problem(s) — fix ${PLAN_DEFAULT_REL_PATH} before spending.`, `结果：发现 ${res.problems.length} 个问题 —— 花钱前先改 ${PLAN_DEFAULT_REL_PATH}。`),
  ].filter(Boolean);
  return lines.join('\n');
}

export function parseArgs(argv = []) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      flags.help = true;
    } else if (token === '--version' || token === '-v') {
      flags.version = true;
    } else if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return {
    command: positionals[0] || (flags.version ? 'version' : 'help'),
    positionals,
    flags,
  };
}

export function formatHelpText(version = readPackageVersion(), lang = 'en') {
  return [
    msg(lang, 'helpHeader', version),
    '',
    msg(lang, 'usageTitle'),
    '  uao print-config --client <openai-compatible|claude-code|cursor|generic> [--host 127.0.0.1] [--port 8787] [--json]',
    '  uao setup [--mode dsh|proxy|library] [--client <name>] [--write] [--profile <name>] [--dry-run] [--yes] [--lang auto|en|zh-CN]',
    '  uao doctor [--profile <name>] [--config <path>] [--check-connectivity] [--json] [--lang auto|en|zh-CN]',
    '  uao uninstall [--profile <name>] [--config <path>] [--purge-data] [--dry-run] [--yes] [--lang auto|en|zh-CN]',
    '  uao proxy [--config <file>] [--profile <name>] [--port 8787] (flags > UAO_* > setup 配置)',
    '  uao proxy --upstream <url> [--port 8787] [--host 127.0.0.1] [--provider openai] [--ledger <file>]',
    '  uao benchmark [--json]',
    '  uao run --plan [<path>] --output <path> (REQUIRED for real runs; parent dir must exist) [--dry-run] [--rpm N] [--usd-cny N] [--no-thinking <form>] [harness flags...]',
    '  uao plan check [--plan <path>] [--json]',
    '  uao update [--check] [--channel alpha|stable] [--auto] [--allow-downgrade]',
    '  uao inspect-ledger <jsonl-path> [--json]',
    '  uao --help | --version',
    '',
    msg(lang, 'examplesTitle'),
    '  uao setup --mode proxy --upstream https://api.openai.com',
    '  uao doctor --json',
    '  uao print-config --client claude-code',
    '  uao proxy --upstream https://api.openai.com --port 8787',
    '  uao benchmark --json',
    '  uao run --plan --dry-run',
    '  uao plan check',
    '  uao inspect-ledger ./data/ledger.jsonl',
    '',
    t(
      lang,
      'Note: If invoking via npm exec after publishing, use: npm exec --yes --package=universal-agent-optimizer -- uao --help',
      '提示：发布到 npm 后如需通过 npm exec 调用，请使用：npm exec --yes --package=universal-agent-optimizer -- uao --help'
    ),
    t(lang, '  --force is required to overwrite a non-empty --output file (exit 2 otherwise).', '覆盖非空 --output 文件需要 --force，否则 exit 2。'),
    t(lang, '  Overwriting production results/run.jsonl additionally needs env UAO_ALLOW_PROD_OVERWRITE=1; --dry-run can never write it.', '写生产路径 results/run.jsonl 还需环境变量 UAO_ALLOW_PROD_OVERWRITE=1；--dry-run 永不写它。'),
    t(lang, '  uao update refuses downgrades by default; pass --allow-downgrade to explicitly permit an older signed release.', 'uao update 默认拒绝降级；如需显式允许安装更旧的已签名版本，请传 --allow-downgrade。')
  ].join('\n');
}

export async function runCli(argv = [], io = { stdout: console.log, stderr: console.error }) {
  const { command, positionals, flags } = parseArgs(argv);
  const version = readPackageVersion();
  const lang = resolveLang(flags.lang);

  if (flags.version || command === 'version') {
    io.stdout(version);
    return { code: 0, output: version };
  }

  if (flags.help || command === 'help') {
    const text = formatHelpText(version, lang);
    io.stdout(text);
    return { code: 0, output: text };
  }

  if (command === 'setup') {
    return runSetup(flags, io, lang);
  }

  if (command === 'print-config') {
    const client = typeof flags.client === 'string' ? flags.client.trim().toLowerCase() : '';
    if (!isValidClient(client)) {
      const errText = `print-config: --client <${CLIENT_TYPES.join('|')}> is required`;
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const host = String(flags.host || process.env.UAO_HOST || '127.0.0.1');
    const port = Number(flags.port ?? process.env.UAO_PORT ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      const errText = `print-config: invalid --port "${flags.port}"`;
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const cfg = buildClientConfig({ client, host, port });
    const out = flags.json ? JSON.stringify(cfg, null, 2) : cfg.snippet;
    io.stdout(out);
    return { code: 0, config: cfg, output: out };
  }

  if (command === 'doctor') {
    return runDoctor(flags, io, lang);
  }

  if (command === 'uninstall') {
    return runUninstall(flags, io, lang);
  }

  if (command === 'update') {
    if (flags.auto && flags.check) {
      const error = 'uao update: --auto cannot be combined with --check.';
      io.stderr(error);
      return { code: 1, error };
    }
    // --auto is only an explicit unattended invocation; no background or
    // startup update checks are ever started by the CLI.
    return runUpdateCommand(flags, {
      io,
      localVersion: version,
      root: CLI_REPO_ROOT,
      lang,
      dependencies: {
        sources: getUpdateSources(),
        offline: process.env.UAO_UPDATE_OFFLINE === '1',
      },
    });
  }

  if (command === 'run') {
    const harnessPath = path.join(CLI_REPO_ROOT, HARNESS_REL_PATH);
    if (!fs.existsSync(harnessPath)) {
      const errText = t(lang, `Benchmark harness not found: ${harnessPath}`, `找不到基准 harness：${harnessPath}`);
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const at = argv.indexOf('run');
    const raw = at >= 0 ? argv.slice(at + 1) : [];
    if (raw.length === 0) {
      const errText = t(
        lang,
        `uao run needs arguments, e.g. "uao run --plan --dry-run" (default plan: ${PLAN_DEFAULT_REL_PATH})`,
        `uao run 需要参数，例如 "uao run --plan --dry-run"（默认计划：${PLAN_DEFAULT_REL_PATH}）`,
      );
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const child = spawnSync(process.execPath, [harnessPath, ...buildHarnessArgv(raw)], {
      cwd: CLI_REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (child.error) {
      const errText = String(child.error.message || child.error);
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    return { code: child.status === null ? 1 : child.status };
  }

  if (command === 'plan') {
    const sub = String(positionals[1] || 'check').toLowerCase();
    if (sub !== 'check') {
      const errText = t(lang, `uao plan: unknown subcommand "${sub}" (only "check")`, `uao plan：未知子命令 "${sub}"（只支持 check）`);
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const res = validatePlanFile(resolvePlanPath(flags, CLI_REPO_ROOT));
    if (flags.json) {
      io.stdout(JSON.stringify({ plan: res.path, ok: res.ok, code: res.code, stats: res.stats, problems: res.problems }, null, 2));
    } else {
      io.stdout(formatPlanReport(res, lang));
    }
    return { code: res.ok ? 0 : 1, output: res.ok ? 'ok' : res.code };
  }

  if (command === 'benchmark') {
    const report = await runAllBenchmarks();
    if (flags.json) {
      const json = JSON.stringify(report, null, 2);
      io.stdout(json);
      return { code: 0, report };
    }
    const lines = [
      t(
        lang,
        '=== Usage-Aware Optimizer Benchmark (SIMULATED, ZERO API SPEND) ===',
        '=== Usage-Aware Optimizer 基准测试（纯模拟，零 API 费用）==='
      ),
    ];
    for (const s of report.scenarios) {
      lines.push(
        `${s.id} [${s.model}] ${s.name}: Base=$${s.baseline.cost.toFixed(5)} -> Opt=$${(s.optimized.cost + s.optimized.overheadCost).toFixed(5)} | NetSave=${s.optimized.savingsPct.toFixed(1)}% | TaskOK=${(s.optimized.taskSuccessRate * 100).toFixed(0)}%`
      );
    }
    const out = lines.join('\n');
    io.stdout(out);
    return { code: 0, report, output: out };
  }

  if (command === 'inspect-ledger') {
    const target = positionals[1] || flags.file;
    if (!target || typeof target !== 'string') {
      const errText = msg(lang, 'missingLedgerPath');
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) {
      const errText = msg(lang, 'ledgerNotFound', resolved);
      io.stderr(errText);
      return { code: 1, error: errText };
    }
    const ledger = new UniversalTokenLedger({ file: resolved });
    const summary = ledger.summary();
    if (flags.json) {
      const json = JSON.stringify(summary, null, 2);
      io.stdout(json);
      return { code: 0, summary };
    }
    const amount = (value) => `$${value.toFixed(6)}`;
    const costLine = summary.unavailableCostCalls > 0
      ? `Known subtotal: ${amount(summary.totalCost)} | Known API cost: ${amount(summary.apiCost)} | Overhead: ${amount(summary.overheadCost)} | Calls without cost: ${summary.unavailableCostCalls}`
      : `API Cost: ${amount(summary.apiCost)} | Overhead: ${amount(summary.overheadCost)} | Total: ${amount(summary.totalCost)}`;
    const lines = [
      `Ledger: ${resolved}`,
      `Calls: ${summary.calls} (observed=${summary.observedCalls}, estimated=${summary.estimatedCalls})`,
      costLine,
      `Tokens: input=${summary.inputTokens} (cacheHit=${summary.buckets.cacheHit}, cacheMiss=${summary.buckets.cacheMiss}, cacheWrite=${summary.buckets.cacheWrite}) | output=${summary.buckets.output}`,
    ];
    const out = lines.join('\n');
    io.stdout(out);
    return { code: 0, summary, output: out };
  }

  if (command === 'proxy') {
    let config;
    try { config = loadProxy(flags); }
    catch {
      const error = 'Missing or invalid proxy configuration. ' + repair;
      io.stderr(error);
      return { code: 1, error };
    }
    const { upstreamBaseUrl, host, port, provider } = config;
    const ledgerFile = typeof flags.ledger === 'string' ? path.resolve(flags.ledger) : null;

    const optimizer = new UniversalAgentOptimizer({ ledgerFile });
    const server = createProxyServer({ optimizer, upstreamBaseUrl, provider });

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
    } catch (err) {
      const error = err.code === 'EADDRINUSE' ? 'Port in use / 端口已占用，请检查重复启动或更换 --port' : repair;
      io.stderr(error);
      return { code: 1, error };
    }

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    io.stdout(msg(lang, 'proxyListening', { host, port: actualPort, upstreamBaseUrl, provider }));

    return {
      code: 0,
      server,
      optimizer,
      port: actualPort,
      host,
    };
  }

  const errText = `${msg(lang, 'unknownCommand', command)}\n\n${formatHelpText(version, lang)}`;
  io.stderr(errText);
  return { code: 1, error: errText };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli(process.argv.slice(2)).then((res) => {
    if (res && res.code && res.code !== 0) {
      process.exitCode = res.code;
    }
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
